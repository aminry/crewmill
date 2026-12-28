/**
 * The dashboard's chat with a roster session: the
 * conversation with a role as `crewmill chat` shows it, and the owner's
 * messages to it, each confirmed with an owner passkey.
 *
 * It runs in the project's own chat process (`chat-process.ts`), with the
 * project's settings loaded, since a role, its roster seat and the send
 * path's checks are the project's. A message goes through `sendToRole`, the
 * same send as `crewmill chat`, so it reaches the roster's session by the
 * same delivery rules.
 *
 * Sending follows the owner answers' rules (`answers.ts`): only on the
 * tailnet listener, a challenge built on the server from the role, the
 * session the roster names, the exact text and the configured origin, valid
 * for 2 minutes, used once, and verified against the owner keys freshly read
 * from factory `origin/main`.
 */
import { createHash } from 'node:crypto';
import { sharedRoot, type Paths } from '../../log.ts';
import {
  canonicalJson,
  encodeBase64Url,
  loadOwnerKeysFromGit,
  parseHttpsOrigin,
  randomNonce,
  readAssertion,
  verifyWebAuthnAssertion,
  type LoadedOwnerKeys,
} from '../../passkey.ts';
import { readRoster, type Role, type Roster } from '../../product.ts';
import { PaseoChat, chatVersion, displayText } from './paseo-chat.ts';
import { PROJECT, ROLE_LABEL } from '../../project.ts';
import type { Runner } from '../../runner.ts';
import { configuredRuntimeKind } from '../../runtime/settings.ts';
import {
  createSessionFeed,
  type SessionEvent,
} from '../../runtime/standalone/session-feed.ts';
import {
  createSessionStore,
  type SessionStore,
} from '../../runtime/standalone/store.ts';
import { stamp } from '../../schema.ts';
import { rosterPath } from '../../seat-state.ts';
import {
  commandRole,
  recipientProblem,
  deskTag,
  sendToRole,
  type SendDeps,
} from '../../send.ts';
import {
  CHALLENGE_TTL_MS,
  MAX_CHALLENGES,
  refusalLogger,
  type ApiResult,
} from './answers.ts';
import { MAX_OUTCOME } from '../../goal/goal.ts';
import {
  goalAction,
  goalRequest,
  type GoalAction,
  type GoalDeps,
} from './goals.ts';
import { CHAT_TEXT_LIMIT, type ChatView } from './chat-view.ts';

/** How many of a session's latest events the page holds. */
export const CHAT_EVENTS = 300;
/** How many sent texts the page remembers as the owner's until a turn takes them. */
const SENT_KEPT = 50;

/** What the owner signs to send `text` to `role`'s session `session`. */
export interface ChatChallengePayload {
  v: 1;
  purpose: 'owner-chat-message';
  goal?: GoalAction;
  repository: string;
  role: string;
  session: string;
  text: string;
  origin: string;
  nonce: string;
  expires_at: string;
}

/** The 32-byte WebAuthn challenge for a chat message. */
export function chatChallengeBytes(payload: ChatChallengePayload): Buffer {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest();
}

/** A role's command-line name, as `crewmill chat` and `crewmill send` take it. */
export function chatRoleName(role: Role): string | undefined {
  if (role === 'releaseManager') return undefined;
  if (role === 'lead') return 'lead';
  if (role === 'qualityReviewer') return 'g5';
  if (role === 'securityReviewer') return 'g6';
  const label = ROLE_LABEL[role];
  return label && commandRole(label) === role ? label : undefined;
}

/** The text a message sends: line ends made plain and the ends trimmed, or why it may not be sent. */
export function chatText(raw: unknown): { text: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'Write a message first.' };
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return { error: 'Write a message first.' };
  if (text.length > CHAT_TEXT_LIMIT)
    return {
      error: `A message holds at most ${CHAT_TEXT_LIMIT} characters.`,
    };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text))
    return { error: 'A message may not hold control characters.' };
  if (text.startsWith('-'))
    return { error: 'A message may not start with "-".' };
  return { text };
}

export interface ChatOptions {
  goals?: GoalDeps;
  /** The project's paths: its home holds the roster. */
  paths: Paths;
  /** The project's environment: it names the installation home, whose store and settings hold the sessions. */
  env: NodeJS.ProcessEnv;
  run: Runner;
  /** The project's repository, lowercase, which a challenge signs. */
  repository: string;
  /** The configured tailnet HTTPS origin; without one, nothing can be sent. */
  origin?: string;
  loadKeys?: () => LoadedOwnerKeys;
  /** The send path; `sendToRole` unless a test gives another. */
  send?: (deps: SendDeps, name: string, message: string) => { code: number };
  logRefusal?: (line: string) => void;
  /** Reads the project's roster; the roster file in its home unless a test gives another. */
  readRoster?: () => Roster | null;
  now?: () => number;
}

interface Followed {
  feed: ReturnType<typeof createSessionFeed>;
  events: SessionEvent[];
  earlier: boolean;
  /** How many events the feed has read in all. */
  count: number;
}

interface Pending {
  paseo: boolean;
  payload: ChatChallengePayload;
  expiresAtMs: number;
}

const refused = (status: number, error: string): ApiResult => ({
  status,
  body: { error },
});

export class Chat {
  readonly origin?: string;
  private readonly rpId?: string;
  readonly recordRefusal: ReturnType<typeof refusalLogger>;
  private readonly options: ChatOptions;
  private readonly home: string;
  private readonly now: () => number;
  private readonly loadKeys: () => LoadedOwnerKeys;
  private readonly followed = new Map<string, Followed>();
  /** The texts this dashboard sent, as sent, that no turn has taken yet. */
  private readonly sent = new Map<string, string[]>();
  private readonly paseo: PaseoChat;

  private own(id: string) {
    const known = this.sent.get(id);
    if (known) return known;
    const sent: string[] = [];
    this.sent.set(id, sent);
    return sent;
  }
  private readonly challenges = new Map<string, Pending>();
  private store?: SessionStore;

  constructor(options: ChatOptions) {
    this.options = options;
    this.paseo = new PaseoChat(options.run);
    if (options.origin !== undefined) {
      const parsed = parseHttpsOrigin(options.origin);
      if (!parsed)
        throw new Error(
          `Invalid dashboard tailnet origin: ${JSON.stringify(options.origin)}`,
        );
      this.origin = parsed.origin;
      this.rpId = parsed.hostname;
    }
    this.home = sharedRoot(options.paths, options.env);
    this.now = options.now ?? Date.now;
    this.loadKeys = options.loadKeys ?? (() => loadOwnerKeysFromGit());
    this.recordRefusal = refusalLogger(
      this.now,
      options.logRefusal ?? ((line) => console.error(line)),
    );
  }

  private sessions(): SessionStore {
    return (this.store ??= createSessionStore({
      home: this.home,
      env: this.options.env,
    }));
  }

  private roster(): Roster | null {
    return this.options.readRoster
      ? this.options.readRoster()
      : readRoster(rosterPath(this.options.paths.root));
  }

  private runtime(): string {
    return configuredRuntimeKind({ root: this.home, env: this.options.env });
  }

  /** The roster's roles with a session, by their command names, the lead first. */
  private roles(roster: Roster | null, paseo = false): string[] {
    if (!roster) return [];
    const names = Object.entries(roster).flatMap(([role, id]) => {
      const name = chatRoleName(role as Role);
      return name && id && (paseo || this.sessions().exists(id)) ? [name] : [];
    });
    return [...new Set(names)].sort(
      (a, b) => Number(b === 'lead') - Number(a === 'lead'),
    );
  }

  /** The conversation with `role`'s roster session, read on from the last look. */
  view(requested: string, expected?: string): ChatView {
    const name = requested.toLowerCase() || 'lead';
    const base = {
      role: name,
      roles: [] as string[],
      events: [] as SessionEvent[],
      earlier: false,
      waiting: [],
    };
    let runtime: string;
    try {
      runtime = this.runtime();
    } catch (error) {
      return {
        ...base,
        runtime: 'unknown',
        problem: `The installation's settings cannot be read: ${(error as Error).message}`,
        version: 'settings',
      };
    }
    const roster = this.roster();
    const role = commandRole(name);
    const id = role && chatRoleName(role) ? roster?.[role] : undefined;
    const current = new Set<string>(
      Object.values(roster ?? {}).filter((id): id is string => !!id),
    );
    this.paseo.forgetExcept(current);
    for (const map of [this.sent, this.followed])
      for (const key of map.keys()) if (!current.has(key)) map.delete(key);
    if (expected !== undefined && (!id || expected !== id))
      return {
        ...base,
        runtime,
        problem: 'The roster session changed. Output stopped.',
        version: 'changed',
      };
    if (runtime === 'paseo') {
      const roles = this.roles(roster, true);
      const unavailable = {
        ...base,
        roles,
        runtime,
        problem:
          'Paseo history is unavailable. Check the connection and CLI version.',
        version: 'unavailable:' + roles.join(','),
      };
      if (!id || !role)
        return {
          ...unavailable,
          problem: 'No Paseo session on the roster for this role.',
        };
      try {
        const seats = this.paseo.seats(PROJECT.team);
        const seat = seats.find((one) => one.id === id);
        if (
          !seat ||
          !['idle', 'running', 'error'].includes(seat.status) ||
          seat.labels?.team !== PROJECT.team ||
          recipientProblem(seats, id, role, undefined, this.options.env)
        )
          return unavailable;
        const conversation = this.paseo.read(seat, CHAT_EVENTS);
        const view = {
          ...conversation,
          roles,
          runtime,
          role: name,
          limit: !conversation.latest
            ? 'Paseo has no reply yet. Sending is disabled until the first reply.'
            : 'Paseo shows the latest 300 text entries. Some prompts and turn boundaries may be missing. A new reply clears waiting dashboard sends.',
        };
        return { ...view, version: chatVersion(view) };
      } catch {
        return unavailable;
      }
    }
    const roles = this.roles(roster);
    const store = this.sessions();
    if (!id || !store.exists(id)) {
      for (const one of this.followed.keys()) this.followed.delete(one);
      return {
        ...base,
        runtime,
        roles,
        problem: roster
          ? `The roster names no standalone ${name} session; crewmill roster shows the seats.`
          : 'The roster cannot be read; crewmill roster shows why.',
        version: `none:${roles.join(',')}`,
      };
    }
    let followed = this.followed.get(id);
    if (!followed) {
      followed = {
        feed: createSessionFeed({
          store,
          id,
          sent: this.own(id),
          historyTurns: CHAT_EVENTS,
        }),
        events: [],
        earlier: store.turnNumbers(id).length > CHAT_EVENTS,
        count: 0,
      };
      this.followed.set(id, followed);
    }
    const fresh = followed.feed.poll();
    followed.count += fresh.length;
    for (const event of fresh.slice(-CHAT_EVENTS)) {
      if (event.kind === 'tool')
        followed.events.push({ kind: 'tool', name: displayText(event.name) });
      else if ('text' in event)
        followed.events.push({ ...event, text: displayText(event.text) });
      else if ('why' in event)
        followed.events.push({ ...event, why: displayText(event.why) });
      else if (event.kind === 'ended' && event.error)
        followed.events.push({ ...event, error: displayText(event.error) });
      else followed.events.push(event);
    }
    if (fresh.length > CHAT_EVENTS) followed.earlier = true;
    if (followed.events.length > CHAT_EVENTS) {
      followed.events.splice(0, followed.events.length - CHAT_EVENTS);
      followed.earlier = true;
    }
    const record = store.read(id);
    const inbox = store.inbox(id);
    const waiting = inbox.slice(-CHAT_EVENTS).map(({ message }) => ({
      text: displayText(message.text),
      at: message.at,
      own: this.own(id).includes(message.text),
    }));
    return {
      runtime,
      roles,
      role: name,
      session: {
        id,
        provider: record.entry.provider,
        ...(record.entry.model ? { model: record.entry.model } : {}),
        status: record.status,
        ...(record.turn ? { turn: record.turn.n } : {}),
      },
      events: followed.events,
      eventIds: followed.events.map(
        (_, index) =>
          id + ':' + (followed.count - followed.events.length + index),
      ),
      earlier: followed.earlier || inbox.length > CHAT_EVENTS,
      waiting,
      version: [
        id,
        followed.count,
        record.turn?.n ?? '',
        chatVersion(waiting),
        record.status,
        roles.join(','),
      ].join(':'),
    };
  }

  /**
   * The session a message to `name` would reach now, with the roster read
   * that names it, or why none. A send is given that same roster, so the
   * session checked is the session sent to.
   */
  private recipient(
    name: string,
  ):
    | { id: string; roster: Roster; paseo: true; latest: string }
    | { id: string; roster: Roster; paseo: false }
    | ApiResult {
    const role = commandRole(name);
    if (!role || !chatRoleName(role)) return refused(400, 'Unknown role.');
    const roster = this.roster();
    const id = roster?.[role];
    let runtime: string;
    try {
      runtime = this.runtime();
    } catch {
      return refused(503, "The installation's settings cannot be read.");
    }
    if (runtime === 'paseo' && roster && id) {
      const view = this.view(name, id);
      if (view.runtime === 'paseo') {
        if (view.problem || !view.latest)
          return refused(409, view.problem ?? 'Paseo history unavailable.');
        return { id, roster, paseo: true, latest: view.latest };
      }
      return refused(503, "The installation's settings cannot be read.");
    }
    if (
      runtime !== 'standalone' ||
      !roster ||
      !id ||
      !this.sessions().exists(id)
    )
      return refused(409, `The roster names no standalone ${name} session.`);
    return { id, roster, paseo: false };
  }

  private message(body: Record<string, unknown>, name: string) {
    if (body.goal === undefined) return chatText(body.text);
    const goal = goalAction(body.goal);
    if (
      !goal ||
      name !== 'lead' ||
      !this.options.goals ||
      typeof body.text !== 'string' ||
      body.text.length > MAX_OUTCOME
    )
      return { error: 'Invalid goal request.' };
    return { goal, text: body.text };
  }

  /** POST /api/chat/challenge: a one-use challenge for this text to the role's session. */
  issueChallenge(raw: unknown): ApiResult {
    const fail = (result: ApiResult) => {
      this.recordRefusal(
        '/api/chat/challenge',
        result.status,
        String(result.body.error),
      );
      return result;
    };
    if (!this.origin)
      return fail(refused(403, 'Sending needs the tailnet page.'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail(refused(400, 'Expected a JSON object.'));
    const body = raw as Record<string, unknown>;
    const name = typeof body.role === 'string' ? body.role.toLowerCase() : '';
    const checked = this.message(body, name);
    if ('error' in checked) return fail(refused(400, checked.error));
    const recipient = this.recipient(name);
    if ('status' in recipient) return fail(recipient);
    if (body.session !== undefined && body.session !== recipient.id)
      return fail(
        refused(409, 'The roster session changed. Review the recipient again.'),
      );
    let preview: unknown;
    if ('goal' in checked) {
      const result = goalRequest(
        this.options.goals!,
        checked.goal,
        checked.text,
      );
      if (result.status !== 200) return fail(result);
      preview = result.body.preview;
    }
    const loaded = this.loadKeys();
    if (!loaded.fetched || loaded.error)
      return fail(refused(503, 'Owner passkey list could not be loaded.'));
    if (loaded.keys.length === 0)
      return fail(
        refused(503, 'No owner passkeys are registered on origin/main.'),
      );
    const nowMs = this.now();
    const expiresAtMs = nowMs + CHALLENGE_TTL_MS;
    const payload: ChatChallengePayload = {
      v: 1,
      purpose: 'owner-chat-message',
      ...('goal' in checked ? { goal: checked.goal } : {}),
      repository: this.options.repository,
      role: name,
      session: recipient.id,
      text: checked.text,
      origin: this.origin,
      nonce: randomNonce(),
      expires_at: stamp(new Date(expiresAtMs)),
    };
    for (const [key, item] of this.challenges)
      if (item.expiresAtMs <= nowMs) this.challenges.delete(key);
    while (this.challenges.size >= MAX_CHALLENGES)
      this.challenges.delete(this.challenges.keys().next().value!);
    this.challenges.set(payload.nonce, {
      payload,
      expiresAtMs,
      paseo: recipient.paseo,
    });
    return {
      status: 200,
      body: {
        ...(preview !== undefined ? { preview } : {}),
        nonce: payload.nonce,
        challenge: encodeBase64Url(chatChallengeBytes(payload)),
        rpId: this.rpId,
        timeoutMs: CHALLENGE_TTL_MS,
        expiresAt: payload.expires_at,
        allowCredentials: loaded.keys.map((key) => key.credential_id),
      },
    };
  }

  /** POST /api/chat/send: verify the passkey over the challenge, then send the message once. */
  submit(raw: unknown): ApiResult {
    const fail = (result: ApiResult) => {
      this.recordRefusal(
        '/api/chat/send',
        result.status,
        String(result.body.error),
      );
      return result;
    };
    if (!this.origin || !this.rpId)
      return fail(refused(403, 'Sending needs the tailnet page.'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail(refused(400, 'Expected a JSON object.'));
    const body = raw as Record<string, unknown>;
    const nonce = typeof body.nonce === 'string' ? body.nonce : '';
    if (!nonce) return fail(refused(400, 'Challenge nonce is required.'));
    const pending = this.challenges.get(nonce);
    if (!pending)
      return fail(refused(400, 'Challenge is unknown or already used.'));
    // One use: gone before any check, so a replay always fails.
    this.challenges.delete(nonce);
    if (this.now() >= pending.expiresAtMs)
      return fail(refused(410, 'Challenge expired.'));
    const name = typeof body.role === 'string' ? body.role.toLowerCase() : '';
    const checked = this.message(body, name);
    if (
      'error' in checked ||
      JSON.stringify('goal' in checked ? checked.goal : null) !==
        JSON.stringify(pending.payload.goal ?? null) ||
      name !== pending.payload.role ||
      checked.text !== pending.payload.text
    )
      return fail(
        refused(400, 'The message does not match the signed challenge.'),
      );
    const assertion = readAssertion(body.assertion);
    if (!assertion) return fail(refused(400, 'Malformed passkey assertion.'));
    // A fresh read of factory origin/main's committed owner keys (G6 V2).
    const loaded = this.loadKeys();
    if (!loaded.fetched || loaded.error || loaded.keys.length === 0)
      return fail(
        refused(503, 'Owner passkeys could not be verified from origin/main.'),
      );
    const verified = verifyWebAuthnAssertion(
      assertion,
      chatChallengeBytes(pending.payload),
      loaded.keys,
      { origin: this.origin, hostname: this.rpId },
    );
    if (!verified.ok) return fail(refused(403, verified.reason));
    const recipient = this.recipient(name);
    if ('status' in recipient) return fail(recipient);
    if (body.session !== undefined && body.session !== recipient.id)
      return fail(refused(409, 'The roster session changed.'));
    // The owner signed a message to one session: a roster that moved since
    // names another, which the owner did not sign for.
    if (
      recipient.paseo !== pending.paseo ||
      recipient.id !== pending.payload.session
    )
      return fail(
        refused(
          409,
          `The ${name} session changed after the challenge; send it again.`,
        ),
      );
    // The CLI reads can span both a seat rotation and the challenge deadline.
    if (recipient.paseo && this.roster()?.[commandRole(name)!] !== recipient.id)
      return fail(refused(409, 'The roster session changed.'));
    if (this.now() >= pending.expiresAtMs)
      return fail(refused(410, 'Challenge expired.'));
    const notes: string[] = [];
    const send = this.options.send ?? sendToRole;
    const action = pending.payload.goal;
    const deliver = (message: string) => {
      // GitHub reads and issue creation can outlast the signed lead seat.
      if (
        action &&
        (this.now() >= pending.expiresAtMs ||
          this.roster()?.lead !== recipient.id)
      )
        return { code: 1 };
      const result = send(
        {
          run: recipient.paseo ? this.paseo.run : this.options.run,
          roster: recipient.roster,
          env: this.options.env,
          out: (line) => notes.push(line.replace(/^crewmill send: /, '')),
        },
        name,
        message,
      );
      if (result.code !== 0) return result;
      const text = deskTag(name, this.options.env) + message;
      if (recipient.paseo) {
        this.paseo.remember(
          recipient.id,
          text,
          recipient.latest,
          stamp(new Date(this.now())),
          chatVersion(nonce),
        );
      } else {
        const sent = this.own(recipient.id);
        sent.push(text);
        // A text no turn takes (its session archived first) is let go in time.
        if (sent.length > SENT_KEPT) sent.shift();
        try {
          this.sessions().log(
            recipient.id,
            `the owner's message from the dashboard, confirmed with the ${verified.key.device} passkey`,
          );
        } catch {
          // The message is in the inbox; its log line is for people only.
        }
      }
      return result;
    };
    if (action) {
      const result = goalRequest(
        this.options.goals!,
        action,
        pending.payload.text,
        deliver,
      );
      return result.status === 200 ? result : fail(result);
    }
    const result = deliver(pending.payload.text);
    if (result.code !== 0)
      return fail(
        refused(
          502,
          `Delivery to the ${name} could not be confirmed. Check the conversation.`,
        ),
      );
    return {
      status: 200,
      body: {
        ok: true,
        role: name,
        delivery: recipient.paseo ? 'Accepted by Paseo.' : notes.join(' '),
      },
    };
  }
}

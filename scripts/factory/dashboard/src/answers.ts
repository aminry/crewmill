/**
 * Passkey-authenticated owner answers for the factory dashboard
 * (G6 rulings A/B/C and build conditions V1-V5).
 *
 * Only mounted on the tailnet listener (`http.ts`), never on 127.0.0.1:8796.
 * Challenges are built strictly from the current fold state, capped at 20
 * outstanding entries (oldest dropped), valid for 2 minutes, and single-use.
 * Every refusal is logged through a rate limiter so a local process cannot
 * flood dashboard.log.
 */
import { PRODUCT_REPO } from '../../project.ts';
import type { Paths } from '../../log.ts';
import { decisionIssue } from '../../issue-decisions.ts';
import type { SubjectState } from '../../fold.ts';
import type { FactoryEvent } from '../../schema.ts';
import {
  buildAskChallengePayload,
  canonicalJson,
  challengeBytes,
  encodeBase64Url,
  loadOwnerKeysFromGit,
  parseHttpsOrigin,
  passkeyFieldProblem,
  randomNonce,
  verifyPasskeyAssertion,
  type AnswerBatch,
  type AskChallengePayload,
  type LoadedOwnerKeys,
  type PasskeyField,
  type WebAuthnAssertion,
} from '../../passkey.ts';
import {
  type AskOption,
  stamp,
  textProblem,
  deskOnlyApproval,
  requiresVerifiedAnswer,
} from '../../schema.ts';
import {
  current,
  record,
  writeSnapshot,
  ownerProjectFor,
} from '../../state.ts';

export const CHALLENGE_TTL_MS = 2 * 60_000;
export const MAX_CHALLENGES = 20;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface AnswersOptions {
  project?: string;
  currentGoal?: (slug: string, question: string) => boolean;
  paths: Paths;
  /** Configured tailnet HTTPS origin, e.g. `https://mac.example.ts.net:8445`. */
  origin: string;
  /** Override key loader for tests; defaults to loadOwnerKeysFromGit(). */
  loadKeys?: () => LoadedOwnerKeys;
  /** Deliver notices only after a verified resolve is written. */
  notifyResolved?: (ask: SubjectState, event: FactoryEvent) => void;
  /** Sink for rate-limited refusal log lines (fixed words, never untrusted body text). */
  logRefusal?: (line: string) => void;
  /** Clock override for tests. */
  now?: () => number;
  /** Challenge lifetime in ms (default 2 minutes). */
  challengeTtlMs?: number;
  /** Max outstanding challenges before dropping the oldest (default 20). */
  maxChallenges?: number;
  /** Rate limit for refusal logs (default 10 lines per 60s). */
  refusalRateLimit?: { max: number; windowMs: number };
}

export interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

export interface AnswerRoutes {
  prepare?(body: unknown): ApiResult | Promise<ApiResult>;
  commit?(body: unknown): ApiResult | Promise<ApiResult>;
  origin: string;
  issueChallenge(body: unknown): ApiResult | Promise<ApiResult>;
  submitAnswer(body: unknown): ApiResult | Promise<ApiResult>;
  recordRefusal(route: string, status: number, reason: string): void;
}

export function refusalLogger(
  now = Date.now,
  log = (line: string) => console.error(line),
  { max, windowMs } = { max: 10, windowMs: 60_000 },
): AnswerRoutes['recordRefusal'] {
  let refusals: number[] = [];
  let suppressed = 0;
  return (route, status, reason) => {
    const time = now();
    refusals = refusals.filter((t) => t > time - windowMs);
    if (refusals.length >= max) {
      suppressed += 1;
      return;
    }
    const extra = suppressed > 0 ? ` (+${suppressed} suppressed)` : '';
    suppressed = 0;
    refusals.push(time);
    log(
      `${new Date(time).toISOString()} passkey-refusal ${route} ${status}: ${reason}${extra}`,
    );
  };
}

interface PendingChallenge {
  batch?: AnswerBatch;
  payload: AskChallengePayload;
  expiresAtMs: number;
}

export class Answers implements AnswerRoutes {
  readonly origin: string;
  readonly rpId: string;
  private readonly paths: Paths;
  private readonly project: string;
  private readonly loadKeys: () => LoadedOwnerKeys;
  private readonly notifyResolved?: AnswersOptions['notifyResolved'];
  private readonly logSink: (line: string) => void;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxChallenges: number;
  readonly recordRefusal: AnswerRoutes['recordRefusal'];
  private readonly challenges = new Map<string, PendingChallenge>();

  private readonly currentGoal: AnswersOptions['currentGoal'];
  constructor(options: AnswersOptions) {
    this.currentGoal = options.currentGoal;
    const parsed = parseHttpsOrigin(options.origin);
    if (!parsed)
      throw new Error(
        `Invalid dashboard tailnet origin: ${JSON.stringify(options.origin)}`,
      );
    this.origin = parsed.origin;
    this.rpId = parsed.hostname;
    this.paths = options.paths;
    this.project = options.project ?? ownerProjectFor(options.paths);
    this.loadKeys = options.loadKeys ?? (() => loadOwnerKeysFromGit());
    this.notifyResolved = options.notifyResolved;
    this.logSink = options.logRefusal ?? ((line) => console.error(line));
    this.now = options.now ?? Date.now;
    this.ttlMs = options.challengeTtlMs ?? CHALLENGE_TTL_MS;
    this.maxChallenges = options.maxChallenges ?? MAX_CHALLENGES;
    this.recordRefusal = refusalLogger(
      this.now,
      this.logSink,
      options.refusalRateLimit,
    );
  }

  /** Number of currently stored challenges (for tests). */
  get pendingCount(): number {
    return this.challenges.size;
  }

  prepare(raw: unknown) {
    return this.buildChallenge(raw, true);
  }

  issueChallenge(raw: unknown) {
    return this.buildChallenge(raw, false);
  }
  private buildChallenge(raw: unknown, preparing: boolean): ApiResult {
    const fail = (status: number, reason: string): ApiResult => {
      this.recordRefusal('/api/ask/challenge', status, reason);
      return { status, body: { error: reason } };
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail(400, 'Expected a JSON object.');
    const body = raw as Record<string, unknown>;
    const ask = typeof body.ask === 'string' ? body.ask.trim() : '';
    if (!SLUG.test(ask)) return fail(400, 'Invalid ask slug.');
    if (typeof body.answer !== 'string' || !body.answer.trim())
      return fail(400, 'Answer is required.');
    const note = body.note === undefined ? '' : body.note;
    if (typeof note !== 'string') return fail(400, 'Note must be text.');
    const noteErr = textProblem('note', note);
    if (noteErr) return fail(400, 'Note is too long or disallowed.');
    const answerErr = textProblem('answer', body.answer);
    if (answerErr) return fail(400, 'Answer is too long or disallowed.');
    if (body.answer_text !== undefined && typeof body.answer_text !== 'string')
      return fail(400, 'Answer text must be text.');
    const rawAnswerText =
      typeof body.answer_text === 'string' ? body.answer_text : undefined;
    if (rawAnswerText !== undefined) {
      const textErr = textProblem('answer_text', rawAnswerText);
      if (textErr) return fail(400, 'Answer text is too long or disallowed.');
    }
    const answerText =
      rawAnswerText !== undefined && rawAnswerText.trim()
        ? rawAnswerText.trim()
        : undefined;

    const loaded = this.loadKeys();
    if (!loaded.fetched || loaded.error)
      return fail(503, 'Owner passkey list could not be loaded.');
    if (loaded.keys.length === 0)
      return fail(503, 'No owner passkeys are registered on origin/main.');

    const state = current(this.paths, {
      ownerRegistry: loaded,
      ownerOrigin: this.origin,
      ownerProject: this.project,
    });
    const subject = state.subjects[`ask:${ask}`];
    if (!subject || subject.state !== 'open')
      return fail(409, 'Ask is not open.');
    if (subject.fields.for !== 'owner')
      return fail(403, 'This ask is not addressed to the owner.');
    if (preparing && requiresVerifiedAnswer(ask, subject.fields.approval))
      return fail(403, 'Confirm this answer separately.');
    if (deskOnlyApproval(subject.fields.approval))
      return fail(403, 'This approval cannot be answered here.');

    const kindOf = subject.fields.answer_kind;
    if (kindOf !== 'choice' && kindOf !== 'text' && kindOf !== 'ack')
      return fail(409, 'Ask has an unknown answer kind.');
    const answer = kindOf === 'text' ? body.answer : body.answer.trim();
    const optionsList = ((subject.fields.options ?? []) as AskOption[]).map(
      (o) => ({ id: o.id, label: o.label }),
    );
    const matchedOption = optionsList.find((o) => o.id === answer);
    const isOther = kindOf === 'choice' && !matchedOption && answer === 'other';
    if (kindOf === 'choice' && !matchedOption && !isOther)
      return fail(400, 'Selected option does not exist on this ask.');
    if (isOther && !answerText)
      return fail(400, 'Free-text answer is required when answering "other".');
    if (!isOther && answerText !== undefined)
      return fail(
        400,
        'Free-text answer is only allowed when answering "other" on a choice ask.',
      );
    if (kindOf === 'ack' && answer !== 'ack')
      return fail(400, 'Ack asks accept only "ack".');

    const instance = subject.fields.ask_instance;
    if (
      typeof instance !== 'number' ||
      !Number.isSafeInteger(instance) ||
      instance < 1
    )
      return fail(409, 'Ask instance is unavailable.');

    const nowMs = this.now();
    const expiresAtMs = nowMs + this.ttlMs;
    const expiresAt = stamp(new Date(expiresAtMs));
    const nonce = randomNonce();

    const payload = buildAskChallengePayload({
      repository: PRODUCT_REPO.toLowerCase(),
      approval: subject.fields.approval,
      ask,
      instance,
      question: String(subject.fields.question ?? ''),
      options: optionsList,
      answer_kind: kindOf,
      answer,
      ...(answerText !== undefined ? { answer_text: answerText } : {}),
      note,
      origin: this.origin,
      nonce,
      expires_at: expiresAt,
      issue: decisionIssue(subject) ?? undefined,
    });

    if (preparing)
      return {
        status: 200,
        body: {
          payload,
          allowCredentials: loaded.keys.map((key) => key.credential_id),
        },
      };

    // Drop expired challenges first, then cap at maxChallenges (oldest dropped, G6 B).
    for (const [key, item] of this.challenges) {
      if (item.expiresAtMs <= nowMs) this.challenges.delete(key);
    }
    while (this.challenges.size >= this.maxChallenges) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    this.challenges.set(nonce, { payload, expiresAtMs });

    return {
      status: 200,
      body: {
        nonce,
        challenge: encodeBase64Url(challengeBytes(payload)),
        rpId: this.rpId,
        timeoutMs: this.ttlMs,
        expiresAt,
        allowCredentials: loaded.keys.map((k) => k.credential_id),
      },
    };
  }

  // Only the installation coordinator may supply a consumed batch challenge.
  commit(raw: unknown): ApiResult {
    const { batch, index, assertion } = raw as {
      batch: AnswerBatch;
      index: number;
      assertion: unknown;
    };
    if (
      !batch ||
      batch.v !== 3 ||
      !Array.isArray(batch.items) ||
      !Number.isSafeInteger(index) ||
      !batch.items[index]
    )
      return {
        status: 400,
        body: { error: 'Invalid answer list or position.' },
      };
    const { project, ...payload } = batch.items[index]!;
    if (requiresVerifiedAnswer(payload.ask, payload.approval))
      return {
        status: 403,
        body: { error: 'Confirm this answer separately.' },
      };
    if (
      batch.origin !== this.origin ||
      project !== this.project ||
      payload.repository !== PRODUCT_REPO.toLowerCase()
    )
      return { status: 403, body: { error: 'Wrong project or repository.' } };
    return this.resolve(
      { ...payload, assertion },
      { payload, batch, expiresAtMs: Date.parse(batch.expires_at) },
    );
  }

  submitAnswer(raw: unknown) {
    return this.resolve(raw);
  }

  private resolve(raw: unknown, consumed?: PendingChallenge): ApiResult {
    const fail = (status: number, reason: string): ApiResult => {
      this.recordRefusal('/api/ask/answer', status, reason);
      return { status, body: { error: reason } };
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail(400, 'Expected a JSON object.');
    const body = raw as Record<string, unknown>;
    const ask = typeof body.ask === 'string' ? body.ask.trim() : '';
    const nonce = typeof body.nonce === 'string' ? body.nonce : '';
    const answerRaw = typeof body.answer === 'string' ? body.answer : '';
    const note = body.note === undefined ? '' : body.note;
    if (!SLUG.test(ask)) return fail(400, 'Invalid ask slug.');
    if (!nonce) return fail(400, 'Challenge nonce is required.');
    if (typeof note !== 'string') return fail(400, 'Note must be text.');
    if (body.answer_text !== undefined && typeof body.answer_text !== 'string')
      return fail(400, 'Answer text must be text.');
    const answerText =
      typeof body.answer_text === 'string' && body.answer_text.trim()
        ? body.answer_text.trim()
        : undefined;
    const assertionRaw = body.assertion;
    if (
      !assertionRaw ||
      typeof assertionRaw !== 'object' ||
      Array.isArray(assertionRaw)
    )
      return fail(400, 'Passkey assertion is required.');

    const pending = consumed ?? this.challenges.get(nonce);
    if (!pending) return fail(400, 'Challenge is unknown or already used.');
    // One-use: remove immediately before any check so replay always fails.
    this.challenges.delete(nonce);

    if (pending.batch && requiresVerifiedAnswer(ask, pending.payload.approval))
      return fail(403, 'Confirm this answer separately.');
    const nowMs = this.now();
    if (nowMs > pending.expiresAtMs) return fail(410, 'Challenge expired.');

    const answer =
      pending.payload.answer_kind === 'text' ? answerRaw : answerRaw.trim();
    if (
      ask !== pending.payload.ask ||
      answer !== pending.payload.answer ||
      answerText !== pending.payload.answer_text ||
      note !== pending.payload.note
    )
      return fail(400, 'Submitted answer does not match the signed challenge.');

    const aObj = assertionRaw as Record<string, unknown>;
    const assertion: WebAuthnAssertion = {
      credential_id:
        typeof aObj.credential_id === 'string' ? aObj.credential_id : '',
      authenticator_data:
        typeof aObj.authenticator_data === 'string'
          ? aObj.authenticator_data
          : '',
      client_data_json:
        typeof aObj.client_data_json === 'string' ? aObj.client_data_json : '',
      signature: typeof aObj.signature === 'string' ? aObj.signature : '',
    };
    const passkey: PasskeyField = {
      ...assertion,
      ...(pending.batch ? { batch: pending.batch } : {}),
      repository: pending.payload.repository,
      origin: this.origin,
      nonce,
      expires_at: pending.payload.expires_at,
      ...(pending.payload.issue ? { issue: pending.payload.issue } : {}),
    };
    const pkErr = passkeyFieldProblem(passkey);
    if (pkErr) return fail(400, 'Malformed passkey assertion.');

    // Fresh fetch of origin/main's committed owner-keys.json (G6 V2).
    const loaded = this.loadKeys();
    if (!loaded.fetched || loaded.error || loaded.keys.length === 0)
      return fail(
        503,
        'Owner passkeys could not be verified from origin/main.',
      );

    // Only an authenticated owner can start project reads. Keep them outside
    // the log lock, then bind the answer to the still-open instance inside it.
    if (/^goal-\d+-[a-f0-9]{12}$/.test(ask)) {
      const verified = verifyPasskeyAssertion(
        passkey,
        pending.payload,
        loaded.keys,
        {
          expectedOrigin: this.origin,
          expectedProject: this.project,
          expectedRpId: this.rpId,
        },
      );
      if (!verified.ok) return fail(403, verified.reason);
      const current = this.currentGoal?.(ask, pending.payload.question);
      if (this.now() > pending.expiresAtMs)
        return fail(410, 'Challenge expired.');
      if (!current)
        return fail(
          409,
          'Design changed or unavailable. Reload the goal and review its head.',
        );
    }
    let refusalStatus = 403;
    let verifiedDevice = '';
    let resolved: SubjectState | undefined;
    const outcome = record(
      this.paths,
      (state) => {
        const subject = state.subjects[`ask:${ask}`];
        if (!subject || subject.state !== 'open') {
          refusalStatus = 409;
          return { refuse: 'Ask is already answered or closed.' };
        }
        if (subject.fields.for !== 'owner') {
          refusalStatus = 403;
          return { refuse: 'This ask is not addressed to the owner.' };
        }
        if (
          pending.batch &&
          requiresVerifiedAnswer(ask, subject.fields.approval)
        ) {
          refusalStatus = 403;
          return { refuse: 'This answer requires separate confirmation.' };
        }
        if (deskOnlyApproval(subject.fields.approval)) {
          refusalStatus = 403;
          return {
            refuse: 'This approval cannot be answered here.',
          };
        }
        const kindOf = subject.fields.answer_kind;
        if (kindOf !== 'choice' && kindOf !== 'text' && kindOf !== 'ack') {
          refusalStatus = 409;
          return { refuse: 'Ask has an unknown answer kind.' };
        }
        const instance = subject.fields.ask_instance;
        if (
          typeof instance !== 'number' ||
          !Number.isSafeInteger(instance) ||
          instance < 1
        ) {
          refusalStatus = 409;
          return { refuse: 'Ask instance is unavailable.' };
        }
        const optionsList = ((subject.fields.options ?? []) as AskOption[]).map(
          (o) => ({ id: o.id, label: o.label }),
        );
        const livePayload = buildAskChallengePayload({
          repository: PRODUCT_REPO.toLowerCase(),
          approval: subject.fields.approval,
          ask,
          instance,
          question: String(subject.fields.question ?? ''),
          options: optionsList,
          answer_kind: kindOf,
          answer,
          ...(answerText !== undefined ? { answer_text: answerText } : {}),
          note,
          origin: this.origin,
          nonce,
          expires_at: pending.payload.expires_at,
          issue: decisionIssue(subject) ?? undefined,
        });
        // Refuse if the card or opening changed since the challenge was issued.
        if (canonicalJson(livePayload) !== canonicalJson(pending.payload)) {
          refusalStatus = 409;
          return { refuse: 'Ask changed after the challenge was issued.' };
        }
        if (pending.batch && this.now() >= pending.expiresAtMs) {
          refusalStatus = 410;
          return { refuse: 'Challenge expired.' };
        }
        const checked = verifyPasskeyAssertion(
          passkey,
          livePayload,
          loaded.keys,
          {
            expectedOrigin: this.origin,
            expectedProject: this.project,
            expectedRpId: this.rpId,
          },
        );
        if (!checked.ok) {
          refusalStatus = 403;
          return { refuse: checked.reason };
        }
        verifiedDevice = checked.key.device;
        resolved = subject;
        return {
          by: `owner:${checked.key.device}`,
          op: 'resolve' as const,
          subject: `ask:${ask}`,
          ...(note ? { note } : {}),
          fields: {
            answer,
            ...(answerText !== undefined ? { answer_text: answerText } : {}),
            passkey,
          },
        };
      },
      {
        now: () => new Date(pending.batch ? this.now() : nowMs),
        ownerRegistry: loaded,
        ownerOrigin: this.origin,
        ownerProject: this.project,
      },
    );

    if (!outcome.written) return fail(refusalStatus, outcome.reason);

    try {
      writeSnapshot(this.paths, new Date(nowMs), {
        ownerRegistry: loaded,
        ownerOrigin: this.origin,
        ownerProject: this.project,
      });
    } catch {
      // Event is already durably written to events.jsonl; collector will refresh snapshot.
    }

    if (resolved && this.notifyResolved) {
      try {
        this.notifyResolved(resolved, outcome.event);
      } catch {
        this.logSink(
          `${new Date(nowMs).toISOString()} passkey-notice-failed ask:${ask}`,
        );
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        ask,
        answer: pending.payload.answer,
        ...(pending.payload.answer_text
          ? { answer_text: pending.payload.answer_text }
          : {}),
        answeredAt: outcome.event.ts,
        device: verifiedDevice,
      },
    };
  }
}

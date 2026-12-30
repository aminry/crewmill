import { failedAsksAgain, type ReviewRequest } from './review-request.ts';
import { deskTag, sendBehavior } from './send.ts';
import { queueLeadNote, retryLeadNotes, readBook } from './lead-notes.ts';
import { TASK_PROJECT } from './project.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { agentRecord, paseoAgents } from './paseo-records.ts';
import type { AgentRuntime, RuntimeSession } from './runtime/index.ts';
import { writePrivate } from './seat-state.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// An idle listing can also be a turn the operator just interrupted.
export function canReceiveExitNote(session: RuntimeSession) {
  if (
    !uuid.test(session.id) ||
    session.archivedAt ||
    session.held ||
    session.unreachable ||
    (session.host && session.host !== 'local') ||
    !['running', 'idle', 'closed'].includes(session.status ?? '')
  )
    return false;
  try {
    const record = agentRecord(session.id, paseoAgents(process.env));
    return (
      !!record &&
      record.stoppedByUser !== true &&
      // A provider failure belongs to recoverExit and its two-resume budget.
      !(session.status === 'closed' && record.lastError) &&
      record.stopReason !== 'operator'
    );
  } catch {
    return false;
  }
}

// Only signal exits in the daemon's own error field. A plain nonzero exit
// also covers account, model and authentication failures.
export function providerExit(session: RuntimeSession, env = process.env) {
  if (
    session.status !== 'error' ||
    session.archivedAt ||
    session.held ||
    session.unreachable ||
    session.backgroundWork?.count ||
    (session.host && session.host !== 'local') ||
    !uuid.test(session.id)
  )
    return;
  let record;
  try {
    record = agentRecord(session.id, paseoAgents(env));
  } catch {
    // An unreadable store is no evidence of a signal. In particular it
    // must not prevent the dispatcher's ordinary settled-session checks.
    return;
  }
  if (
    !record ||
    record.stoppedByUser === true ||
    record.stopReason === 'operator' ||
    typeof record.lastError !== 'string'
  )
    return;
  const match = /^(?:[\w.-]+ )?process exited with code (137|143)\.?$/i.exec(
    record.lastError,
  );
  const at = Date.parse(
    String(record.attentionTimestamp ?? record.lastActivityAt),
  );
  if (
    !match ||
    !Number.isFinite(at) ||
    at < Date.parse(String(record.lastUserMessageAt))
  )
    return;
  return { at, code: Number(match[1]) };
}

type Exit = NonNullable<ReturnType<typeof providerExit>>;
type Receipt = {
  at: number;
  attempts: number;
  user: string;
  role?: string;
  assignment?: string;
  told?: boolean;
};
type State = {
  sessions: Record<string, Receipt>;
  // Acknowledged membership stays for late dispatches. The book owns delivery.
  incidents?: Record<
    string,
    { agents: string[]; queued: number; observed?: number }
  >;
};

function dictionary(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validState(value: unknown): value is State {
  if (
    !dictionary(value) ||
    !dictionary(value.sessions) ||
    (value.incidents !== undefined && !dictionary(value.incidents))
  )
    return false;
  return (
    Object.entries(value.sessions).every(
      ([id, row]) =>
        uuid.test(id) &&
        dictionary(row) &&
        Number.isSafeInteger(row.at) &&
        typeof row.attempts === 'number' &&
        Number.isSafeInteger(row.attempts) &&
        row.attempts > 0 &&
        row.attempts <= 3 &&
        typeof row.user === 'string' &&
        (row.role === undefined ||
          (typeof row.role === 'string' &&
            /^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/.test(row.role))) &&
        (row.assignment === undefined || typeof row.assignment === 'string') &&
        (row.told === undefined || typeof row.told === 'boolean'),
    ) &&
    Object.entries(value.incidents ?? {}).every(
      ([minute, group]) =>
        /^\d+$/.test(minute) &&
        dictionary(group) &&
        Array.isArray(group.agents) &&
        typeof group.queued === 'number' &&
        Number.isSafeInteger(group.queued) &&
        group.queued >= 0 &&
        group.queued <= group.agents.length &&
        (group.observed === undefined ||
          Number.isSafeInteger(group.observed)) &&
        group.agents.every(
          (name) => typeof name === 'string' && uuid.test(name),
        ),
    )
  );
}

function update<T>(
  paths: Paths,
  change: (state: State, save: () => void) => T,
) {
  ensureRoot(paths);
  const file = join(paths.root, 'provider-exits.json');
  return withLock(file + '.lock', () => {
    const state: unknown = existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8'))
      : { sessions: {}, incidents: {} };
    if (!validState(state)) throw new Error('Invalid provider exit receipts');
    return change(state, () =>
      writePrivate(file, JSON.stringify(state) + '\n'),
    );
  });
}

const actionPrefix = 'ACTION: ';
const exhaustedMessage = 'lost its provider process again after two resumes.';
const incidentPrefix =
  'INCIDENT: provider processes exited in the same minute for ';
// The lead can receive a notice from another project sharing its desk.
function ownNotice(text: string, prefix: string) {
  return text.replace(/^\[[^\]\r\n]+\] /, '').startsWith(prefix);
}

const recovery =
  'Continue the interrupted turn from the last completed step after a provider process exit. Check ownership and open work first.';

// Only a new external user message opens another retry budget. Our own
// queued messages also advance Paseo's lastUserMessageAt.
export function recoverExit(
  paths: Paths,
  runtime: AgentRuntime,
  id: string,
  role: string,
  exit: Exit,
  prompt: string,
  out: (line: string) => void,
  assignment: string,
  stillAssigned: () => boolean = () => true,
) {
  // The same daemon error can remain visible for several listings.
  // Skip the expensive log read when delivery was already claimed.
  let seen: Receipt | undefined;
  try {
    seen = update(paths, (state) => state.sessions[id]);
  } catch {
    // Never reset a retry budget on unreadable state. Ordinary settlement
    // still applies to this session.
    out('Could not read provider exit receipts. Skipping recovery.');
    return 'failed';
  }
  if (seen && seen.at >= exit.at)
    return seen.at === exit.at && seen.attempts > 2 ? 'exhausted' : 'seen';
  const messages = runtime.logs(id, 100, { filter: 'text' }).messages;
  const user = messages
    .slice()
    .reverse()
    .find(
      (one) =>
        one.type === 'user_message' &&
        !one.text.startsWith(recovery) &&
        !ownNotice(one.text, incidentPrefix) &&
        !(
          ownNotice(one.text, actionPrefix) &&
          one.text.includes(exhaustedMessage)
        ),
    )?.id;
  if (!stillAssigned()) return 'changed';
  const claim = update(paths, (state, save) => {
    const previous = state.sessions[id];
    if (previous && previous.at >= exit.at)
      return previous.at === exit.at && previous.attempts > 2
        ? 'exhausted'
        : 'seen';
    const newTurn = user && user !== previous?.user;
    const attempts = (newTurn ? 0 : (previous?.attempts ?? 0)) + 1;
    if (attempts > 3) return 'exhausted';
    const minute = String(Math.floor(exit.at / 60000));
    const group = ((state.incidents ??= {})[minute] ??= {
      agents: [],
      queued: 0,
    });
    if (!group.agents.includes(id)) group.agents.push(id);
    state.sessions[id] = {
      at: exit.at,
      attempts,
      user: user ?? previous?.user ?? '',
      role,
      assignment,
      told: !newTurn && previous?.told === true,
    };
    // Keep the original three-attempt budget independent of the notice queue.
    save();
    return attempts;
  });
  if (typeof claim === 'string') return claim;
  const reason =
    nameOf(id, { role }) + ': provider process exited with code ' + exit.code;
  if (claim === 3) {
    out('Gave up after two resumes: ' + reason);
    return 'exhausted';
  }
  const result = runtime.resume(id, recovery + ' ' + prompt);
  out(
    `${result.delivered ? 'resumed' : 'could not resume'} ${reason} (attempt ${claim}/2)`,
  );
  return result.delivered ? 'resumed' : 'failed';
}

const nameOf = (id: string, row: Pick<Receipt, 'role'> | undefined) =>
  (row?.role ?? 'session') + ' (' + id.slice(0, 8) + ')';
const day = 24 * 60 * 60_000;

// A lead that cannot receive its own escalation needs an operator-visible
// record independent of the message transport.
export function leadExitStatus(paths: Paths, now: Date): string[] {
  const file = join(paths.root, 'provider-exits.json');
  if (!existsSync(file)) return [];
  try {
    const state: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!validState(state)) throw new Error('invalid receipts');
    return Object.entries(state.sessions)
      .filter(
        ([, row]) =>
          row.role === TASK_PROJECT.desk &&
          row.attempts > 2 &&
          now.getTime() - row.at < day,
      )
      .map(
        ([id, row]) =>
          `Lead (${id.slice(0, 8)}) exhausted both provider resumes at ${new Date(row.at).toISOString()}. Check the provider and open assignment.`,
      );
  } catch {
    return ['Provider exit receipts unreadable.'];
  }
}

// A replacement can post the verdict under a different session id.
export function reviewExitOpen(
  rows: readonly ReviewRequest[],
  id: string,
  assignment: string | undefined,
) {
  const assigned = rows.find(
    (review) => review.id === assignment && review.agent === id,
  );
  return (
    !!assigned &&
    assigned.status !== 'stale' &&
    !rows.some(
      (other) =>
        other.repo === assigned.repo &&
        other.number === assigned.number &&
        other.head === assigned.head &&
        other.reviewer === assigned.reviewer &&
        other.status !== 'stale' &&
        other.requestedAt >= assigned.requestedAt &&
        (other.status !== 'failed' || !failedAsksAgain(other)) &&
        other.verdict &&
        other.verdict.word !== 'WITHDRAWN',
    )
  );
}

export function reportExits(
  paths: Paths,
  runtime: AgentRuntime,
  lead: string,
  now: Date,
  out: (line: string) => void,
  available: () => boolean,
  applies: (id: string, receipt: Receipt) => boolean,
) {
  if (!existsSync(join(paths.root, 'provider-exits.json'))) return;
  // Recycle owns lead-notes under recycle.lock. Move completed groups
  // into its retry book before acknowledging them to dispatch.
  const snapshot = update(paths, (state, save) => {
    let changed = false;
    const incidents = state.incidents ?? {};
    for (const [minute, group] of Object.entries(incidents)) {
      const at = Number(minute) * 60000;
      if (at + 60000 > now.getTime()) continue;
      // A capped builder pass can close a minute before review dispatch
      // observes its peer. Extend a pending group, never resend a sent one.
      if (group.observed === undefined) {
        group.observed = now.getTime();
        changed = true;
      }
      const { agents, queued } = group;
      if (agents.length > 1 && agents.length > queued) {
        if (!queued || readBook(paths, out).pending['incident:' + at]) {
          queueLeadNote(paths, { kind: 'provider-exit', at, agents }, out);
        }
        group.queued = agents.length;
        changed = true;
      }
      // Only the grouping index ages out. Delivery has its own lifetime.
      if (now.getTime() - group.observed >= day) {
        delete incidents[minute];
        changed = true;
      }
    }
    for (const [id, row] of Object.entries(state.sessions)) {
      if (row.role && row.attempts > 2 && !row.told) {
        if (id === lead || row.role === TASK_PROJECT.desk)
          out(actionLine(id, row));
        else
          queueLeadNote(
            paths,
            { kind: 'provider-exit', at: row.at, agents: [id] },
            out,
          );
        row.told = true;
        changed = true;
      }
    }
    if (changed) save();
    return state;
  });
  retryLeadNotes({
    paths,
    out,
    provider: (notices) => {
      const lines: string[] = [];
      const dropped: typeof notices = [];
      for (const notice of notices) {
        const { agents, at } = notice;
        // Incidents describe history. Only actions depend on current work.
        if (agents.length > 1) {
          lines.push(
            incidentPrefix +
              agents.map((id) => nameOf(id, snapshot.sessions[id])).join(', '),
          );
          continue;
        }
        const id = agents[0]!;
        const row = snapshot.sessions[id];
        if (!row || row.attempts < 3 || row.at !== at || !applies(id, row)) {
          dropped.push(notice);
          out('Dropped provider action: assignment ended or recovered.');
          continue;
        }
        lines.push(actionLine(id, row));
      }
      if (!lines.length || !available()) return dropped;
      if (
        !runtime.send(
          lead,
          deskTag('lead', process.env) + lines.join('\n'),
          sendBehavior(process.env),
        ).delivered
      )
        return dropped;
      lines.forEach(out);
      return notices;
    },
  });
}

function actionLine(id: string, row: Receipt) {
  return `${actionPrefix}${nameOf(id, row)} ${exhaustedMessage} Check the provider and open assignment.`;
}

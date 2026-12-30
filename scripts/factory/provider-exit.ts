import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { agentRecord, paseoAgents } from './paseo-records.ts';
import type { AgentRuntime, RuntimeSession } from './runtime/index.ts';
import { writePrivate } from './seat-state.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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
};
type State = {
  sessions: Record<string, Receipt>;
};

function dictionary(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validState(value: unknown): value is State {
  if (!dictionary(value) || !dictionary(value.sessions)) return false;
  return Object.entries(value.sessions).every(
    ([id, row]) =>
      uuid.test(id) &&
      dictionary(row) &&
      Number.isSafeInteger(row.at) &&
      typeof row.attempts === 'number' &&
      Number.isSafeInteger(row.attempts) &&
      row.attempts > 0 &&
      row.attempts <= 3 &&
      typeof row.user === 'string',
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
      : { sessions: {} };
    if (!validState(state)) throw new Error('Invalid provider exit receipts');
    return change(state, () =>
      writePrivate(file, JSON.stringify(state) + '\n'),
    );
  });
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
      (one) => one.type === 'user_message' && !one.text.startsWith(recovery),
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
    state.sessions[id] = {
      at: exit.at,
      attempts,
      user: user ?? previous?.user ?? '',
    };
    // Claim before queueing. A crash after delivery must not duplicate it.
    save();
    return attempts;
  });
  if (typeof claim === 'string') return claim;
  const reason =
    role +
    ' (' +
    id.slice(0, 8) +
    '): provider process exited with code ' +
    exit.code;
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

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
  role: string;
  told?: boolean;
};
type State = {
  sessions: Record<string, Receipt>;
  incidents: Record<string, string[]>;
};

function dictionary(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validState(value: unknown): value is State {
  if (
    !dictionary(value) ||
    !dictionary(value.sessions) ||
    !dictionary(value.incidents)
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
        typeof row.user === 'string' &&
        typeof row.role === 'string' &&
        (row.told === undefined || typeof row.told === 'boolean'),
    ) &&
    Object.entries(value.incidents).every(
      ([minute, names]) =>
        /^\d+$/.test(minute) &&
        Array.isArray(names) &&
        names.every((name) => typeof name === 'string'),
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
      (one) =>
        one.type === 'user_message' &&
        !one.text.startsWith(recovery) &&
        !one.text.startsWith(incidentPrefix) &&
        !(
          one.text.startsWith(actionPrefix) &&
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
    const minute = String(Math.floor(exit.at / 60000));
    const group = (state.incidents[minute] ??= []);
    const name = role + ' (' + id.slice(0, 8) + ')';
    if (!group.includes(name)) group.push(name);
    state.sessions[id] = {
      at: exit.at,
      attempts,
      user: user ?? previous?.user ?? '',
      role,
      told: !newTurn && previous?.told === true,
    };
    // Claim before queueing. A crash after delivery must not duplicate it.
    save();
    if (attempts > 2) return 'exhausted';
    return { name, attempts };
  });
  if (typeof claim === 'string') return claim;
  const result = runtime.resume(id, recovery + ' ' + prompt);
  out(
    `${result.delivered ? 'resumed' : 'could not resume'} ${claim.name}: provider process exited with code ${exit.code} (attempt ${claim.attempts}/2)`,
  );
  return result.delivered ? 'resumed' : 'failed';
}

export function reportExits(
  paths: Paths,
  runtime: AgentRuntime,
  lead: string | undefined,
  now: Date,
  out: (line: string) => void,
) {
  if (!existsSync(join(paths.root, 'provider-exits.json'))) return;
  // Only recycle reports under recycle.lock. Dispatch can record a new
  // exit during a send, so acknowledge just the snapshot that was sent.
  const snapshot = update(paths, (state) => state);
  for (const [minute, names] of Object.entries(snapshot.incidents)) {
    if (Number(minute) >= Math.floor(now.getTime() / 60000)) continue;
    if (names.length > 1) {
      const line = incidentPrefix + names.join(', ');
      if (lead && !runtime.send(lead, line).delivered) continue;
      out(line);
    }
    update(paths, (state, save) => {
      const remaining = state.incidents[minute]?.filter(
        (name) => !names.includes(name),
      );
      if (remaining?.length) state.incidents[minute] = remaining;
      else delete state.incidents[minute];
      save();
    });
  }
  for (const [id, row] of Object.entries(snapshot.sessions)) {
    if (row.attempts <= 2 || row.told) continue;
    const line = `${actionPrefix}${row.role} (${id.slice(0, 8)}) ${exhaustedMessage} Check the provider and open assignment.`;
    if (lead && id !== lead && !runtime.send(lead, line).delivered) continue;
    out(line);
    update(paths, (state, save) => {
      const current = state.sessions[id];
      if (current && current.user === row.user && current.attempts > 2) {
        current.told = true;
        save();
      }
    });
  }
}

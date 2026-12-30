import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import type { Paths } from './log.ts';
import { agentRecord, paseoAgents } from './paseo-records.ts';
import type { AgentRuntime, RuntimeSession } from './runtime/index.ts';
import { writePrivate } from './seat-state.ts';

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
    !/^[a-f0-9-]{36}$/.test(session.id)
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

function update<T>(
  paths: Paths,
  change: (state: State, save: () => void) => T,
) {
  const file = join(paths.root, 'provider-exits.json');
  return withLock(file + '.lock', () => {
    const state: State = existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8'))
      : { sessions: {}, incidents: {} };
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
  const seen = update(paths, (state) => state.sessions[id]);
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
  return update(paths, (state, save) => {
    const previous = state.sessions[id];
    if (previous && previous.at >= exit.at)
      return previous.at === exit.at && previous.attempts > 2
        ? 'exhausted'
        : 'seen';
    const attempts =
      (user && user !== previous?.user ? 0 : (previous?.attempts ?? 0)) + 1;
    const minute = String(Math.floor(exit.at / 60000));
    const group = (state.incidents[minute] ??= []);
    const name = role + ' (' + id.slice(0, 8) + ')';
    if (!group.includes(name)) group.push(name);
    state.sessions[id] = {
      at: exit.at,
      attempts,
      user: user ?? previous?.user ?? '',
      role,
    };
    // Claim before queueing. A crash after delivery must not duplicate it.
    save();
    if (attempts > 2) return 'exhausted';
    const result = runtime.resume(id, recovery + ' ' + prompt);
    out(
      `${result.delivered ? 'resumed' : 'could not resume'} ${name}: provider process exited with code ${exit.code} (attempt ${attempts}/2)`,
    );
    return result.delivered ? 'resumed' : 'failed';
  });
}

export function reportExits(
  paths: Paths,
  runtime: AgentRuntime,
  lead: string,
  now: Date,
  out: (line: string) => void,
) {
  if (!existsSync(join(paths.root, 'provider-exits.json'))) return;
  update(paths, (state, save) => {
    for (const [minute, names] of Object.entries(state.incidents)) {
      if (Number(minute) >= Math.floor(now.getTime() / 60000)) continue;
      if (names.length > 1) {
        const line =
          'INCIDENT: provider processes exited in the same minute for ' +
          names.join(', ');
        if (!runtime.send(lead, line).delivered) continue;
        out(line);
      }
      delete state.incidents[minute];
      save();
    }
    for (const [id, row] of Object.entries(state.sessions)) {
      if (row.attempts > 2 && !row.told) {
        const line = `ACTION: ${row.role} (${id.slice(0, 8)}) lost its provider process again after two resumes. Check the provider and open assignment.`;
        if (!runtime.send(lead, line).delivered) continue;
        row.told = true;
        out(line);
        save();
      }
    }
  });
}

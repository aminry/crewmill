import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LockBusyError, withLock } from './lock.ts';
import type { Runner } from './runner.ts';
import type { AgentRuntime } from './runtime/runtime.ts';

interface Sample {
  pid: number;
  start: string;
  owner: string;
  command: string;
  tool: 'find' | 'grep' | 'rg' | 'du' | null;
  age: number;
  cpu: number;
  disk: number | null;
}

interface Book {
  cursor: number;
  seen: Record<string, { at: number; told: boolean; sent?: boolean }>;
}

interface Pass {
  run: Runner;
  runtime: Pick<AgentRuntime, 'kind' | 'inspect'>;
  root: string;
  scratch: string;
  now: number;
  armed: boolean;
  out: (line: string) => void;
  tellLead: (line: string) => boolean;
}

function read(path: string): Book {
  try {
    const book = JSON.parse(readFileSync(path, 'utf8')) as Book;
    if (!Number.isSafeInteger(book.cursor) || !book.seen) throw new Error();
    return book;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { cursor: 0, seen: {} };
  }
}

function scan(pass: Pass, cursor: number, target: Sample | null) {
  const result = pass.run(
    'python3',
    ['-I', join(import.meta.dirname, 'orphan-processes.py')],
    {
      input: JSON.stringify({
        cursor,
        target,
        scratch: pass.scratch,
        project: process.env.FACTORY_PROJECT_ID ?? '',
        variable:
          pass.runtime.kind === 'standalone'
            ? 'CREWMILL_SESSION_ID'
            : 'PASEO_AGENT_ID',
      }),
      timeoutMs: 5000,
    },
  );
  if (result.code !== 0) throw new Error();
  return JSON.parse(result.stdout) as {
    rows: Sample[];
    cursor: number;
    unread: number;
  };
}

function archived(pass: Pass, row: Sample) {
  const session = pass.runtime.inspect(row.owner);
  return (
    session.id === row.owner &&
    session.archived === true &&
    Date.parse(session.createdAt ?? '') <= pass.now - row.age * 1000
  );
}

function save(file: string, book: Book) {
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify(book), { mode: 0o600 });
  renameSync(temp, file);
}

// Armed passes hold recycle.lock throughout. Dry observations are unlocked,
// so merge only their cursor into the latest book under that same lock.
function saveDryCursor(pass: Pass, file: string, cursor: number) {
  try {
    withLock(
      join(pass.root, 'recycle.lock'),
      () => {
        save(file, { ...read(file), cursor });
      },
      { timeoutMs: 0 },
    );
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    pass.out('kept cursor: recycle lock busy');
  }
}

export function orphanProcesses(pass: Pass) {
  try {
    const file = join(pass.root, 'orphan-processes.json');
    const book = read(file);
    const batch = scan(pass, book.cursor, null);
    if (batch.unread)
      pass.out(`kept ${batch.unread} processes with unreadable identity`);
    book.cursor = batch.cursor;
    for (const [key, mark] of Object.entries(book.seen)) {
      if (pass.now - mark.at > 48 * 3600_000) delete book.seen[key];
    }
    let acted = false;
    for (const row of batch.rows) {
      const key = [row.pid, row.start, row.command, row.owner, row.tool].join(
        '/',
      );
      const previous = book.seen[key];
      const what = `session ${row.owner.slice(0, 8)} pid ${row.pid} ${row.tool ?? 'other command'} age ${row.age}s CPU ${row.cpu}% disk ${row.disk === null ? 'unavailable' : row.disk + 'B'}`;
      let confirmed = false;
      try {
        confirmed = archived(pass, row);
      } catch {
        pass.out('kept: session unreadable: ' + what);
        continue;
      }
      if (!confirmed) {
        pass.out('kept: session live or unproven: ' + what);
        continue;
      }
      if (!pass.armed || !previous) {
        pass.out('listed: ' + what);
        if (pass.armed) book.seen[key] = { at: pass.now, told: false };
        continue;
      }
      previous.at = pass.now;
      if (previous.told) continue;
      if (acted) break;
      acted = true;
      // Resume immediately after the action even if the reader returned more.
      book.cursor = row.pid;
      if (row.tool && !previous.sent) {
        // The helper samples the exact pid again immediately before TERM.
        const stopped = scan(pass, 0, row).rows.length === 1;
        pass.out(
          (stopped
            ? 'sent SIGTERM: '
            : 'kept: identity changed or unreadable: ') + what,
        );
        previous.sent = stopped;
      } else {
        const reason = previous.sent
          ? 'Still running after SIGTERM: '
          : 'Orphaned command: ';
        previous.told = pass.tellLead(reason + what);
        if (!previous.told) pass.out('kept: lead notice failed: ' + what);
      }
    }
    if (pass.armed) save(file, book);
    else saveDryCursor(pass, file, batch.cursor);
  } catch {
    pass.out(
      'DOUBT: orphan process pass incomplete: cannot verify processes, session or state',
    );
  }
}

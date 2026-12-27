// Only an explicit installation can take this path. The scheduler API's
// loaded() conflates absence with a failed query, so check the native answer
// and require positive evidence from both the manager and the process table.
import { realpathSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, sep } from 'node:path';

type Query = (command: string, args: string[]) => string | undefined;

const query: Query = (cmd, args) => {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status === 0) return result.stdout;
};

function stopped(label: string, platform: string, run: Query) {
  if (platform === 'linux') {
    const report = run('systemctl', [
      '--user',
      'show',
      label + '.service',
      '--property=LoadState,ActiveState,SubState,MainPID',
    ]);
    if (!report) return false;
    return /^LoadState=(loaded|not-found)$/m.test(report) &&
      /^ActiveState=(inactive|failed)$/m.test(report) &&
      /^SubState=(dead|failed)$/m.test(report) &&
      /^MainPID=0$/m.test(report)
      ? report
      : false;
  }
  if (platform !== 'darwin') return false;
  const list = run('launchctl', ['list']);
  if (!list) return false;
  const [header, ...lines] = list.trim().split('\n');
  if (!/^PID\s+Status\s+Label$/.test(header ?? '')) return false;
  let match = 'absent';
  for (const line of lines) {
    const row = /^(-|\d+)\s+-?\d+\s+(\S+)$/.exec(line);
    if (!row) return false;
    if (row[2] === label) {
      if (row[1] !== '-' || match !== 'absent') return false;
      match = line;
    }
  }
  return match;
}

// Transmit only bounded, installation-owned reason codes. Neither file
// contents nor command lines nor provider environments go back over SSH.
type InspectPid = (pid: number) => boolean;
const alive: InspectPid = (pid) => {
  try {
    // The launch pid is also the private process group's id. Descendants
    // can outlive their leader, so prove the absence of both.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
};

function numberAt(file: string, pid = false) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > 20)
    throw Error('invalid turn record');
  const raw = readFileSync(file, 'utf8');
  const value = Number(raw);
  if (
    String(value) !== raw ||
    !Number.isSafeInteger(value) ||
    value < (pid ? -1 : 0)
  )
    throw Error('invalid turn record');
  return value;
}

function directory(path: string) {
  if (!lstatSync(path).isDirectory()) throw Error('missing directory');
  return readdirSync(path);
}

function recordedTurns(root: string, running: InspectPid) {
  for (const name of directory(root)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) return 'records';
    const folder = join(root, name);
    const entries = directory(folder);
    const turns = join(folder, 'turns');
    const keys = directory(turns);
    if (!keys.length) return 'records';
    const owners = new Set<number>();
    for (const index of ['last', 'pending']) {
      if (!entries.includes(index)) continue;
      const n = numberAt(join(folder, index));
      if (!keys.includes(String(n))) return 'records';
      owners.add(n);
    }
    for (const key of keys) {
      const n = Number(key);
      if (!Number.isSafeInteger(n) || n < 0 || String(n) !== key)
        return 'records';
      const dir = join(turns, key);
      const files = directory(dir);
      if (
        !owners.has(n) &&
        files.length === 1 &&
        files[0] === 'cancelled' &&
        lstatSync(join(dir, 'cancelled')).isFile()
      )
        continue;
      const pid = numberAt(join(dir, 'pid'), true);
      if (pid === 0) return 'records';
      if (pid > 0) {
        // There is no start stamp in protocol 1. A reused pid or ambiguous
        // ownership must be checked by the operator, never signalled here.
        try {
          if (running(pid) || running(-pid)) return 'pid ' + pid;
        } catch {
          return 'pid ' + pid;
        }
      }
      if (!owners.size) return 'records';
    }
  }
}

function liveLeader(root: string, run: Query) {
  // Same marker and process group convention as groupLeadersNaming. Scan the
  // entire installation even if a crash left no record for one of its CLIs.
  const table = run('ps', ['-A', '-ww', '-o', 'pid=,pgid=,command=']);
  if (!table?.trim()) return 'scan';
  let self = false;
  for (const line of table.trimEnd().split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!row) return 'scan';
    const pid = Number(row[1]);
    if (pid === process.pid) self = true;
    if (row[1] === row[2] && row[3]!.includes(root + sep)) return 'pid ' + pid;
  }
  return self ? undefined : 'scan';
}

export function repairRefusal(
  home: string,
  id: string,
  platform = process.platform,
  run = query,
  running = alive,
) {
  const label = 'crewmill.runner.' + id;
  // Both readings must show the same stopped job. Ignore unrelated changes
  // to other jobs of the runner account.
  const first = stopped(label, platform, run);
  if (!first) return 'scheduler';
  let root: string;
  try {
    // The daemon normalizes the home before building a CLI command line.
    // Verify the final component itself before resolving any home aliases.
    const sessions = join(home, 'sessions');
    if (!lstatSync(sessions).isDirectory()) return 'records';
    root = realpathSync(sessions);
    const reason = recordedTurns(root, running);
    if (reason) return reason;
  } catch {
    return 'records';
  }
  const leader = liveLeader(root, run);
  if (leader) return leader;
  return stopped(label, platform, run) === first ? null : 'scheduler';
}

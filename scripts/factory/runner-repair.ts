// Only an explicit installation can take this path. The scheduler API's
// loaded() conflates absence with a failed query, so check the native answer
// and require positive evidence from both the manager and the process table.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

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
    return (
      /^LoadState=(loaded|not-found)$/m.test(report) &&
      /^ActiveState=(inactive|failed)$/m.test(report) &&
      /^SubState=(dead|failed)$/m.test(report) &&
      /^MainPID=0$/m.test(report)
    );
  }
  if (platform !== 'darwin') return false;
  const list = run('launchctl', ['list']);
  if (!list) return false;
  const [header, ...lines] = list.trim().split('\n');
  if (!/^PID\s+Status\s+Label$/.test(header ?? '')) return false;
  for (const line of lines) {
    const row = /^(-|\d+)\s+-?\d+\s+(\S+)$/.exec(line);
    if (!row || (row[2] === label && row[1] !== '-')) return false;
  }
  return true;
}

/** Never log ps or /proc output, even on a failed or inconclusive check. */
export function repairAllowed(
  home: string,
  id: string,
  platform = process.platform,
  run = query,
  readEnv = (pid: number) => readFileSync('/proc/' + pid + '/environ', 'utf8'),
) {
  const uid = process.getuid!();
  const label = 'crewmill.runner.' + id;
  if (!stopped(label, platform, run)) return false;
  const args = ['-U', String(uid), '-ww', '-o', 'pid=,state=,command='];
  const table = run('ps', args);
  if (!table?.trim()) return false;
  const expanded =
    platform === 'darwin' ? run('ps', ['-E', ...args]) : undefined;
  const mac = new Map<number, string>();
  for (const line of expanded?.split('\n') ?? []) {
    const match = /^\s*(\d+)\s+\S+\s+(.+)$/.exec(line);
    if (match) mac.set(Number(match[1]), match[2]!);
  }
  let sawSelf = false;
  for (const line of table.trimEnd().split('\n')) {
    const row = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!row) return false;
    const pid = Number(row[1]),
      command = row[3]!;
    if (row[2]!.startsWith('Z')) continue;
    let vars: string;
    if (platform === 'linux') {
      try {
        vars = readEnv(pid).replaceAll('\0', ' ');
      } catch (error) {
        // A process may have exited after the snapshot.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return false;
      }
    } else {
      const full = mac.get(pid);
      if (!full?.startsWith(command + ' ')) return false;
      vars = full.slice(command.length + 1);
    }
    if (pid === process.pid) sawSelf = /(^| )PATH=/.test(vars);
    if (
      !vars ||
      command.includes(join(home, 'sessions') + '/') ||
      vars.includes('CREWMILL_RELAY_SOCKET=' + join(home, 'relay.sock')) ||
      vars.includes('CREWMILL_SESSION_ID=')
    )
      return false;
  }
  // A restart during the scan must leave the job untouched.
  return sawSelf && stopped(label, platform, run);
}

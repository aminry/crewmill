import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { realRunner, type Runner } from './runner.ts';

const prefix = '.fleet-tick-';
const slowTickMs = 180_000;

export function scheduleFleetReports(report: () => void) {
  setTimeout(() => {
    report();
    setInterval(report, 60_000);
  }, slowTickMs);
}

// Only fixed executable names can reach logs or messages. Even a process
// name can contain arbitrary text. Never request command arguments from ps.
const commands = new Set([
  'bash',
  'sh',
  'node',
  'python',
  'python3',
  'gh',
  'git',
  'aws',
  'curl',
  'jq',
  'ssh',
  'docker',
  'sleep',
  'find',
  'du',
  'df',
  'rsync',
  'stat',
]);

interface Step {
  pid: number;
  parent: number;
  seconds: number;
  command: string;
}

// Linux comm reports Node's thread name. Darwin can report the framework
// executable for Python instead of the launcher used by the hook.
function commandName(name: string) {
  if (name === 'MainThread' || name === 'node-MainThread') return 'node';
  if (name === 'Python') return 'python3';
  return commands.has(name) ? name : 'other';
}

function snapshot(run: Runner) {
  const args = ['-axo', 'pid=,ppid=,stat=,etime=,comm='];
  if (process.platform === 'darwin') args.unshift('-c');
  const result = run('/bin/ps', args, { timeoutMs: 2000 });
  const steps = new Map<number, Step>();
  if (result.code !== 0) return steps;
  for (const line of result.stdout.split('\n')) {
    const match =
      /^\s*(\d+)\s+(\d+)\s+([^Z\s]\S*)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.+)$/.exec(
        line,
      );
    if (!match) continue;
    const [, pid, parent, , days = '0', hours = '0', minutes, seconds, path] =
      match;
    const name = basename(path!.trim());
    // The reporting worker itself starts ps under the tick.
    if (name === 'ps') continue;
    steps.set(Number(pid), {
      pid: Number(pid),
      parent: Number(parent),
      seconds:
        ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 +
        Number(seconds),
      command: commandName(name),
    });
  }
  return steps;
}

export function fleetProgress(
  home: string,
  run: Runner = realRunner,
  now = Date.now(),
  onlyPid?: number,
) {
  try {
    const markers = readdirSync(home).filter((name) => name.startsWith(prefix));
    if (!markers.length) return;
    const steps = snapshot(run);
    let longest = -1;
    let detail: string | undefined;
    for (const marker of markers) {
      const match = /^(\d+)-(\d+)$/.exec(marker.slice(prefix.length));
      if (!match) continue;
      const pid = Number(match[1]);
      if (onlyPid !== undefined && pid !== onlyPid) continue;
      const age = Math.floor((now - Number(match[2])) / 1000);
      const root = steps.get(pid);
      // A dead tick can leave its marker behind. A reused PID started later.
      if (
        !root ||
        root.command !== 'node' ||
        age < 0 ||
        root.seconds < age - 1 ||
        age <= longest
      )
        continue;
      longest = age;
      let step = root;
      const seen = new Set<number>();
      while (!seen.has(step.pid)) {
        seen.add(step.pid);
        const children = [...steps.values()].filter(
          (child) => child.parent === step.pid,
        );
        if (!children.length) break;
        // For parallel commands follow the longest outstanding wait.
        step = children.reduce((a, b) => (a.seconds >= b.seconds ? a : b));
      }
      detail = `fleet tick ${age}s, step runner-fleet/${step.command} waiting ${Math.min(age, step.seconds)}s`;
    }
    return detail;
  } catch {
    return undefined;
  }
}

// A hard kill bypasses finally. Only reap a marker on a definite missing
// process. A permissions failure or an unavailable ps proves nothing.
function reapDeadTicks(home: string) {
  for (const name of readdirSync(home)) {
    const match = /^\.fleet-tick-([1-9]\d*)-\d+$/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH')
        unlinkSync(join(home, name));
    }
  }
}

// The hook and its checkout checks block the main thread in spawnSync.
export function monitorFleetTick(home: string, tick: () => number) {
  const file = join(
    home,
    prefix + String(process.pid) + '-' + String(Date.now()),
  );
  let worker: Worker | undefined;
  let created = false;
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    created = true;
    worker = new Worker(
      new URL('./fleet-progress-worker.ts', import.meta.url),
      {
        workerData: home,
      },
    );
    worker.on('error', () => {});
    reapDeadTicks(home);
  } catch {
    // A diagnostic failure must never prevent a pass.
  }
  try {
    return tick();
  } finally {
    void worker?.terminate();
    try {
      if (created) unlinkSync(file);
    } catch {
      // Readers also check process lifetime after a hard kill.
    }
  }
}

// `node run-group.ts <timeout ms> <command> [args]...`: runs a command in a
// process group of its own and, when it exits or runs out of time, kills the
// whole group, so no grandchild (a test worker, an install script) outlives it
// still running the code under test (runner.ts, `group`). Its output goes
// straight to this process's own. Exits with the command's status, 124 when it
// ran out of time, or 128 plus the signal that ended it.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import process from 'node:process';

const [timeoutText = '', command, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutText);
if (!command || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
  process.stderr.write(
    'usage: run-group.ts <timeout ms> <command> [args]...\n',
  );
  process.exit(2);
}
const child = spawn(command, args, { detached: true, stdio: 'inherit' });
const killGroup = () => {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is gone already.
  }
};
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  killGroup();
}, timeoutMs);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
  process.on(signal, () => {
    killGroup();
    process.exit(128 + constants.signals[signal]);
  });
child.on('error', (error) => {
  clearTimeout(timer);
  process.stderr.write(`${command}: ${error.message}\n`);
  process.exit(127);
});
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  // What it left behind in its group goes with it.
  killGroup();
  if (timedOut) {
    process.stderr.write(`${command}: timed out after ${timeoutMs} ms\n`);
    process.exit(124);
  }
  process.exit(code ?? 128 + (signal ? constants.signals[signal] : 0));
});

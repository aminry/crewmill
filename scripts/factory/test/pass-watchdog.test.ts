// The time bound on a job's pass (issue 334, criterion 7), with real child
// processes: a pass that blocks in its own code, as the incident's did, can
// only be ended from outside.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { releaseHeldBy } from '../lock.ts';
import {
  passSteps,
  supervisePass,
  timedRunner,
  untimedSteps,
} from '../pass-watchdog.ts';
import type { Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// Real child passes, some bounded at 12 s, on runners that may be loaded.
vi.setConfig({ testTimeout: 120_000 });

const factory = fileURLToPath(new URL('..', import.meta.url));

/** A pass with the real step reporter and locks, doing what `kind` says. */
const PASS = `
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { withLock } from ${JSON.stringify(join(factory, 'lock.ts'))};
import { passSteps, timedRunner } from ${JSON.stringify(join(factory, 'pass-watchdog.ts'))};
import { realRunner } from ${JSON.stringify(join(factory, 'runner.ts'))};
const [kind, root, code] = process.argv.slice(2);
const steps = passSteps();
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sleeper, 0, 0, ms);
const forever = () => Atomics.wait(sleeper, 0, 0);
steps.during('test pass', 60_000, () => {
  if (kind === 'ends') {
    steps.during('quick step', 5_000, () => sleep(50));
    process.exitCode = Number(code);
    return;
  }
  withLock(join(root, 'review-dispatch.lock'), () => {
    if (kind === 'hang')
      steps.during('read seat state', 400, forever);
    if (kind === 'slow')
      for (let i = 0; ; i += 1) steps.during('step ' + i, 5_000, () => sleep(100));
    if (kind === 'outer')
      steps.during('outer', 3_000, () => {
        steps.during('inner', 30_000, () => sleep(4_000));
        forever();
      });
    if (kind === 'command') {
      const run = timedRunner(realRunner, steps, 90_000);
      // Its own timeout sends SIGTERM, which it ignores: spawnSync waits on.
      run('sh', ['-c', 'echo $$ > ' + join(root, 'command.pid') + '; trap "" TERM; exec sleep 600'], { timeoutMs: 200 });
    }
  }, { timeoutMs: 0 });
});
`;

function pass(kind: string, limitMs: number, code = '0') {
  const root = testTempDir('pass-watchdog-');
  const script = join(root, 'pass.ts');
  writeFileSync(script, PASS);
  // A lock another live process holds stays where it is.
  mkdirSync(join(root, 'review-sessions.lock'));
  writeFileSync(
    join(root, 'review-sessions.lock', 'owner'),
    JSON.stringify({ pid: process.pid, start: 'another holder' }),
  );
  const lines: string[] = [];
  const started = Date.now();
  const result = supervisePass({
    name: 'test pass',
    command: process.execPath,
    args: [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      script,
      kind,
      root,
      code,
    ],
    env: process.env,
    limitMs,
    lockRoots: [root],
    out: (line) => lines.push(line),
  }).then((exit) => ({ exit, lines, took: Date.now() - started }));
  return { root, result };
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

const killedPid = (line: string) => Number(/killed pid (\d+)/.exec(line)?.[1]);

describe('a supervised pass', () => {
  test.concurrent(
    'a step that never returns is logged by name, killed, its locks released, and the job exits 0',
    async () => {
      const { root, result } = pass('hang', 60_000);
      const { exit, lines, took } = await result;
      expect(exit).toBe(0);
      expect(lines).toEqual([
        expect.stringMatching(
          /^REVIEW ACTION: test pass hung: step "test pass > read seat state" ran [\d.]+ s \(bound 0\.4 s\); killed pid \d+, released review-dispatch\.lock$/,
        ),
      ]);
      // The step's own bound, well inside the pass's.
      expect(took).toBeLessThan(20_000);
      expect(gone(killedPid(lines[0]!))).toBe(true);
      expect(existsSync(join(root, 'review-dispatch.lock'))).toBe(false);
      expect(existsSync(join(root, 'review-sessions.lock'))).toBe(true);
    },
  );

  test.concurrent(
    'a pass whose steps each keep their bound still ends at its total bound',
    async () => {
      // Well past any start of the pass, so a step has been reported.
      const { root, result } = pass('slow', 12_000);
      const { exit, lines, took } = await result;
      expect(exit).toBe(0);
      expect(lines).toEqual([
        expect.stringMatching(
          /^REVIEW ACTION: test pass hung: pass ran \d+ s \(bound 12 s\) in step "test pass(?: > step \d+)?"; killed pid \d+, released review-dispatch\.lock$/,
        ),
      ]);
      expect(took).toBeGreaterThanOrEqual(12_000);
      expect(took).toBeLessThan(40_000);
      expect(existsSync(join(root, 'review-dispatch.lock'))).toBe(false);
    },
  );

  test.concurrent(
    'a command that outlives its own timeout is killed with the pass',
    async ({ expect }) => {
      const { root, result } = pass('command', 12_000);
      const { exit, lines } = await result;
      expect(exit).toBe(0);
      expect(lines).toEqual([
        expect.stringMatching(
          /^REVIEW ACTION: test pass hung: pass ran \d+ s \(bound 12 s\) in step "test pass > sh -c echo .*"; killed pid \d+, released review-dispatch\.lock$/,
        ),
      ]);
      const command = Number(readFileSync(join(root, 'command.pid'), 'utf8'));
      await expect.poll(() => gone(command), { timeout: 10_000 }).toBe(true);
    },
  );

  test.concurrent(
    "an outer step's own work is timed from where its inner step returned",
    async () => {
      const { result } = pass('outer', 60_000);
      const { exit, lines, took } = await result;
      expect(exit).toBe(0);
      expect(lines).toEqual([
        expect.stringMatching(
          /hung: step "test pass > outer" ran [\d.]+ s \(bound 3\.0 s\)/,
        ),
      ]);
      // The inner step alone took longer than the outer bound: timed from the
      // outer step's start, the kill would come as the inner step returned.
      expect(took).toBeGreaterThanOrEqual(7_000);
    },
  );

  test.concurrent(
    'a pass that ends gives its own exit code and logs nothing',
    async () => {
      for (const code of ['0', '3']) {
        const { exit, lines } = await pass('ends', 60_000, code).result;
        expect([exit, lines]).toEqual([Number(code), []]);
      }
    },
  );

  test('a command that cannot start is logged and the job exits 1', async () => {
    const lines: string[] = [];
    const exit = await supervisePass({
      name: 'test pass',
      command: join(testTempDir('pass-watchdog-'), 'missing'),
      args: [],
      env: process.env,
      limitMs: 60_000,
      lockRoots: [],
      out: (line) => lines.push(line),
    });
    expect(exit).toBe(1);
    expect(lines).toEqual([
      expect.stringContaining('REVIEW ACTION: test pass could not start:'),
    ]);
  });
});

test('the job exits when a killed pass does not, with its lines logged', async () => {
  const root = testTempDir('pass-watchdog-');
  const script = join(root, 'job.ts');
  // A pass the kill does not end, as one stuck in the kernel.
  writeFileSync(
    script,
    `import { supervisePass } from ${JSON.stringify(join(factory, 'pass-watchdog.ts'))};
const code = await supervisePass({
  name: 'test pass',
  command: 'sleep',
  args: ['60'],
  env: process.env,
  limitMs: 300,
  lockRoots: [],
  out: (line) => console.log(line),
  killWaitMs: 300,
  signal: () => undefined,
});
console.log('resolved ' + code);
`,
  );
  const started = Date.now();
  const job = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      script,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  let output = '';
  job.stdout.setEncoding('utf8');
  job.stdout.on('data', (chunk: string) => (output += chunk));
  const exit = await new Promise<number | null>((resolve) =>
    job.on('exit', (code) => resolve(code)),
  );
  const took = Date.now() - started;
  const pass = killedPid(output);
  try {
    process.kill(-pass, 'SIGKILL');
  } catch {
    // Gone already.
  }
  expect(exit).toBe(0);
  expect(output.split('\n').filter(Boolean)).toEqual([
    expect.stringMatching(
      /^REVIEW ACTION: test pass hung: pass ran [\d.]+ s \(bound 0\.3 s\) in step "starting"; killed pid \d+, released no locks$/,
    ),
    'resolved 0',
  ]);
  // Not the 60 s the pass would keep it.
  expect(took).toBeLessThan(30_000);
});

describe('pass steps', () => {
  test('outside a supervised pass nothing is reported or timed', () => {
    expect(passSteps({})).toBe(untimedSteps);
    expect(passSteps({ FACTORY_PASS_STEP_FD: '1' })).toBe(untimedSteps);
    expect(untimedSteps.during('a', 1, () => 7)).toBe(7);
  });

  test("a command's step is its first words, bounded by its timeout and a grace", () => {
    const seen: [string, number][] = [];
    const steps = {
      during: <T>(name: string, bound: number, body: () => T) => {
        seen.push([name, bound]);
        return body();
      },
    };
    const run: Runner = () => ({ code: 0, stdout: '', stderr: '' });
    const timed = timedRunner(run, steps, 90_000);
    timed('gh', ['api', 'repos/o/r/pulls/1', '--jq', '.']);
    timed('paseo', ['ls', '--json'], { timeoutMs: 10_000 });
    expect(seen).toEqual([
      ['gh api repos/o/r/pulls/1', 120_000],
      ['paseo ls --json', 40_000],
    ]);
  });
});

describe('releaseHeldBy', () => {
  test('removes only a lock the named holder holds', () => {
    const root = testTempDir('pass-watchdog-');
    const lock = (name: string, owner: object) => {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'owner'), JSON.stringify(owner));
      return join(root, name);
    };
    const mine = lock('a.lock', { pid: 4242, start: 'then' });
    const reused = lock('b.lock', { pid: 4242, start: 'another' });
    const other = lock('c.lock', { pid: 4243, start: 'then' });
    const holder = { pid: 4242, start: 'then' };
    expect(releaseHeldBy(mine, holder)).toBe(true);
    expect(releaseHeldBy(reused, holder)).toBe(false);
    expect(releaseHeldBy(other, holder)).toBe(false);
    expect(releaseHeldBy(join(root, 'none.lock'), holder)).toBe(false);
    expect([existsSync(mine), existsSync(reused), existsSync(other)]).toEqual([
      false,
      true,
      true,
    ]);
    // An unknown start time matches the pid alone.
    expect(releaseHeldBy(reused, { pid: 4242, start: '' })).toBe(true);
  });
});

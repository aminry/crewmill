import { chmodSync, rmSync, appendFileSync } from 'node:fs';
import { serve, privateHome } from '../runner-daemon.ts';
import { symlinkSync, statSync, writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { mkdirSync, existsSync, realpathSync } from 'node:fs';
import { testTempDir } from '../../testing/temp-dir.ts';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { handler, diskUsage } from '../runner-daemon.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';

it('adopts a live turn and refuses stale starts', async () => {
  const home = realpathSync(testTempDir('run-'));
  const folder = join(home, 'sessions', 'abc', 'turns', '2');
  const stdin = join(folder, 'input');
  const launch = {
    session: 'abc',
    n: 2,
    folder,
    stdin,
    files: [{ path: stdin, text: '' }],
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)', stdin],
    cwd: home,
    variables: {},
    turnVariables: {},
    provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
  };
  const request = { version: 1, op: 'start', launch } as const;
  const boot = () =>
    spawn(
      process.execPath,
      ['scripts/factory/crewmill-runner.ts', 'serve', 'test'],
      {
        env: {
          ...process.env,
          CREWMILL_RUNNER_HOME: home,
          RUNNER_STOP_PCT: '100',
        },
        stdio: 'inherit',
      },
    );
  let daemon = boot();
  async function start() {
    for (let i = 0; i < 100; i++) {
      const socket = createConnection(join(home, 'runner.sock'));
      try {
        await once(socket, 'connect');
      } catch {
        await new Promise((done) => setTimeout(done, 30));
        continue;
      }
      socket.write(JSON.stringify(request) + '\n');
      let reply = '';
      for await (const data of socket) reply += data;
      const response = JSON.parse(reply);
      if (response.error) throw Error(response.error);
      return response.result;
    }
    throw Error('daemon unavailable');
  }
  const first = await start();
  try {
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'runner.sock')).mode & 0o777).toBe(0o600);
    expect(first.pid).toBeGreaterThan(0);
    await new Promise((done) => setTimeout(done, 200));
    daemon.kill('SIGKILL');
    await once(daemon, 'exit');
    writeFileSync(join(folder, 'pid'), '0');
    writeFileSync(join(home, 'sessions', 'abc', 'pending'), '2');
    rmSync(join(home, 'sessions', 'abc', 'last'));
    daemon = boot();
    expect(await start()).toEqual({ pid: first.pid, running: true });
    const again = handler(home, 100);
    appendFileSync(join(folder, 'output.jsonl'), 'abc');
    const turn = { session: 'abc', n: 2 };
    expect(again({ version: 1, op: 'leaders', session: 'abc' })).toContain(
      first.pid,
    );
    expect(
      again({ version: 1, op: 'poll', turn, output: 0, stderr: 0 }),
    ).toMatchObject({ running: true });
    expect(() =>
      again({ version: 1, op: 'poll', turn, output: -1, stderr: 0 }),
    ).toThrow();
    expect(() => again({ ...request, launch: { ...launch, n: 3 } })).toThrow(
      'busy',
    );
    expect(
      again({ version: 1, op: 'poll', turn, output: 1, stderr: 0 }),
    ).toMatchObject({ output: 'YmM=' });
    expect(() =>
      again({ version: 1, op: 'signal', turn, signal: 'SIGSTOP' as 'SIGTERM' }),
    ).toThrow('invalid signal');
    expect(again(request)).toEqual({ pid: first.pid, running: true });
    expect(() => again({ ...request, launch: { ...launch, n: 1 } })).toThrow(
      'stale',
    );
    expect(
      again({ version: 1, op: 'signal', turn, signal: 'SIGTERM' }),
    ).toMatchObject({ running: true });
    await new Promise((done) => setTimeout(done, 200));
    expect(
      again({ version: 1, op: 'poll', turn, output: 3, stderr: 0 }),
    ).toMatchObject({ running: false });
  } finally {
    daemon.kill();
    if (first.pid) killFixture(first.pid);
  }
});

it('keeps active scratch and refuses writes beyond the home', () => {
  const home = realpathSync(testTempDir('disk-'));
  const keep = join(home, 'scratch', 'busy');
  writeFileSync(join(home, 'anchor'), 'x'.repeat(8192));
  const old = join(home, 'cache', 'old');
  for (const dir of [keep, old]) mkdirSync(dir, { recursive: true });
  expect(diskUsage(home, 0, [join(keep, 'repo')]).budgetGb).toBe(0);
  expect(existsSync(keep)).toBe(true);
  expect(existsSync(old)).toBe(false);
  const run = handler(home);
  expect(() =>
    run({
      version: 1,
      op: 'sync',
      files: [{ path: join(home, '..', 'escape'), text: '' }],
    }),
  ).toThrow();
  expect(() => run({ version: 2, op: 'hello' })).toThrow();
});

it('checks disk settings, linked parents and state writes', () => {
  const home = realpathSync(testTempDir('guard-'));
  expect(() => handler(home, NaN)).toThrow();
  expect(() => handler(home, 95, NaN)).toThrow();
  const run = handler(home);
  expect(run({ version: 1, op: 'hello' })).toMatchObject({ home, version: 1 });
  expect(() =>
    run({ version: 1, op: 'git', cwd: '/', args: ['status'] }),
  ).toThrow();
  const sync = (path: string) =>
    run({ version: 1, op: 'sync', files: [{ path, text: 'data' }] });
  expect(() => sync(join(home, 'sessions', 'abc', 'last'))).toThrow();
  mkdirSync(join(home, 'shared'));
  symlinkSync(join(home, 'missing'), join(home, 'shared', 'link'));
  expect(() => sync(join(home, 'shared', 'link', 'file'))).toThrow();
  expect(sync(join(home, 'shared', 'nested', 'file'))).toBe(true);
});

function killFixture(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

it('locks the private home and refuses a linked home', async () => {
  const home = realpathSync(testTempDir('private-'));
  chmodSync(home, 0o755);
  expect(privateHome(home)).toBe(home);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  symlinkSync(home, join(home, 'alias'));
  expect(() => privateHome(join(home, 'alias'))).toThrow();
  const server = serve(home);
  try {
    await once(server, 'listening');
    expect(() => serve(home)).toThrow();
  } finally {
    server.close();
  }
});

it('guards launch inputs and consumes an interrupted key after exit', () => {
  const home = realpathSync(testTempDir('guards-'));
  const run = handler(home, 100);
  const session = 'abc';
  const dir = join(home, 'sessions', session);
  const folder = join(dir, 'turns', '2');
  const stdin = join(folder, 'input');
  const launch = {
    session,
    n: 2,
    folder,
    stdin,
    files: [{ path: stdin, text: '' }],
    command: process.execPath,
    args: ['-e', 'process.exit()', stdin],
    cwd: home,
    variables: {},
    turnVariables: {},
    provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
  };
  const request = { version: 1, op: 'start', launch } as const;
  for (const change of [
    { cwd: '/' },
    { folder: home },
    { stdin: join(home, 'other') },
    { session: '../bad' },
    { n: -1 },
    ...['pid', 'launch', 'output.jsonl', 'stderr.log', '../outside'].map(
      (name) => ({ files: [{ path: join(folder, name), text: '' }] }),
    ),
  ]) {
    expect(() =>
      run({ ...request, launch: { ...launch, ...change } }),
    ).toThrow();
  }
  expect(handler(home, Number.MIN_VALUE)(request)).toMatchObject({
    retryLater: true,
  });
  expect(() =>
    run({ ...request, launch: { ...launch, provider: 'missing' } }),
  ).toThrow();
  expect(existsSync(join(dir, 'last'))).toBe(false);
  expect(existsSync(join(folder, 'pid'))).toBe(false);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'pid'), '0');
  writeFileSync(join(dir, 'pending'), '2');
  expect(run(request)).toMatchObject({ running: false });
  expect(() => run({ ...request, launch: { ...launch, n: 1 } })).toThrow(
    'stale',
  );
  symlinkSync(join(home, 'gone'), join(folder, 'output.jsonl'));
  expect(() =>
    run({
      version: 1,
      op: 'poll',
      turn: { session, n: 2 },
      output: 0,
      stderr: 0,
    }),
  ).toThrow();
  writeFileSync(join(dir, 'last'), 'broken');
  expect(run({ version: 1, op: 'work', session })).toHaveProperty('work');
});

it('a batch isolates missing keys and accepts only poll fields from a cursor', () => {
  const home = realpathSync(testTempDir('batch-'));
  const handle = handler(home, 100);
  const turn = { session: 'session', n: 1 };
  const cursor = { turn, output: 0, stderr: 0 };
  const dir = join(home, 'sessions', 'session', 'turns', '1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pid'), '-1');
  const disguised = { ...cursor, op: 'hello', version: 2 };
  expect(
    handle({
      version: 1,
      op: 'batch',
      turns: [null as never, { ...cursor, turn: { ...turn, n: 2 } }, disguised],
    }),
  ).toEqual([
    { data: { unavailable: true } },
    { turn: { ...turn, n: 2 }, output: 0, stderr: 0, data: { missing: true } },
    { ...cursor, data: { pid: 0, running: false, output: '', stderr: '' } },
  ]);
  expect(() =>
    handle({ version: 1, op: 'batch', turns: null as never }),
  ).toThrow('invalid batch');
});

it('a stop delivered before a delayed launch fences the key', () => {
  const home = realpathSync(testTempDir('stop-'));
  const handle = handler(home, 100, 1e-9);
  const scratch = join(home, 'scratch', 'idle');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, 'message'), 'keep');
  const cache = join(home, 'cache', 'old');
  mkdirSync(cache, { recursive: true });
  const turn = { session: 'session', n: 1 };
  expect(handle({ version: 1, op: 'signal', turn, signal: 'SIGKILL' })).toEqual(
    { pid: 0, running: false },
  );
  expect(() =>
    handle({ version: 1, op: 'start', launch: { ...turn } as never }),
  ).toThrow('cancelled turn');
  handle({ version: 1, op: 'work', session: turn.session });
  expect(existsSync(cache)).toBe(false);
  expect(existsSync(join(scratch, 'message'))).toBe(true);
});

it.each(['git', 'work'])(
  'serves poll and signal during %s',
  async (op) => {
    const home = realpathSync(testTempDir('io-'));
    const turn = { session: 'busy', n: 1 };
    const dir = join(home, 'sessions', turn.session, 'turns', '1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pid'), '-1');
    writeFileSync(join(dir, 'output.jsonl'), 'abc');
    const repo = join(home, 'repo');
    mkdirSync(repo);
    if (op === 'work') {
      for (let i = 0; i < 1500; i++)
        writeFileSync(join(repo, String(i)), 'data');
    }
    const server = serve(home);
    async function request(fields: object) {
      const socket = createConnection(join(home, 'runner.sock'));
      await once(socket, 'connect');
      socket.end(JSON.stringify({ version: 1, ...fields }) + '\n');
      let reply = '';
      for await (const data of socket) reply += data;
      const response = JSON.parse(reply);
      if (response.error) throw Error(response.error);
      return response.result;
    }
    await once(server, 'listening');
    try {
      // The real git alias waits for the signal's cancellation fence.
      const slow =
        op === 'git'
          ? request({
              op,
              cwd: repo,
              args: [
                '-c',
                'alias.slow=!touch started && for i in $(seq 1 100); do test -f ../sessions/new/turns/2/cancelled && exit 0; sleep 0.05; done; exit 1',
                'slow',
              ],
            })
          : request({ op, session: turn.session });
      let done = false;
      const result = slow.finally(() => {
        done = true;
      });
      if (op === 'git') {
        while (!existsSync(join(repo, 'started')) && !done)
          await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const poll = await request({ op: 'poll', turn, output: 0, stderr: 0 });
      const signal = await request({
        op: 'signal',
        turn: { session: 'new', n: 2 },
        signal: 'SIGKILL',
      });
      const pending = !done;
      expect(await result).toMatchObject(
        op === 'git' ? { code: 0 } : { bytes: expect.any(Number) },
      );
      expect(pending).toBe(true);
      expect(poll).toMatchObject({ output: 'YWJj' });
      expect(signal).toEqual({ running: false, pid: 0 });
    } finally {
      server.close();
      await once(server, 'close');
    }
  },
  20000,
);

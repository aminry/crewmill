import { chmodSync, rmSync, appendFileSync } from 'node:fs';
import { serve, privateHome } from '../runner-daemon.ts';
import { symlinkSync, statSync, writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { mkdirSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { testTempDir } from '../../testing/temp-dir.ts';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { handler, diskUsage, relayClients } from '../runner-daemon.ts';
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
});

it("puts the relay clients first on a turn's PATH, with the relay socket, and resets a socket a forward left", async () => {
  const home = realpathSync(testTempDir('relay-'));
  const clients = relayClients(home, 'i1');
  expect(clients.map((path) => path.slice(home.length + 1)).sort()).toEqual([
    'bin/crewmill',
    'bin/crewmill-i1',
    'bin/crewmill-task',
    'bin/crewmill-task-i1',
    'bin/gh',
  ]);
  expect(statSync(join(home, 'bin')).mode & 0o777).toBe(0o700);
  for (const path of clients) expect(statSync(path).mode & 0o777).toBe(0o700);
  // A client in a shell that is not a remote turn's sends nothing.
  const ran = spawnSync(join(home, 'bin', 'gh'), ['pr', 'view', '1'], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  });
  expect(ran.status).toBe(75);
  expect(ran.stderr).toMatch(/relay unavailable: .*nothing was sent/);

  const run = handler(home, 100);
  // A socket an earlier connection's forward left behind.
  const stale = createServer().listen(join(home, 'relay.sock'));
  await once(stale, 'listening');
  stale.close();
  expect(run({ version: 1, op: 'relay-reset' })).toEqual({
    path: join(home, 'relay.sock'),
  });
  expect(existsSync(join(home, 'relay.sock'))).toBe(false);

  const folder = join(home, 'sessions', 'abc', 'turns', '1');
  const stdin = join(folder, 'input');
  const seen = join(folder, 'seen');
  run({
    version: 1,
    op: 'start',
    launch: {
      session: 'abc',
      n: 1,
      folder,
      stdin,
      files: [{ path: stdin, text: '' }],
      command: process.execPath,
      args: [
        '-e',
        "require('fs').writeFileSync(process.argv[1], JSON.stringify([process.env.PATH, process.env.CREWMILL_RELAY_SOCKET, process.env.CREWMILL_RELAY_TOKEN]))",
        seen,
        stdin,
      ],
      cwd: home,
      variables: { CREWMILL_RELAY_TOKEN: 'turn-token' },
      turnVariables: {},
      provider: Object.keys(STANDALONE_ADAPTERS)[0]!,
    },
  });
  while (!existsSync(seen)) await new Promise((done) => setTimeout(done, 20));
  const [path, socket, token] = JSON.parse(readFileSync(seen, 'utf8'));
  expect(path.split(':')[0]).toBe(join(home, 'bin'));
  expect(socket).toBe(join(home, 'relay.sock'));
  expect(token).toBe('turn-token');
});

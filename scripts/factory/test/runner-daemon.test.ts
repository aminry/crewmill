import { writeFileSync } from 'node:fs';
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
          RUNNER_STOP_PCT: '101',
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
      return JSON.parse(reply).result;
    }
    throw Error('daemon unavailable');
  }
  const first = await start();
  try {
    expect(first.pid).toBeGreaterThan(0);
    await new Promise((done) => setTimeout(done, 200));
    daemon.kill('SIGKILL');
    await once(daemon, 'exit');
    daemon = boot();
    expect(await start()).toEqual({ pid: first.pid, running: true });
    const again = handler(home, 101);
    expect(again(request)).toEqual({ pid: first.pid, running: true });
    expect(() => again({ ...request, launch: { ...launch, n: 1 } })).toThrow(
      'stale',
    );
  } finally {
    daemon.kill();
    if (first.pid) process.kill(-first.pid, 'SIGKILL');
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

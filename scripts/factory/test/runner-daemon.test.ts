import { it, expect } from 'vitest';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { handler } from '../runner-daemon.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';

it('adopts a live turn and refuses stale starts', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'run-')));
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
    spawn(process.execPath, ['bin/crewmill-runner.ts', 'serve', 'test'], {
      env: {
        ...process.env,
        CREWMILL_RUNNER_HOME: home,
        RUNNER_STOP_PCT: '101',
      },
      stdio: 'inherit',
    });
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
    rmSync(home, { recursive: true, force: true });
  }
});

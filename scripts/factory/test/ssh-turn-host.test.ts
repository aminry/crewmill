import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { Request } from '../runner-daemon.ts';
import {
  contentHash,
  hostSharedPath,
  SHARED_FILE_LIMIT,
} from '../runtime/standalone/shared-files.ts';
import {
  checkRunnerExit,
  masterUp,
  sshCall,
  sshHost,
  sshTarget,
} from '../runtime/standalone/ssh.ts';
import {
  chunkBytes,
  formatBytes,
  REMOTE_TURN_LIMITS,
} from '../runtime/standalone/remote-limits.ts';
import { once } from 'node:events';
import { standIn } from '../../testing/stand-in.ts';
import { spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

test.each([
  'key',
  'number',
  'offset',
  'stderr offset',
  'length',
  'stderr length',
  'encoding',
  'size',
  'stderr size',
  'size type',
  'count',
  'null',
  'nested',
])('rejects a forged %s before appending any bytes', (bad) => {
  const home = testTempDir('ssh-turn-');
  const store = createSessionStore({ home });
  const turns = [randomUUID(), randomUUID()].map((session) => ({
    session,
    n: 1,
    pid: 2,
  }));
  for (const t of turns)
    mkdirSync(store.turnPath(t.session, 1), { recursive: true });
  // Two turns share a poll: each stream is asked for a quarter of it.
  const limit = chunkBytes(REMOTE_TURN_LIMITS, 2);
  const host = sshHost('runner', store, (r) => {
    if (r.op !== 'batch') throw Error('unexpected operation');
    if (bad === 'count') return [];
    return r.turns.map((cursor, i) => {
      expect(cursor.limit).toBe(limit);
      const forged = i === 1;
      const output = forged && bad === 'length' ? limit + 1 : 10;
      return forged && bad === 'null'
        ? null
        : {
            ...cursor,
            ...(forged && bad === 'nested' ? { turn: null } : {}),
            ...(forged && bad === 'number'
              ? { turn: { ...cursor.turn, n: 2 } }
              : {}),
            ...(forged && bad === 'stderr offset' ? { stderr: 2 } : {}),
            ...(forged && bad === 'key'
              ? { turn: { session: 'other', n: 1 } }
              : {}),
            ...(forged && bad === 'offset' ? { output: 3 } : {}),
            data: {
              running: true,
              output: Buffer.alloc(output).toString('base64'),
              stderr:
                forged && bad === 'stderr length'
                  ? Buffer.alloc(limit + 1).toString('base64')
                  : forged && bad === 'encoding'
                    ? 'AA'
                    : '',
              // A size below what the chunk brings, or not a byte count.
              outputSize:
                forged && bad === 'size'
                  ? output - 1
                  : forged && bad === 'size type'
                    ? String(output)
                    : output,
              stderrSize: forged && bad === 'stderr size' ? -1 : 0,
            },
          };
    });
  });
  expect(
    existsSync(join(store.turnPath(turns[0]!.session, 1), 'stderr.log')),
  ).toBe(false);
  expect(() => host.poll(turns)).toThrow(/invalid/);
  expect(
    existsSync(join(store.turnPath(turns[0]!.session, 1), 'output.jsonl')),
  ).toBe(false);
  expect(
    existsSync(join(store.turnPath(turns[0]!.session, 1), 'stderr.log')),
  ).toBe(false);
});

test('a poll shares its bytes between turns within the chunk bounds', () => {
  const limits = REMOTE_TURN_LIMITS;
  expect(chunkBytes(limits, 1)).toBe(1024 * 1024);
  expect(chunkBytes(limits, 2)).toBe(512 * 1024);
  expect(chunkBytes(limits, 16)).toBe(64 * 1024);
  expect(chunkBytes(limits, 100)).toBe(64 * 1024);
  // The numbers the plan and the reference document.
  expect(limits).toEqual({
    outputBytes: 512 * 1024 * 1024,
    stderrBytes: 16 * 1024 * 1024,
    pollBytes: 2 * 1024 * 1024,
    chunkMinBytes: 64 * 1024,
    chunkMaxBytes: 1024 * 1024,
    drainGraceMs: 15 * 60_000,
    killGraceMs: 60_000,
  });
  expect(formatBytes(limits.outputBytes)).toBe('512 MiB');
  expect(formatBytes(limits.chunkMinBytes)).toBe('64 KiB');
  expect(formatBytes(10)).toBe('10 bytes');
});

test('an ended CLI drains by the sizes its runner reports, and a stream past its cap keeps nothing more', () => {
  const home = testTempDir('ssh-drain-');
  const store = createSessionStore({ home });
  const limits = { ...REMOTE_TURN_LIMITS, outputBytes: 30, stderrBytes: 8 };
  const turn = { session: randomUUID(), n: 1, pid: 2 };
  const dir = store.turnPath(turn.session, 1);
  mkdirSync(dir, { recursive: true });
  let answer: Record<string, unknown> = {};
  const host = sshHost(
    'runner',
    store,
    (r) => {
      if (r.op !== 'batch') throw Error('unexpected operation');
      return r.turns.map((cursor) => ({ ...cursor, data: answer }));
    },
    limits,
  );
  const reply = (
    running: boolean,
    output: string,
    outputSize: number,
    stderr = '',
    stderrSize = stderr.length,
  ) => {
    answer = {
      running,
      output: Buffer.from(output).toString('base64'),
      stderr: Buffer.from(stderr).toString('base64'),
      outputSize,
      stderrSize,
    };
    return host.poll([turn])[0];
  };
  const kept = (file: string) =>
    existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : '';
  // Ended, with more of its output on the runner than this chunk.
  expect(reply(false, 'first ', 16)).toEqual({ draining: 10 });
  // A chunk that ends exactly at the stream's end is the end, however full.
  expect(reply(false, 'second', 12)).toBe(false);
  expect(kept('output.jsonl')).toBe('first second');
  // Running, then a size past the cap: the answer's bytes are not kept.
  expect(reply(true, 'third', 17)).toBe(true);
  expect(reply(true, 'fourth', 31)).toBe('output-cap');
  expect(kept('output.jsonl')).toBe('first secondthird');
  expect(reply(true, '', 17, 'error', 9)).toBe('stderr-cap');
  expect(kept('stderr.log')).toBe('');
  expect(reply(true, '', 17, 'error')).toBe(true);
  expect(kept('stderr.log')).toBe('error');
  expect(reply(false, '', 18, '!', 8)).toEqual({ draining: 2 });
});

test("strict SSH uses only installation pins, only over the relay's master, and rotates the master after trust", async () => {
  const home = testTempDir('s-');
  const dir = join(home, 'hosts');
  mkdirSync(dir);
  const pin = join(dir, 'known_hosts');
  const bin = join(home, 'ssh');
  standIn(
    bin,
    `#!/bin/sh
printf '%s\\0' "$@" >args
echo '{"result":[]}'
`,
  );
  const masters: ReturnType<typeof createServer>[] = [];
  const up = async (h: string, c: typeof config) => {
    const { dir: at, control } = sshTarget(h, c);
    if (masterUp(at, control)) return;
    // Bind a short name to fit macOS's socket path limit, then move it
    // to the relative control path the relay would use from this folder.
    const socket = join(at, 's');
    const master = createServer();
    masters.push(master);
    master.listen(socket);
    await once(master, 'listening');
    renameSync(socket, join(at, control));
    expect(masterUp(at, control)).toBe(true);
  };
  const before = process.env.PATH;
  const config = {
    name: 'build',
    ssh: 'build',
    maxTurns: 1,
    roles: ['review' as const],
    providers: ['claude'],
  };
  try {
    process.env.PATH = home + ':' + before;
    const call = sshCall(home, config);
    const args = (run = call) => {
      const file = join(dir, 'args');
      rmSync(file, { force: true });
      run({ version: 1, op: 'hello' });
      return readFileSync(file, 'utf8').split('\0').slice(0, -1);
    };
    expect(args).toThrow();
    writeFileSync(pin, 'original');
    // With no master the relay holds, no call reaches ssh at all.
    expect(args).toThrow(/the relay holds no connection/);
    await up(home, config);
    const first = args();
    expect(first).toEqual(
      expect.arrayContaining([
        'StrictHostKeyChecking=yes',
        'GlobalKnownHostsFile=none',
        'UserKnownHostsFile="' + pin + '"',
        'ControlMaster=no',
        'BatchMode=yes',
        'ForwardAgent=no',
        'ForwardX11=no',
        'ClearAllForwardings=yes',
        'PermitLocalCommand=no',
        'RequestTTY=no',
        'VerifyHostKeyDNS=no',
        'UpdateHostKeys=no',
        'ServerAliveInterval=2',
        'ServerAliveCountMax=2',
        'ProxyCommand=false',
      ]),
    );
    // A call never opens or keeps a master of its own.
    expect(first.some((a) => a.startsWith('ControlPersist='))).toBe(false);
    expect(first).not.toContain('ControlMaster=auto');
    const control = (run = call) =>
      args(run).find((a) => a.startsWith('ControlPath='));
    const initial = control();
    expect(control()).toBe(initial);
    writeFileSync(pin, 'replacement');
    // A new pin names a new master, which the relay has not opened yet.
    expect(args).toThrow(/the relay holds no connection/);
    await up(home, config);
    expect(control()).not.toBe(initial);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const pathFor = async (name: string, ssh: string) => {
      await up(home, { ...config, name, ssh });
      return control(sshCall(home, { ...config, name, ssh }));
    };
    expect(await pathFor('a', 'bc')).not.toBe(await pathFor('ab', 'c'));
    standIn(bin, '#!/bin/sh\nexit 255\n');
    expect(args).toThrow(/connection failed.*255/);
    standIn(bin, '#!/bin/sh\nexit 1\n');
    expect(args).toThrow(/daemon is unavailable/);
    expect(() => checkRunnerExit(null)).toThrow('timed out');
    expect(() => checkRunnerExit(255)).toThrow(/255/);
    const other = join(home, 'other');
    writeFileSync(other, 'pin');
    const link = join(home, 'link');
    mkdirSync(join(link, 'hosts'), { recursive: true });
    symlinkSync(other, join(link, 'hosts', 'known_hosts'));
    expect(() => sshCall(link, config)({ version: 1, op: 'hello' })).toThrow(
      /ELOOP|symbolic link/i,
    );
  } finally {
    process.env.PATH = before;
    for (const master of masters) master.close();
  }
});

test('with a dead control socket, the real ssh opens no connection of its own', async () => {
  // A master killed with SIGKILL leaves its socket: ssh's mux connect is
  // refused, and with ControlMaster=no it would connect directly, without
  // the relay's forward. The host here is a listener that counts connections.
  const home = testTempDir('ssh-dead-');
  const dir = join(home, 'hosts');
  mkdirSync(dir);
  writeFileSync(join(dir, 'known_hosts'), '');
  let connections = 0;
  const host = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((done) => host.listen(0, '127.0.0.1', done));
  const port = (host.address() as AddressInfo).port;
  const config = {
    name: 'build',
    ssh: `ssh://127.0.0.1:${port}`,
    maxTurns: 1,
    roles: ['review' as const],
    providers: ['claude'],
  };
  const { control } = sshTarget(home, config);
  const dead = spawnSync(
    process.execPath,
    [
      '-e',
      "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
      control,
    ],
    { cwd: dir },
  );
  expect(dead.signal).toBe('SIGKILL');
  try {
    expect(masterUp(dir, control)).toBe(true);
    expect(() => sshCall(home, config)({ version: 1, op: 'hello' })).toThrow(
      /runner connection failed/,
    );
    // sshCall blocks the event loop: let a connection the kernel took be seen.
    await new Promise((done) => setTimeout(done, 200));
    expect(connections).toBe(0);
  } finally {
    await new Promise((done) => host.close(done));
  }
});

test.each([
  null,
  { version: 1, home: 'relative' },
  { version: 2, home: '/runner' },
  { version: 1, home: '/../etc' },
])('rejects invalid runner hello %j', (reply) => {
  const host = sshHost(
    'runner',
    createSessionStore({ home: testTempDir('ssh-hello-') }),
    () => reply,
  );
  expect(() => host.scratch).toThrow('invalid runner home');
});
test.each([-1, 1.5])('rejects invalid pid %d', (pid) => {
  const host = sshHost(
    'runner',
    createSessionStore({ home: testTempDir('ssh-pid-') }),
    () => ({ pid }),
  );
  expect(() => host.start({} as Parameters<typeof host.start>[0])).toThrow(
    'invalid start',
  );
});

// Shared files (docs/plans/remote-runtime.md, "Shared files"): the host's
// answers are untrusted, so a copy comes back only for a `both` file the
// poll asked about, as a regular file under the limit, written whole by the
// installation to its own path for it.
describe('shared files on a remote host', () => {
  const runnerHome = '/runner/home';
  const b64 = (text: string) => Buffer.from(text).toString('base64');

  function mirror() {
    const home = testTempDir('ssh-shared-');
    const store = createSessionStore({ home });
    const program = join(home, 'program');
    mkdirSync(join(program, 'handover'), { recursive: true });
    const handover = join(program, 'handover', 'backend-a.md');
    const saved = join(home, 'task-handovers', 'issue-7-x.md');
    mkdirSync(dirname(saved), { recursive: true });
    writeFileSync(handover, 'before\n');
    writeFileSync(saved, 'saved copy\n');
    const session = randomUUID();
    mkdirSync(store.turnPath(session, 1), { recursive: true });
    const files = [
      { path: handover, direction: 'both' as const },
      { path: saved, direction: 'in' as const },
    ];
    const turn = { session, n: 1, pid: 2, files };
    const remoteHandover = hostSharedPath(runnerHome, handover);
    let shared: unknown;
    const requests: Request[] = [];
    const host = sshHost('build-1', store, (request) => {
      requests.push(request);
      if (request.op === 'hello') return { version: 1, home: runnerHome };
      if (request.op === 'start') return { pid: 9 };
      if (request.op !== 'batch') throw Error('unexpected operation');
      return request.turns.map((cursor) => ({
        ...cursor,
        data: {
          running: true,
          output: b64('{}\n'),
          stderr: '',
          outputSize: cursor.output + 3,
          stderrSize: cursor.stderr,
          shared,
        },
      }));
    });
    const answer = (value: unknown) => {
      shared = value;
    };
    const output = join(store.turnPath(session, 1), 'output.jsonl');
    const log = () => {
      try {
        return readFileSync(store.logPath(session), 'utf8');
      } catch {
        return '';
      }
    };
    return {
      home,
      store,
      host,
      turn,
      files,
      handover,
      saved,
      remoteHandover,
      requests,
      answer,
      output,
      log,
    };
  }

  test.each([
    [
      'an undeclared path',
      () => [
        {
          path: hostSharedPath(runnerHome, '/etc/hosts'),
          kind: 'file',
          data: b64('x'),
        },
      ],
    ],
    [
      'an in file',
      (t: ReturnType<typeof mirror>) => [
        {
          path: hostSharedPath(runnerHome, t.saved),
          kind: 'file',
          data: b64('x'),
        },
      ],
    ],
    [
      'the installation path itself',
      (t: ReturnType<typeof mirror>) => [
        { path: t.handover, kind: 'file', data: b64('x') },
      ],
    ],
    [
      'a path given twice',
      (t: ReturnType<typeof mirror>) => [
        { path: t.remoteHandover, kind: 'file', data: b64('x') },
        { path: t.remoteHandover, kind: 'file', data: b64('y') },
      ],
    ],
    [
      'an unknown kind',
      (t: ReturnType<typeof mirror>) => [
        { path: t.remoteHandover, kind: 'socket' },
      ],
    ],
    [
      'bytes that are not base64',
      (t: ReturnType<typeof mirror>) => [
        { path: t.remoteHandover, kind: 'file', data: 'AA' },
      ],
    ],
    [
      'a copy over the size limit',
      (t: ReturnType<typeof mirror>) => [
        {
          path: t.remoteHandover,
          kind: 'file',
          data: Buffer.alloc(SHARED_FILE_LIMIT + 1).toString('base64'),
        },
      ],
    ],
    [
      'a large kind under the limit',
      (t: ReturnType<typeof mirror>) => [
        { path: t.remoteHandover, kind: 'large', size: 10 },
      ],
    ],
    ['not a list', () => ({ path: 'x' })],
  ])(
    'a poll answer naming %s is refused whole, before any byte is written',
    (_, forged) => {
      const t = mirror();
      t.answer(forged(t));
      expect(() => t.host.poll([t.turn])).toThrow(/invalid shared/);
      expect(existsSync(t.output)).toBe(false);
      expect(readFileSync(t.handover, 'utf8')).toBe('before\n');
      expect(readdirSync(dirname(t.handover))).toEqual(['backend-a.md']);
    },
  );

  test('a start carries the installation copies; a poll asks with what was agreed and takes the session copy whole', () => {
    const t = mirror();
    const gone = join(t.home, 'program', 'never-written.md');
    expect(
      t.host.start(
        {
          session: t.turn.session,
          n: 1,
        } as Parameters<typeof t.host.start>[0],
        [...t.files, { path: gone, direction: 'in' }],
      ),
    ).toEqual({ pid: 9 });
    const start = t.requests.find((one) => one.op === 'start');
    expect(start && 'launch' in start && start.launch.shared).toEqual([
      { path: t.remoteHandover, data: b64('before\n') },
      { path: hostSharedPath(runnerHome, t.saved), data: b64('saved copy\n') },
      { path: hostSharedPath(runnerHome, gone), data: null },
    ]);

    t.answer([]);
    expect(t.host.poll([t.turn])).toEqual([true]);
    const cursor = () => {
      const batch = t.requests.filter((one) => one.op === 'batch').at(-1)!;
      return 'turns' in batch ? batch.turns[0]!.shared : undefined;
    };
    // Only the both file is asked about, with the hash of what went out.
    expect(cursor()).toEqual([
      { path: t.remoteHandover, hash: contentHash(Buffer.from('before\n')) },
    ]);

    t.answer([{ path: t.remoteHandover, kind: 'file', data: b64('after\n') }]);
    expect(t.host.poll([t.turn])).toEqual([true]);
    expect(readFileSync(t.handover, 'utf8')).toBe('after\n');
    expect(statSync(t.handover).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(t.handover))).toEqual(['backend-a.md']);
    expect(readFileSync(t.output, 'utf8')).toBe('{}\n{}\n');
    t.answer([]);
    t.host.poll([t.turn]);
    expect(cursor()).toEqual([
      { path: t.remoteHandover, hash: contentHash(Buffer.from('after\n')) },
    ]);
    expect(t.log()).not.toContain('shared file');
  });

  test('a link, a non-regular file or one over the limit is refused with one log line a turn, and the rest of the answer is taken', () => {
    const t = mirror();
    for (const kind of [
      { kind: 'link' },
      { kind: 'other' },
      { kind: 'large', size: SHARED_FILE_LIMIT + 1 },
    ]) {
      t.answer([{ path: t.remoteHandover, ...kind }]);
      expect(t.host.poll([t.turn])).toEqual([true]);
      expect(t.host.poll([t.turn])).toEqual([true]);
    }
    expect(readFileSync(t.handover, 'utf8')).toBe('before\n');
    expect(readFileSync(t.output, 'utf8')).toBe('{}\n'.repeat(6));
    const lines = t
      .log()
      .split('\n')
      .filter((line) => line.includes('not taken'));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(
      `turn 1: shared file ${t.handover} not taken: the session's copy on host build-1: it is a link`,
    );
    expect(lines[1]).toContain('it is not a regular file');
    expect(lines[2]).toContain(`over the ${SHARED_FILE_LIMIT}-byte limit`);
  });

  test("the installation never writes through a link at its own path, and says when the session's copy replaced a change made during the turn", () => {
    const t = mirror();
    const target = join(t.home, 'elsewhere.md');
    writeFileSync(target, 'not the handover\n');
    rmSync(t.handover);
    symlinkSync(target, t.handover);
    t.answer([{ path: t.remoteHandover, kind: 'file', data: b64('after\n') }]);
    t.host.poll([t.turn]);
    expect(readFileSync(target, 'utf8')).toBe('not the handover\n');
    expect(lstatSync(t.handover).isSymbolicLink()).toBe(true);
    expect(t.log()).toContain(
      `shared file ${t.handover} not taken: the installation's copy: it is a link`,
    );
    // The host need not send the refused copy again this turn.
    t.host.poll([t.turn]);
    const asked = t.requests.filter((one) => one.op === 'batch').at(-1)!;
    expect('turns' in asked && asked.turns[0]!.shared).toEqual([
      { path: t.remoteHandover, hash: contentHash(Buffer.from('after\n')) },
    ]);
    // A start sends no copy of a link, and removes the host's stale one.
    t.host.start(
      { session: t.turn.session, n: 1 } as Parameters<typeof t.host.start>[0],
      t.files,
    );
    const sent = t.requests.filter((one) => one.op === 'start').at(-1)!;
    expect('launch' in sent && sent.launch.shared?.[0]).toEqual({
      path: t.remoteHandover,
      data: null,
    });
    expect(t.log()).toContain(
      `turn 1: shared file ${t.handover} not sent: it is a link`,
    );

    rmSync(t.handover);
    writeFileSync(t.handover, 'before\n');
    t.host.start(
      { session: t.turn.session, n: 1 } as Parameters<typeof t.host.start>[0],
      t.files,
    );
    // A factory write while the turn runs, then the session's own change.
    writeFileSync(t.handover, 'written by the factory\n');
    t.host.poll([t.turn]);
    expect(readFileSync(t.handover, 'utf8')).toBe('after\n');
    expect(t.log()).toContain(
      `shared file ${t.handover} changed on the installation while the turn ran; the session's copy replaced it`,
    );
  });

  test('a factory write during a turn the session leaves alone is kept, and goes out with the next start', () => {
    const t = mirror();
    const start = (n: number) =>
      t.host.start(
        { session: t.turn.session, n } as Parameters<typeof t.host.start>[0],
        t.files,
      );
    start(1);
    writeFileSync(t.handover, 'written by the factory\n');
    // The host's copy is still the one it was sent, so it answers none.
    t.answer([]);
    t.host.poll([t.turn]);
    expect(readFileSync(t.handover, 'utf8')).toBe('written by the factory\n');
    mkdirSync(t.store.turnPath(t.turn.session, 2), { recursive: true });
    start(2);
    const starts = t.requests.filter((one) => one.op === 'start');
    const last = starts.at(-1)!;
    expect('launch' in last && last.launch.shared?.[0]).toEqual({
      path: t.remoteHandover,
      data: b64('written by the factory\n'),
    });
    expect(t.log()).not.toContain('shared file');
  });
});

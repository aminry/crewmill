import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { sshHost, sshCall } from '../runtime/standalone/ssh.ts';
import {
  chunkBytes,
  formatBytes,
  REMOTE_TURN_LIMITS,
} from '../runtime/standalone/remote-limits.ts';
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
  expect(reply(false, 'first ', 16)).toBe('draining');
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
});

test('strict SSH uses only installation pins and rotates the master after trust', () => {
  const home = testTempDir('ssh-pins-');
  const dir = join(home, 'hosts');
  mkdirSync(dir);
  const pin = join(dir, 'known_hosts');
  const bin = join(home, 'ssh');
  writeFileSync(
    bin,
    `#!/bin/sh
node -e 'process.stdout.write(JSON.stringify({result:process.argv.slice(1)}))' -- "$@"
`,
    { mode: 0o700 },
  );
  const before = process.env.PATH;
  try {
    process.env.PATH = home + ':' + before;
    const config = {
      name: 'build',
      ssh: 'build',
      maxTurns: 1,
      roles: ['review' as const],
      providers: ['claude'],
    };
    const call = sshCall(home, config);
    const args = () => call({ version: 1, op: 'hello' }) as string[];
    expect(args).toThrow();
    writeFileSync(pin, 'original');
    const first = args();
    expect(first).toEqual(
      expect.arrayContaining([
        'StrictHostKeyChecking=yes',
        'GlobalKnownHostsFile=none',
        'UserKnownHostsFile="' + pin + '"',
        'ControlMaster=auto',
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
      ]),
    );
    const control = () => args().find((a) => a.startsWith('ControlPath='));
    const initial = control();
    expect(control()).toBe(initial);
    writeFileSync(pin, 'replacement');
    expect(control()).not.toBe(initial);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const pathFor = (name: string, ssh: string) =>
      (
        sshCall(home, { ...config, name, ssh })({
          version: 1,
          op: 'hello',
        }) as string[]
      ).find((a) => a.startsWith('ControlPath='));
    expect(pathFor('a', 'bc')).not.toBe(pathFor('ab', 'c'));
    writeFileSync(bin, '#!/bin/sh\nexit 255\n');
    expect(args).toThrow(/connection failed/);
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

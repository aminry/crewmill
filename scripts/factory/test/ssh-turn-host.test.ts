import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { sshHost, sshCall } from '../runtime/standalone/ssh.ts';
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
  const host = sshHost('runner', store, (r) => {
    if (r.op !== 'batch') throw Error('unexpected operation');
    if (bad === 'count') return [];
    return r.turns.map((cursor, i) =>
      i && bad === 'null'
        ? null
        : {
            ...cursor,
            ...(i && bad === 'nested' ? { turn: null } : {}),
            ...(i && bad === 'number'
              ? { turn: { ...cursor.turn, n: 2 } }
              : {}),
            ...(i && bad === 'stderr offset' ? { stderr: 2 } : {}),
            ...(i && bad === 'key' ? { turn: { session: 'other', n: 1 } } : {}),
            ...(i && bad === 'offset' ? { output: 3 } : {}),
            data: {
              running: true,
              output: Buffer.alloc(i && bad === 'length' ? 65537 : 10).toString(
                'base64',
              ),
              stderr:
                i && bad === 'stderr length'
                  ? Buffer.alloc(65537).toString('base64')
                  : i && bad === 'encoding'
                    ? 'AA'
                    : '',
            },
          },
    );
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

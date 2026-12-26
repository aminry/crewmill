import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { sshHost, sshCall } from '../runtime/standalone/ssh.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

test.each(['key', 'offset', 'length'])(
  'rejects a forged %s before appending any bytes',
  (bad) => {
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
      return r.turns.map((cursor, i) => ({
        ...cursor,
        ...(i && bad === 'key' ? { turn: { session: 'other', n: 1 } } : {}),
        ...(i && bad === 'offset' ? { output: 3 } : {}),
        data: {
          running: true,
          output: Buffer.alloc(i && bad === 'length' ? 65537 : 10).toString(
            'base64',
          ),
          stderr: '',
        },
      }));
    });
    expect(() => host.poll(turns)).toThrow(/invalid/);
    expect(
      existsSync(join(store.turnPath(turns[0]!.session, 1), 'output.jsonl')),
    ).toBe(false);
  },
);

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
    const call = sshCall(home, {
      name: 'build',
      ssh: 'build',
      maxTurns: 1,
      roles: ['review'],
      providers: ['claude'],
    });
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
      ]),
    );
    const control = () => args().find((a) => a.startsWith('ControlPath='));
    const initial = control();
    expect(control()).toBe(initial);
    writeFileSync(pin, 'replacement');
    expect(control()).not.toBe(initial);
  } finally {
    process.env.PATH = before;
  }
});

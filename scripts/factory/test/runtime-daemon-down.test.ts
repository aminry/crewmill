import { seedRepository } from './project-fixture.ts';
// A job's tick with the runtime's daemon down, as the scheduler runs it: the
// job's own command against a `paseo` that answers as Paseo 0.22.4 does with
// no daemon. It ends with one line and exit 0 and writes nothing, where any
// other failure of the runtime fails the tick as before.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const ENTRY = fileURLToPath(new URL('../factory.ts', import.meta.url));
const NO_DAEMON = JSON.stringify(
  {
    error: {
      code: 'DAEMON_NOT_RUNNING',
      message:
        'Cannot connect to daemon at home /var/lib/paseo: Daemon is not running for /var/lib/paseo. Start with: paseo daemon start --home "/var/lib/paseo"',
      details: 'Start with: paseo daemon start --home "/var/lib/paseo"',
    },
  },
  null,
  2,
);
const OTHER = JSON.stringify({
  error: { code: 'INTERNAL', message: 'the listing failed' },
});
const LINE =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z DOUBT: the paseo daemon is not running \(DAEMON_NOT_RUNNING\): nothing is done this tick$/;

/** A factory home with the state the job's pass reads, and a `paseo` that fails as `answer` says. */
function installation(answer: 'no-daemon' | 'other') {
  const home = testTempDir('shop-daemon-down-home-');
  const factory = join(home, 'factory');
  const paseoHome = join(home, '.paseo');
  mkdirSync(join(paseoHome, 'agents'), { recursive: true });
  const scratch = join(home, 'scratch');
  const bin = join(home, 'bin');
  for (const dir of [factory, scratch, bin, join(factory, 'handover')])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(scratch, MARKER), MARKER_TEXT);
  writeFileSync(
    join(factory, 'seat-state.json'),
    '{"version":1,"decisions":[]}\n',
  );
  writeFileSync(join(factory, 'review-sessions.on'), '');
  seedRepository(factory, 'acme/shop');
  writeFileSync(
    join(factory, 'roster.md'),
    [
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      '| Lead | 22222222-2222-4222-8222-222222222222 | Claude |',
    ].join('\n'),
  );
  writeFileSync(
    join(factory, 'review-sessions.json'),
    `${JSON.stringify([
      {
        repo: 'acme/shop',
        number: 42,
        reviewer: 'g5',
        proofPlan: false,
        head: '1'.repeat(40),
        id: '11111111-1111-4111-8111-111111111111',
        requestedAt: '2026-12-26T03:50:00.000Z',
        status: 'queued',
        attempts: 0,
      },
    ])}\n`,
  );
  const stderr = answer === 'no-daemon' ? NO_DAEMON : OTHER;
  writeFileSync(
    join(bin, 'paseo'),
    `#!/bin/sh\ncat >&2 <<'EOF'\n${stderr}\nEOF\nexit 1\n`,
  );
  // No job here may reach GitHub.
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\necho "no GitHub here" >&2\nexit 1\n',
  );
  for (const tool of ['paseo', 'gh']) chmodSync(join(bin, tool), 0o755);
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        ENTRY,
        ...args,
      ],
      {
        cwd: process.env.FACTORY_PRODUCT_DIR,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          PASEO_HOME: paseoHome,
          FACTORY_HOME: factory,
          FACTORY_SCRATCH: scratch,
          FACTORY_RECYCLE: 'on',
          FACTORY_SWEEP: 'dry',
          FACTORY_WORKSPACE_SWEEP: 'dry',
          FACTORY_SESSION_RETENTION: 'dry',
          // The workspace sweep's folders, which a test names itself.
          FACTORY_PASEO_WORKTREES: join(home, 'worktrees'),
          FACTORY_PRODUCT_CHECKOUT: join(home, 'checkout'),
          PATH: `${bin}:${process.env.PATH}`,
        },
        timeout: 60_000,
      },
    );
  return { factory, run };
}

/** Every file and folder under `root`, with each file's content. */
function snapshot(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const key = relative(root, path);
      if (statSync(path).isDirectory()) {
        found[`${key}/`] = '';
        walk(path);
      } else found[key] = readFileSync(path, 'utf8');
    }
  };
  walk(root);
  return found;
}

describe.each([
  ['reviews', ['reviews']],
  ['cost', ['cost']],
  ['the scratch sweep', ['sweep']],
  ['the workspace sweep', ['workspace-sweep']],
  ['recycle', ['recycle']],
  ['the session retention pass', ['session-retention']],
] as const)('%s with the runtime daemon down', (_job, args) => {
  test('ends the tick with one line and exit 0, and writes nothing', () => {
    const t = installation('no-daemon');
    const before = snapshot(t.factory);
    const result = t.run(...args);
    expect(result.stderr).toBe('');
    expect(result.stdout.trimEnd().split('\n')).toEqual([
      expect.stringMatching(LINE),
    ]);
    expect(result.status).toBe(0);
    expect(snapshot(t.factory)).toEqual(before);
  });
});

describe('another runtime failure fails the tick as before', () => {
  test('reviews', () => {
    const result = installation('other').run('reviews');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'RuntimeError: paseo ls --json failed: the listing failed',
    );
  });

  test('cost', () => {
    const result = installation('other').run('cost');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'RuntimeError: paseo ls --json failed: the listing failed',
    );
  });

  test('the scratch sweep', () => {
    const result = installation('other').run('sweep');
    expect(result.stdout).toMatch(
      /REFUSED: the session list could not be read; nothing was deleted\n$/,
    );
    expect(result.status).toBe(1);
  });

  test('the workspace sweep', () => {
    const result = installation('other').run('workspace-sweep');
    expect(result.stdout).toMatch(
      /REFUSED: the workspace list could not be read; nothing was removed\n$/,
    );
    expect(result.status).toBe(1);
  });

  test('the session retention pass', () => {
    const result = installation('other').run('session-retention');
    expect(result.stdout).toMatch(
      /session-retention dry: stopped, the runtime could not list its sessions and workspaces \(paseo ls --global failed: the listing failed\); nothing deleted\n$/,
    );
    expect(result.status).toBe(1);
  });

  test('recycle', () => {
    const result = installation('other').run('recycle');
    expect(result.stdout).toMatch(
      /DOUBT: the Paseo project list could not be read: nothing is done this tick\n$/,
    );
    expect(result.status).toBe(0);
  });
});

describe('the watch command keeps the outage only from its routed job', () => {
  const RECORD = 'watch-runtime-down.json';
  const KEY = 'runtime-down runtime:paseo down';

  test("the lead's manual read writes no outage record", () => {
    const t = installation('no-daemon');
    const result = t.run('watch', '--all', '--only', 'runtime-down');
    expect(result.stderr).not.toContain('RuntimeError');
    expect(existsSync(join(t.factory, RECORD))).toBe(false);
  });

  // The routed job's other probes fail on the stand-in `gh` and set its exit
  // status; what is asserted is the runtime probe's record and send marks.
  test('the routed job writes it', () => {
    const t = installation('no-daemon');
    t.run('watch', '--push', '--only', 'routed', '--notify');
    expect(
      JSON.parse(readFileSync(join(t.factory, RECORD), 'utf8')),
    ).toMatchObject({ runtime: 'paseo', since: expect.any(String) });
  });

  test("an unreadable host answers file keeps the host notice's send marks", () => {
    const key = 'host-unanswered host:build-1 down';
    const sent = (answers: string) => {
      const t = installation('no-daemon');
      mkdirSync(join(t.factory, 'hosts'), { recursive: true });
      writeFileSync(join(t.factory, 'hosts', 'answers.json'), answers);
      const file = join(t.factory, 'watch-notified.json');
      writeFileSync(
        file,
        JSON.stringify({ [key]: '2026-12-26T03:00:00.000Z' }),
      );
      t.run('watch', '--push', '--only', 'host-unanswered', '--notify');
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    };
    expect(sent('{')).toMatchObject({ [key]: '2026-12-26T03:00:00.000Z' });
    // Read, with no host down: the mark goes, as for any line no longer raised.
    expect(sent('{"version":1,"hosts":{}}')).not.toHaveProperty(key);
  });

  test('a listing that fails for another reason keeps the send mark', () => {
    const t = installation('other');
    const sent = join(t.factory, 'watch-notified.json');
    writeFileSync(sent, JSON.stringify({ [KEY]: '2026-12-26T03:00:00.000Z' }));
    t.run('watch', '--push', '--only', 'routed', '--notify');
    expect(JSON.parse(readFileSync(sent, 'utf8'))).toMatchObject({
      [KEY]: '2026-12-26T03:00:00.000Z',
    });
  });
});

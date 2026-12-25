// A script that runs its main() only when it is the one node started must still
// know that when its tree is reached through a symlink. macOS's /tmp is one, and
// there `release.sh deploy` did nothing and exited 0 (2026-12-02).
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const root = realpathSync(resolve(import.meta.dirname, '../../..'));
const nodeFlags = [
  '--disable-warning=ExperimentalWarning',
  '--experimental-strip-types',
];

let temp: string;
/** The repository, reached through a symlink. */
let linked: string;
/** Nothing from the caller's environment: no credentials, and a `gh` that never leaves the machine. */
let clean: Record<string, string>;

beforeAll(() => {
  temp = realpathSync(testTempDir('entry-point-'));
  linked = join(temp, 'tree');
  symlinkSync(root, linked);
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'gh'),
    '#!/bin/sh\n[ -z "$GH_STUB_FAILS" ] || { echo "stub gh" >&2; exit 1; }\necho "[]"\n',
  );
  clean = {
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: temp,
    TMPDIR: temp,
    FACTORY_HOME: join(temp, 'factory'),
    FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
  };
});

afterAll(() => rmSync(temp, { recursive: true, force: true }));

interface Case {
  script: string;
  args?: string[];
  env?: Record<string, string>;
  status: number;
  says: RegExp;
}

// One harmless call per guarded script whose output only its main() can produce.
const cases: Case[] = [
  {
    script: 'scripts/factory/factory.ts',
    args: ['no-such-verb'],
    status: 2,
    says: /usage: crewmill/,
  },
  { script: 'scripts/factory/task.ts', status: 2, says: /usage: see the top/ },
  {
    script: 'scripts/factory/dashboard/fixture.ts',
    status: 2,
    says: /Usage: fixture\.ts/,
  },
  {
    script: 'scripts/factory/run-group.ts',
    status: 2,
    says: /usage: run-group\.ts/,
  },
];

function run(
  command: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const result = spawnSync(command, args, {
    cwd: temp,
    encoding: 'utf8',
    env: { ...clean, ...env },
    timeout: 20_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('a script started through a symlinked tree runs', () => {
  test('release.sh, the production release command', () => {
    const result = run('bash', [join(linked, 'scripts/program/release.sh')], {
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
    });
    expect(result.output).toMatch(/usage: release\.sh plan/);
    expect(result.status).toBe(2);
  });

  test.each(cases)('$script', ({ script, args = [], env, status, says }) => {
    for (const tree of [root, linked]) {
      const result = run(
        process.execPath,
        [...nodeFlags, join(tree, script), ...args],
        env,
      );
      expect(result.output, tree).toMatch(says);
      expect(result.status, tree).toBe(status);
    }
  });
});

test('no script compares argv[1] with its own URL by hand', () => {
  const byHand =
    /argv\[1\]\s*[!=]==?|[!=]==?\s*(?:process\.)?argv\[1\]|file:\/\/\$\{(?:process\.)?argv\[1\]\}/;
  const sources = execFileSync('git', ['ls-files', '-z', '--', 'scripts'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(
      (file) =>
        /\.(?:[cm]?[jt]s)$/.test(file) && !/\.test\.|\/test\//.test(file),
    );
  expect(sources).toContain('scripts/factory/factory.ts');
  expect(
    sources.filter((file) =>
      byHand.test(readFileSync(join(root, file), 'utf8')),
    ),
    'use isEntryPoint(import.meta.url) from scripts/factory/entry-point.ts',
  ).toEqual([]);
});

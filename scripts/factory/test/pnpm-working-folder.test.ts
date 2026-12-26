// Every pnpm the factory runs on a checkout runs inside it (issue 315).
// Corepack runs the pnpm that the package.json of its working folder pins, and
// anywhere else its latest, which refuses the checkout's pinned packageManager
// (ERR_PNPM_BAD_PM_VERSION). A job starts in / and an installer in its
// caller's folder, so `pnpm --dir <checkout>` from there stops the install on
// a Linux machine that got pnpm with `corepack enable pnpm`.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PNPM_STAND_IN } from './product-pin-fixture.ts';

const repoRoot = join(import.meta.dirname, '../../..');
const projectEnv = join(repoRoot, 'scripts/factory/project-env.sh');

/** A bin folder whose pnpm writes down its folder and arguments, and refuses `--dir`. */
function recordingPnpm(root: string) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const calls = join(root, 'pnpm.calls');
  writeFileSync(calls, '');
  standIn(
    join(bin, 'pnpm'),
    `#!/bin/sh\necho "$PWD | CI=\${CI:-} | $*" >>${JSON.stringify(calls)}\n${PNPM_STAND_IN}\n`,
  );
  return { bin, calls: () => readFileSync(calls, 'utf8').trim().split('\n') };
}

test('ensure_factory_dependencies installs from inside the checkout, whatever folder the job runs in', () => {
  const root = testTempDir('pnpm-folder-');
  const checkout = join(root, 'app');
  mkdirSync(checkout);
  writeFileSync(join(checkout, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  const { bin, calls } = recordingPnpm(root);
  // As systemd and launchd start a job: in /.
  const result = spawnSync(
    'bash',
    [
      '-euc',
      '. "$1"; ensure_factory_dependencies "$2"; echo "after: $PWD"',
      'bash',
      projectEnv,
      checkout,
    ],
    {
      cwd: '/',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    },
  );
  expect([result.status, result.stderr]).toEqual([0, '']);
  expect(calls()).toEqual([
    `${checkout} | CI=true | install --ignore-workspace --prod --frozen-lockfile --ignore-scripts --prefer-offline`,
  ]);
  // The caller's own folder is unchanged: the install runs in a subshell.
  expect(result.stdout.trim()).toBe('after: /');
});

test('pnpm_install_in fails as the install does, and on a folder that is not there', () => {
  const root = testTempDir('pnpm-folder-');
  const { bin } = recordingPnpm(root);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const install = (folder: string) =>
    spawnSync(
      'bash',
      [
        '-c',
        '. "$1"; pnpm_install_in "$2" --frozen-lockfile',
        'bash',
        projectEnv,
        folder,
      ],
      { cwd: root, env, encoding: 'utf8' },
    );
  expect(install(join(root, 'missing')).status).not.toBe(0);
  standIn(join(bin, 'pnpm'), '#!/bin/sh\nexit 17\n');
  expect(install(root).status).toBe(17);
});

/**
 * The lines of a factory source that run pnpm on another folder: a shell
 * `pnpm ... --dir|-C|--prefix`, or a TypeScript `'pnpm', ['--dir', ...]`.
 * Comments are left out, since they may say why not to.
 */
function pnpmPointedElsewhere(text: string): string[] {
  const found: string[] = [];
  const code = text
    .split('\n')
    .filter((line) => !/^\s*(?:#|\/\/|\*|\/\*)/.test(line))
    .join('\n');
  for (const match of code.matchAll(
    /\bpnpm\s+(?:[^\s;&|`'"]+\s+)*?(?:--dir|-C|--prefix)(?=[\s=]|$)[^\n]*/gm,
  ))
    found.push(match[0].trim());
  for (const match of code.matchAll(
    /['"`]pnpm['"`]\s*,\s*\[[^\]]*?['"`](?:--dir|-C|--prefix)(?:=[^'"`]*)?['"`][^\]]*\]/g,
  ))
    found.push(match[0].replace(/\s+/g, ' '));
  return found;
}

test('the scan finds pnpm pointed at another folder, in shell and in TypeScript', () => {
  expect(
    pnpmPointedElsewhere(
      [
        '  pnpm --dir "$product" install --frozen-lockfile',
        'CI=true pnpm --silent -C "$1" install',
        "  'pnpm',\n  ['--dir', folder, 'install'],",
        "run('pnpm', ['--prefix=/x', 'test'])",
        '# not with pnpm --dir, which Corepack refuses',
        '(cd "$1" && pnpm install --frozen-lockfile)',
        "step('pnpm install', 'pnpm', ['install'], { cwd: folder })",
      ].join('\n'),
    ),
  ).toEqual([
    'pnpm --dir "$product" install --frozen-lockfile',
    'pnpm --silent -C "$1" install',
    "'pnpm', ['--dir', folder, 'install']",
    "'pnpm', ['--prefix=/x', 'test']",
  ]);
});

test('no factory script or job runs pnpm on a checkout from another folder', () => {
  const files = execFileSync(
    'git',
    [
      'ls-files',
      '--',
      'scripts/*.sh',
      'scripts/*.ts',
      'scripts/*.py',
      'bin/*',
      '.github/workflows/*.yml',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  )
    .split('\n')
    .filter(
      (file) =>
        file && !/(?:^|\/)test\/|\.test\.ts$|(?:^|\/)fixtures\//.test(file),
    );
  expect(files).toContain('scripts/factory/install.sh');
  expect(files).toContain('scripts/factory/contract-runs.ts');
  const found = files.flatMap((file) =>
    pnpmPointedElsewhere(readFileSync(join(repoRoot, file), 'utf8')).map(
      (line) => `${file}: ${line}`,
    ),
  );
  expect(found).toEqual([]);
});

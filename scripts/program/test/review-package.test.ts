import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { env } from 'node:process';
import { afterEach, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const root = resolve(import.meta.dirname, '../../..');
const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

test('the review package lists the screenshots the pull request attaches', () => {
  const directory = realpathSync(testTempDir('shop-review-shots-'));
  scratch.push(directory);
  const remote = join(directory, 'origin.git');
  const repo = join(directory, 'repo');
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const gitEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], {
    encoding: 'utf8',
  }).split('\n'))
    if (name && name !== 'GIT_CONFIG_GLOBAL')
      delete gitEnv[name as keyof typeof gitEnv];
  const git = (cwd: string, ...command: string[]) =>
    execFileSync('git', command, { cwd, encoding: 'utf8', env: gitEnv }).trim();
  git(directory, 'init', '-q', '--bare', '--initial-branch=main', remote);
  git(directory, 'clone', '-q', remote, repo);
  writeFileSync(join(repo, '.gitignore'), '.superpowers/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(join(repo, 'screen.tsx'), 'export {};\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'screen');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/5/head');
  const head = git(repo, 'rev-parse', 'HEAD');
  const png = '/fixture/alex/dr/.superpowers/shots/abc/sign-in-360-dark.png';
  const body = `## Summary\n\nWords.\n\n## Screenshots\n\n${png}\n\n## Evidence\n\nOther.\n`;
  standIn(
    join(bin, 'gh'),
    `#!${process.execPath}
if (process.argv.includes('body')) process.stdout.write(${JSON.stringify(body)});
else console.log(${JSON.stringify(
      ['Screens', 'main', '2a-E1-01-screens', head, 'issue'].join('\n'),
    )});
`,
  );
  const path = execFileSync(
    'bash',
    [join(root, 'scripts/program/review-package.sh'), '5'],
    {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...gitEnv, PATH: `${bin}${delimiter}${env.PATH}` },
    },
  ).trim();
  const report = readFileSync(path, 'utf8');
  expect(report).toContain(`## Screenshots\n\n${png}\n`);
  expect(report).not.toContain('Other.');
  expect(report.indexOf('## Screenshots')).toBeLessThan(
    report.indexOf('## Commits'),
  );
  // About a dozen git, bash and Node processes: 0.6 s at load 9, and past the
  // 5 s default once on a busier machine.
}, 15_000);

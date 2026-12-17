import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const task = '0-INF-03';
const scratch: string[] = [];

// Each test drives real Git repositories through about a hundred processes: over
// a second alone, and past the 5 s default when the whole suite shares the host.
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function repository() {
  const dir = testTempDir('shop-program-', realpathSync(tmpdir()));
  scratch.push(dir);
  const remote = join(dir, 'origin.git');
  const repo = join(dir, 'shop');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const commandEnv = {
    ...env,
    PATH: `${bin}:${env.PATH}`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Shop Test',
    GIT_AUTHOR_EMAIL: 'program@example.test',
    GIT_COMMITTER_NAME: 'Shop Test',
    GIT_COMMITTER_EMAIL: 'program@example.test',
  };

  // Git hooks export repository-local variables, even when tests operate on another clone.
  for (const name of execute('git', ['rev-parse', '--local-env-vars'], root)
    .stdout.trim()
    .split('\n')) {
    if (name !== 'GIT_CONFIG_GLOBAL')
      delete commandEnv[name as keyof typeof commandEnv];
  }

  function run(command: string, args: string[], cwd = repo) {
    return execute(command, args, cwd, commandEnv);
  }

  function git(...args: string[]) {
    return success(run('git', args));
  }

  success(run('git', ['init', '--bare', '--initial-branch=main', remote], dir));
  success(run('git', ['clone', remote, repo], dir));
  mkdirSync(join(repo, 'docs', 'program'), { recursive: true });
  writeFileSync(
    join(repo, 'docs/program/team.md'),
    '| platform    | `shop-platform` |\n| test-author | `shop-tests`    |\n| design      | `shop-design`   |\n',
  );
  writeFileSync(join(repo, '.gitignore'), '.superpowers/\n');
  writeFileSync(
    join(repo, 'guide.md'),
    Array.from({ length: 25 }, (_, index) => `guide line ${index + 1}\n`).join(
      '',
    ),
  );
  git('add', '.gitignore', 'docs/program/team.md', 'guide.md');
  git('commit', '-m', 'Initial commit');
  git('push', '-u', 'origin', 'main');

  return {
    dir,
    repo,
    git,
    helper(name: string, args: string[], cwd = repo) {
      return run(
        'bash',
        [join(root, 'scripts/program', name + '.sh'), ...args],
        cwd,
      );
    },
    fakeGh(source: string) {
      standIn(
        join(bin, 'gh'),
        `#!/usr/bin/env bash\nset -euo pipefail\n${source}\n`,
      );
    },
  };
}

function execute(
  command: string,
  args: string[],
  cwd: string,
  commandEnv = env,
) {
  const result = spawnSync(command, args, {
    cwd,
    env: commandEnv,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return result;
}

function success(result: ReturnType<typeof execute>) {
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function failure(result: ReturnType<typeof execute>, diagnostic: RegExp) {
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(diagnostic);
}

test('[0-INF-03.AC1] creates, reports and checks existing role worktrees', () => {
  const { dir, git, helper } = repository();
  git('rm', 'docs/program/team.md');
  git('commit', '-m', 'Remove the role table on local main only');
  git('branch', 'origin/main');
  git('tag', 'origin/main');
  const worktree = success(helper('role-worktree', ['platform']));
  const result = execute('git', ['rev-parse', 'HEAD'], worktree);
  expect(worktree).toBe(join(dir, 'shop-platform'));
  expect(success(result)).toBe(git('rev-parse', 'refs/remotes/origin/main'));
  expect(success(execute('git', ['branch', '--show-current'], worktree))).toBe(
    '',
  );
  expect(success(helper('role-worktree', ['platform']))).toBe(worktree);
  expect(success(helper('role-worktree', ['test-author']))).toBe(
    join(dir, 'shop-tests'),
  );

  writeFileSync(join(worktree, 'untracked.md'), 'work in progress');
  failure(helper('role-worktree', ['platform']), /dirty|uncommitted/i);
  expect(readFileSync(join(worktree, 'untracked.md'), 'utf8')).toBe(
    'work in progress',
  );
  failure(helper('role-worktree', ['invalid']), /Usage:.*role-worktree\.sh/i);

  mkdirSync(join(dir, 'shop-design'));
  failure(helper('role-worktree', ['design']), /not a worktree/i);
});

test.each(['missing', 'symlink', 'directory'])(
  'refuses a %s role table in the reviewed tree before creating a worktree',
  (kind) => {
    const { dir, repo, git, helper } = repository();
    const table = join(repo, 'docs/program/team.md');
    git('rm', 'docs/program/team.md');
    if (kind === 'symlink') {
      mkdirSync(join(repo, 'docs/program'), { recursive: true });
      symlinkSync('../../guide.md', table);
    }
    if (kind === 'directory') {
      mkdirSync(table, { recursive: true });
      writeFileSync(
        join(table, 'roles.md'),
        '| platform | `shop-platform` |\n',
      );
    }
    git('add', '-A');
    git('commit', '-m', 'Change the role table on the reviewed branch');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    failure(
      helper('role-worktree', ['platform']),
      /Usage:.*role-worktree\.sh/i,
    );
    expect(existsSync(join(dir, 'shop-platform'))).toBe(false);
  },
);

test('[0-INF-03.AC2] creates an ASCII task slug at origin/main and tracks a remote test branch', () => {
  const { repo, git, helper, fakeGh } = repository();
  const base = git('rev-parse', 'HEAD');
  git('branch', `${task}-tests`);
  git('push', 'origin', `${task}-tests`);
  git('branch', '-D', `${task}-tests`);
  git('commit', '--allow-empty', '-m', 'Local main only');

  success(helper('task-branch', [task]));
  expect(git('branch', '--show-current')).toBe(`${task}-tests`);
  expect(git('rev-parse', '--abbrev-ref', '@{upstream}')).toBe(
    `origin/${task}-tests`,
  );
  expect(git('rev-parse', 'HEAD')).toBe(base);

  git('switch', 'main');
  git('push', 'origin', `HEAD:refs/heads/${task}-tests`);
  success(helper('task-branch', [task]));
  expect(git('rev-parse', 'HEAD')).toBe(
    git('rev-parse', `origin/${task}-tests`),
  );

  git('commit', '--allow-empty', '-m', 'Local work on test branch');
  const localCommit = git('rev-parse', 'HEAD');
  success(helper('task-branch', [task]));
  expect(git('rev-parse', 'HEAD')).toBe(localCommit);

  const newTask = '2a-E1-04';
  fakeGh(`[[ "$*" == 'issue view 42 --json title --jq .title' ]]
printf '%s\\n' '${newTask} Build CI! (v2) / 東京: runner for exceptionally long task names'`);
  success(helper('task-branch', [newTask, '--issue', '42']));
  expect(git('branch', '--show-current')).toBe(
    `${newTask}-build-ci-v2-runner-for-exceptionally-lon`,
  );
  expect(git('rev-parse', 'HEAD')).toBe(base);

  writeFileSync(join(repo, 'untracked.md'), 'work in progress');
  failure(helper('task-branch', [task]), /dirty|uncommitted/i);
  expect(git('branch', '--show-current')).toMatch(new RegExp(`^${newTask}-`));
});

test('[0-INF-03.AC2] requires an issue only for a new branch and rejects ambiguous remote branches', () => {
  const { git, helper } = repository();
  failure(helper('task-branch', [task]), /Usage:.*task-branch\.sh/i);
  git(
    'push',
    'origin',
    `HEAD:refs/heads/${task}-first`,
    `HEAD:refs/heads/${task}-second`,
  );
  failure(helper('task-branch', [task]), /multiple.*branches/i);
  expect(git('branch', '--show-current')).toBe('main');
});

test('[0-INF-03.AC2] resumes an unpushed branch and refuses ambiguous local branches', () => {
  const { git, helper, fakeGh } = repository();
  fakeGh("printf '%s\\n' '0-INF-03 Original title'");
  success(helper('task-branch', [task, '--issue', '42']));
  git('commit', '--allow-empty', '-m', 'Unpushed work');
  const localCommit = git('rev-parse', 'HEAD');
  git('switch', 'main');

  fakeGh("printf '%s\\n' '0-INF-03 Updated title'");
  success(helper('task-branch', [task, '--issue', '42']));
  expect(git('branch', '--show-current')).toBe(`${task}-original-title`);
  expect(git('rev-parse', 'HEAD')).toBe(localCommit);
  git('switch', 'main');
  success(helper('task-branch', [task]));
  expect(git('rev-parse', 'HEAD')).toBe(localCommit);

  git('switch', 'main');
  git('branch', `${task}-another`);
  failure(helper('task-branch', [task]), /multiple local task branches/i);
  expect(git('branch', '--show-current')).toBe('main');
});

test('creates a task branch from a plan title before an issue exists', () => {
  const { git, helper, fakeGh } = repository();
  fakeGh('exit 1');
  success(
    helper('task-branch', ['0-INF-13', '--title', '0-INF-13 Staging deploy!']),
  );
  expect(git('branch', '--show-current')).toBe('0-INF-13-staging-deploy');
  expect(git('rev-parse', 'HEAD')).toBe(git('rev-parse', 'origin/main'));
});

test('[0-INF-03.AC3] packages the remote PR against the merge base and excludes credential paths', () => {
  const { repo, git, helper, fakeGh } = repository();
  git('switch', '-c', `${task}-helpers`);
  mkdirSync(join(repo, 'apps/worker'), { recursive: true });
  mkdirSync(join(repo, 'apps/worker/.env-fixtures'));
  writeFileSync(join(repo, '.dev.vars.example'), 'root-vars-fixture');
  writeFileSync(join(repo, 'apps/worker/.dev.vars'), 'nested-vars-fixture');
  writeFileSync(join(repo, '.env'), 'root-env-fixture');
  writeFileSync(join(repo, 'apps/worker/.env.test'), 'nested-env-fixture');
  writeFileSync(
    join(repo, 'apps/worker/.env-fixtures/inputs'),
    'nested-env-directory-fixture',
  );
  const guide = join(repo, 'guide.md');
  writeFileSync(
    guide,
    readFileSync(guide, 'utf8').replace('guide line 12', 'new guide line 12'),
  );
  const longDir =
    'apps/worker/test/nested-review-package-data/long-integration-paths';
  const longPath = `${longDir}/the-complete-file-name-must-appear-in-the-diff-stat.test.ts`;
  mkdirSync(join(repo, longDir), { recursive: true });
  writeFileSync(join(repo, longPath), '// A long path\n');
  git('add', '.');
  const subject = 'Document the review process';
  git('commit', '-m', subject);
  const head = git('rev-parse', 'HEAD');
  git('push', 'origin', 'HEAD:refs/pull/27/head');
  git('switch', 'main');
  writeFileSync(
    guide,
    readFileSync(guide, 'utf8').replace('guide line 1\n', 'base-only edit\n'),
  );
  git('add', 'guide.md');
  git('commit', '-m', 'Advance base');
  git('push', 'origin', 'main');
  git('branch', '-D', `${task}-helpers`);

  fakeGh(`[[ "$1 $2 $3" == 'pr view 27' ]]
printf '%s\\n' 'Role and review helpers' 'main' '${task}-helpers' '${head}' 'https://github.com/acme/shop/issues/9'`);

  const path = success(helper('review-package', ['27']));
  expect(path).toBe(
    join(repo, '.superpowers/program', task, 'review-package.md'),
  );
  const report = readFileSync(path, 'utf8');
  expect(report).toContain('# Role and review helpers');
  expect(report).toContain('https://github.com/acme/shop/issues/9');
  expect(report).toContain('## Commits');
  expect(report).toContain(head);
  expect.soft(report).toContain(`${head} ${subject}\n`);
  expect(report).toContain('## Diff stat');
  expect(report).toMatch(/guide\.md\s+\|\s+2 \+-/);
  expect(report).toContain('## Diff');
  const stat = report.slice(
    report.indexOf('## Diff stat'),
    report.indexOf('## Diff\n'),
  );
  expect.soft(stat).toContain(longPath);
  expect(report).toContain('\n guide line 2\n');
  expect(report).toContain('\n guide line 22\n');
  expect(report).toContain('\n-guide line 12\n+new guide line 12\n');
  expect(report).not.toMatch(/\.env|\.dev\.vars|-fixture|base-only edit/);

  fakeGh(`[[ "$1 $2 $3" == 'pr view 27' ]]
printf '%s\\n' 'Role and review helpers' 'main' '${task}-helpers' '${'a'.repeat(40)}' 'Refs ${task}'`);
  failure(helper('review-package', ['27']), /head.*(changed|match)/i);
  expect(readFileSync(path, 'utf8')).toBe(report);
});

test('[0-INF-03.AC3] creates the ignored report directory and validates arguments', () => {
  const { repo, git, helper } = repository();
  const path = join(repo, '.superpowers/program', task);
  expect(success(helper('report-path', [task], join(repo, 'docs')))).toBe(path);
  expect(success(helper('report-path', [task]))).toBe(path);
  expect(existsSync(path)).toBe(true);
  const relativePath = '.superpowers/program/' + task;
  expect(git('check-ignore', relativePath)).toBe(relativePath);
  failure(helper('report-path', ['../../bad']), /Usage:.*report-path\.sh/i);
  failure(helper('review-package', ['0']), /Usage:.*review-package\.sh/i);
});

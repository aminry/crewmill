import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { cleanMergeProblem, verifyCleanMerge } from '../review-clean-merge.ts';

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const RUNNER = join(import.meta.dirname, '../review-clean-merge-run.ts');

function repository() {
  const cwd = testTempDir('review-clean-merge-');
  const invoke = (...args: string[]) =>
    spawnSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd, encoding: 'utf8' },
    );
  const git = (...args: string[]) => {
    const result = invoke(...args);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const proofGit = (...args: string[]) => {
    const result = invoke(...args);
    return result.status === 0 ? result.stdout : undefined;
  };
  const commit = (file: string, text: string) => {
    writeFileSync(join(cwd, file), text);
    git('add', file);
    git('commit', '-qm', `Update ${file}`);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-qb', 'main', '--template=');
  commit('script', 'base\n');
  git('switch', '-qc', 'pr');
  const approved = commit('script', 'reviewed\n');
  git('switch', '-q', 'main');
  return { cwd, git, invoke, proofGit, approved, commit };
}

function bareRemote(
  source: ReturnType<typeof repository>,
  refs: string[],
): string {
  const remote = testTempDir('review-clean-merge-remote-');
  const run = (...args: string[]) => {
    const result = spawnSync(REAL_GIT, args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  run('init', '--bare', '--quiet', '--template=', remote);
  run('-C', remote, 'config', 'uploadpack.allowFilter', 'true');
  run('-C', remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  source.git('push', '--quiet', remote, ...refs);
  return remote;
}

/** A stand-in git on PATH that maps only `repo`'s GitHub URL to a local bare remote. */
function gitPathFor(repo: string, remote: string): string {
  const bin = testTempDir('review-clean-merge-bin-');
  const target = `https://github.com/${repo}.git`;
  standIn(
    join(bin, 'git'),
    [
      '#!/bin/sh',
      'i=0',
      'n=$#',
      'while [ "$i" -lt "$n" ]; do',
      '  arg=$1',
      '  shift',
      `  if [ "$arg" = ${JSON.stringify(target)} ]; then`,
      `    set -- "$@" ${JSON.stringify(remote)}`,
      '  else',
      '    set -- "$@" "$arg"',
      '  fi',
      '  i=$((i + 1))',
      'done',
      `exec ${JSON.stringify(REAL_GIT)} "$@"`,
      '',
    ].join('\n'),
  );
  return `${bin}:${process.env.PATH ?? ''}`;
}

describe('cleanMergeProblem', () => {
  test.each(['100755', '120000', '160000'])(
    'refuses an added or replaced file of mode %s',
    (mode) => {
      const { git, proofGit, approved, commit } = repository();
      const main = git('rev-parse', 'main');
      git('switch', '-q', 'pr');
      const update = () => {
        const object =
          mode === '160000' ? approved : git('rev-parse', 'HEAD:script');
        git('update-index', '--add', '--cacheinfo', mode, object, 'weights');
        git('commit', '-qm', 'Change generated object');
        return git('rev-parse', 'HEAD');
      };
      const heads = { approved, main, carryPaths: ['weights'] };
      expect(
        cleanMergeProblem(proofGit, { ...heads, head: update() }),
      ).toBeDefined();
      git('switch', '-q', '-c', 'second', approved);
      const regular = commit('weights', 'hello');
      expect(
        cleanMergeProblem(proofGit, {
          ...heads,
          approved: regular,
          head: update(),
        }),
      ).toBeDefined();
    },
  );

  test('a new merge base refuses carry even when only the listed file differs', () => {
    const { git, proofGit, approved, commit } = repository();
    const main = commit('weights', 'from base');
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-edit', main);
    expect(
      cleanMergeProblem(proofGit, {
        approved,
        main,
        head: git('rev-parse', 'HEAD'),
        carryPaths: ['weights'],
      }),
    ).toContain('merge base changed');
  });

  test('only a readable delta confined to exact listed names carries', () => {
    const { git, proofGit, approved, commit } = repository();
    const main = git('rev-parse', 'main');
    git('switch', '-q', 'pr');
    const head = commit('weights', 'updated');
    const heads = { approved, head, main, carryPaths: ['weights'] };
    expect(cleanMergeProblem(proofGit, heads)).toBeUndefined();
    expect(
      cleanMergeProblem(proofGit, { ...heads, carryPaths: ['other'] }),
    ).toBeDefined();
    expect(
      cleanMergeProblem(proofGit, { ...heads, carryPaths: [] }),
    ).toBeDefined();
    expect(cleanMergeProblem(() => undefined, heads)).toBeDefined();
    expect(
      cleanMergeProblem(proofGit, {
        ...heads,
        head: commit('script', 'changed'),
      }),
    ).toBeDefined();
    git('mv', 'script', 'renamed');
    git('commit', '-qm', 'Rename an unlisted source');
    expect(
      cleanMergeProblem(proofGit, {
        ...heads,
        head: git('rev-parse', 'HEAD'),
        carryPaths: ['weights', 'renamed'],
      }),
    ).toBeDefined();
  });

  test('Git reproduces successive clean merges of main with the same file modes', () => {
    const { git, proofGit, approved, commit } = repository();
    const first = commit('docs', 'first\n');
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-edit', first);
    git('switch', '-q', 'main');
    const main = commit('docs', 'second\n');
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-edit', main);
    const head = git('rev-parse', 'HEAD');
    expect(
      cleanMergeProblem(proofGit, { approved, head, main }),
    ).toBeUndefined();

    git('commit', '--allow-empty', '-qm', 'Additional commit');
    expect(
      cleanMergeProblem(proofGit, {
        approved,
        head: git('rev-parse', 'HEAD'),
        main,
      }),
    ).toContain('commit other than a merge of main');
  });

  test('a hand-resolved conflict cannot be replayed as a clean merge', () => {
    const { git, invoke, proofGit, approved, commit } = repository();
    const main = commit('script', 'main\n');
    git('switch', '-q', 'pr');
    expect(invoke('merge', '--no-edit', main).status).toBe(1);
    const head = commit('script', 'resolved\n');
    expect(cleanMergeProblem(proofGit, { approved, head, main })).toContain(
      'could not reproduce a conflict-free merge tree',
    );
  });

  test('an evil merge whose tree differs from a clean merge-tree is refused', () => {
    const { cwd, git, proofGit, approved, commit } = repository();
    const main = commit('docs', 'advance main\n');
    // merge-tree succeeds with a clean tree SHA, so only merged !== tree catches the extra edit.
    const cleanTree = git('merge-tree', '--write-tree', approved, main);
    expect(cleanTree).toMatch(/^[0-9a-f]{40}$/);
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-commit', '--no-edit', main);
    writeFileSync(join(cwd, 'unreviewed'), 'sneaked into merge\n');
    git('add', 'unreviewed');
    git('commit', '-qm', 'Merge main with extra edit');
    const head = git('rev-parse', 'HEAD');
    expect(git('rev-parse', `${head}^{tree}`)).not.toBe(cleanTree);
    expect(cleanMergeProblem(proofGit, { approved, head, main })).toBe(
      'no clean-merge proof (Git could not reproduce a conflict-free merge tree)',
    );
  });

  test('the second parent must be a commit from main itself', () => {
    const { git, proofGit, approved, commit } = repository();
    git('switch', '-qc', 'topic');
    const topic = commit('topic', 'topic change\n');
    git('switch', '-q', 'main');
    git('merge', '-q', '--no-ff', '--no-edit', topic);
    const main = git('rev-parse', 'HEAD');
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-edit', topic);
    const head = git('rev-parse', 'HEAD');
    expect(cleanMergeProblem(proofGit, { approved, head, main })).toContain(
      'merge parent is outside main',
    );
  });

  test('matching text patches do not carry when a clean merge changes the file mode', () => {
    const { cwd, git, proofGit, approved } = repository();
    chmodSync(join(cwd, 'script'), 0o755);
    git('update-index', '--chmod=+x', 'script');
    git('commit', '-qm', 'Make script executable');
    const main = git('rev-parse', 'HEAD');
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-edit', main);
    const head = git('rev-parse', 'HEAD');
    const hunk = (sha: string) =>
      git('diff', `main...${sha}`).split('\n@@ ')[1];
    expect(hunk(approved)).toEqual(hunk(head));
    expect(cleanMergeProblem(proofGit, { approved, head, main })).toContain(
      'file modes differ',
    );
  });

  test('rejects an octopus merge and a rewritten head outside merge history', () => {
    const { git, proofGit, approved, commit } = repository();
    const mainA = commit('a', 'a\n');
    const mainB = commit('b', 'b\n');
    git('switch', '-q', 'pr');
    // An octopus merge has three parents, even if every extra parent is on main.
    const mergedTree = git('merge-tree', '--write-tree', approved, mainB);
    const octopus = git(
      'commit-tree',
      mergedTree,
      '-p',
      approved,
      '-p',
      mainA,
      '-p',
      mainB,
      '-m',
      'Octopus merge',
    );
    expect(
      cleanMergeProblem(proofGit, { approved, head: octopus, main: mainB }),
    ).toContain('commit other than a merge of main');

    // A commit that rewrites history without descending from approved is refused.
    git('switch', '-q', 'main');
    git('switch', '-qc', 'rewritten');
    const rewritten = commit('script', 'reviewed\n');
    expect(
      cleanMergeProblem(proofGit, { approved, head: rewritten, main: mainB }),
    ).toContain('commit other than a merge of main');

    // A head rewound to an ancestor of approved has no merge commits from approved.
    const parent = git('rev-parse', `${approved}^`);
    expect(
      cleanMergeProblem(proofGit, { approved, head: parent, main: mainB }),
    ).toContain('approved head is outside the merge history');

    // A clean merge commit whose first parent is approved^ (not approved) completes the loop
    // and is caught by the final next !== approved check.
    git('switch', '-q', '--detach', parent);
    git('merge', '-q', '--no-ff', '--no-edit', mainB);
    const wrongBaseMerge = git('rev-parse', 'HEAD');
    expect(
      git(
        'log',
        '--first-parent',
        '--format=%H',
        `${approved}..${wrongBaseMerge}`,
      ),
    ).toBe(wrongBaseMerge);
    expect(
      cleanMergeProblem(proofGit, {
        approved,
        head: wrongBaseMerge,
        main: mainB,
      }),
    ).toBe('no clean-merge proof (approved head is outside the merge history)');
  });

  test('rejects invalid SHAs and ambiguous merge bases', () => {
    const sha = 'a'.repeat(40);
    const fail: Parameters<typeof cleanMergeProblem>[0] = () => undefined;
    expect(
      cleanMergeProblem(fail, { approved: 'not-a-sha', head: sha, main: sha }),
    ).toBe('no clean-merge proof (invalid commit ID)');

    const { git, proofGit, approved, commit } = repository();
    const main = commit('docs', 'm1\n');
    git('switch', '-q', 'pr');
    git('merge', '-q', '--no-edit', main);
    const head = git('rev-parse', 'HEAD');
    const multipleBaseGit: Parameters<typeof cleanMergeProblem>[0] = (
      ...args
    ) =>
      args[0] === 'merge-base'
        ? `${'1'.repeat(40)}\n${'2'.repeat(40)}\n`
        : proofGit(...args);
    expect(cleanMergeProblem(multipleBaseGit, { approved, head, main })).toBe(
      'no clean-merge proof (merge base could not be verified)',
    );

    const malformedRawGit: Parameters<typeof cleanMergeProblem>[0] = (
      ...args
    ) => (args[0] === 'diff' ? ':bad raw header\0file\0' : proofGit(...args));
    expect(cleanMergeProblem(malformedRawGit, { approved, head, main })).toBe(
      'no clean-merge proof (file modes could not be read)',
    );
  });
});

describe('verifyCleanMerge and review-clean-merge-run', () => {
  test('refuses invalid repository names, SHAs and scratch roots before touching Git', () => {
    const sha = 'a'.repeat(40);
    const scratch = testTempDir('review-clean-merge-scratch-');
    expect(
      verifyCleanMerge(
        '../evil',
        { approved: sha, head: sha, main: sha },
        {
          scratch,
        },
      ),
    ).toBe('no clean-merge proof (invalid repository or commit ID)');
    expect(
      verifyCleanMerge(
        'acme/..',
        { approved: sha, head: sha, main: sha },
        {
          scratch,
        },
      ),
    ).toBe('no clean-merge proof (invalid repository or commit ID)');
    expect(
      verifyCleanMerge(
        'acme/shop',
        { approved: 'short', head: sha, main: sha },
        {
          scratch,
        },
      ),
    ).toBe('no clean-merge proof (invalid repository or commit ID)');
    expect(
      verifyCleanMerge(
        'acme/shop',
        { approved: sha, head: sha, main: sha },
        { scratch: 'relative/scratch' },
      ),
    ).toBe('no clean-merge proof (invalid scratch root)');
    expect(readdirSync(scratch)).toEqual([]);
  });

  test('verifies a clean merge from a bare remote via the CLI runner and cleans up scratch', () => {
    const repo = repository();
    const main = repo.commit('docs', 'advance main\n');
    repo.git('switch', '-q', 'pr');
    repo.git('merge', '-q', '--no-edit', main);
    const head = repo.git('rev-parse', 'HEAD');
    const remote = bareRemote(repo, ['main', 'pr']);
    const scratch = join(testTempDir('review-clean-merge-run-'), 'scratch');
    mkdirSync(scratch, { mode: 0o700 });
    const env = {
      ...process.env,
      PATH: gitPathFor('acme/crewmill', remote),
    };

    const ok = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        RUNNER,
        'acme/crewmill',
        repo.approved,
        head,
        main,
        scratch,
      ],
      { env, encoding: 'utf8' },
    );
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe('clean merge verified\n');
    expect(readdirSync(scratch)).toEqual([]);

    // Adding a commit after the clean merge fails closed and still cleans scratch.
    repo.git('commit', '--allow-empty', '-qm', 'Extra commit');
    const extraHead = repo.git('rev-parse', 'HEAD');
    repo.git('push', '--quiet', remote, 'pr');
    const refused = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        RUNNER,
        'acme/crewmill',
        repo.approved,
        extraHead,
        main,
        scratch,
      ],
      { env, encoding: 'utf8' },
    );
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe(
      'no clean-merge proof (history contains a commit other than a merge of main)\n',
    );
    expect(readdirSync(scratch)).toEqual([]);

    // Missing or extra arguments exit 2 without printing a proof.
    const badArgs = spawnSync(
      process.execPath,
      ['--experimental-strip-types', RUNNER, 'acme/crewmill'],
      { env, encoding: 'utf8' },
    );
    expect(badArgs.status).toBe(2);
    expect(badArgs.stdout).toBe('');

    // A commit missing from the remote fails closed during fetch and cleans up scratch.
    const missing = '0'.repeat(40);
    const fetchFailed = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        RUNNER,
        'acme/crewmill',
        repo.approved,
        missing,
        main,
        scratch,
      ],
      { env, encoding: 'utf8' },
    );
    expect(fetchFailed.status).toBe(1);
    expect(fetchFailed.stdout).toBe(
      'no clean-merge proof (could not fetch the reviewed commits)\n',
    );
    expect(readdirSync(scratch)).toEqual([]);
  });
});

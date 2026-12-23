import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'vitest';
import { fixtureGit } from '../../factory/test/project-fixture.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

function fixture() {
  const root = testTempDir('public-export-');
  const source = join(root, 'source');
  const output = join(root, 'output with spaces');
  const script = join(source, 'scripts/ci/export-public-release.sh');
  mkdirSync(join(source, 'scripts/ci'), { recursive: true });
  copyFileSync(
    resolve(import.meta.dirname, '../export-public-release.sh'),
    script,
  );
  const git = (...args: string[]) => fixtureGit(source, ...args);
  git('init', '-q');
  writeFileSync(join(source, 'tracked.sh'), '#!/bin/sh\n', { mode: 0o755 });
  symlinkSync('tracked.sh', join(source, 'link'));
  git('add', '.');
  git('commit', '-qm', 'Source fixture');
  const run = (ref: string, env = process.env, options: string[] = []) =>
    spawnSync('bash', [script, ...options, ref, output], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
  return { root, source, output, git, run };
}

test('exports one clean commit with exact tracked entries, the project settings and the owner identity', () => {
  const { root, source, output, git, run } = fixture();
  mkdirSync(join(source, '.factory'));
  mkdirSync(join(source, 'nested', '.factory'), { recursive: true });
  writeFileSync(
    join(source, '.factory', 'project.yml'),
    'Private source settings',
  );
  writeFileSync(
    join(source, 'nested', '.factory', 'project.yml'),
    'Public example settings',
  );
  git('add', '.');
  git('commit', '-qm', 'Add settings');
  writeFileSync(join(source, 'untracked.txt'), 'Exclude working tree files');
  writeFileSync(join(source, 'tracked.sh'), 'Exclude working tree changes');

  const ambientConfig = join(root, 'ambient.gitconfig');
  writeFileSync(ambientConfig, 'Invalid Git configuration');
  const result = run('HEAD', {
    ...process.env,
    GIT_CONFIG_GLOBAL: ambientConfig,
    GIT_CONFIG_SYSTEM: ambientConfig,
    GIT_CONFIG_NOSYSTEM: '0',
    GIT_AUTHOR_NAME: 'Fixture Operator',
    GIT_AUTHOR_EMAIL: 'author@example.test',
    GIT_COMMITTER_NAME: 'Fixture Operator',
    GIT_COMMITTER_EMAIL: 'committer@example.test',
    EMAIL: 'operator@example.test',
  });
  assert.equal(result.status, 0, result.stderr);
  const exported = (...args: string[]) => fixtureGit(output, ...args);
  assert.equal(exported('rev-list', '--count', '--all'), '1');
  assert.equal(exported('remote'), '');
  assert.equal(exported('status', '--porcelain'), '');
  const identity = 'Amin Roudaki <6414758+aminry@users.noreply.github.com>';
  assert.equal(
    exported('show', '-s', '--format=%an <%ae>%n%cn <%ce>'),
    `${identity}\n${identity}`,
  );
  // The release ships the project's own settings: the tree is the source's.
  assert.equal(
    exported('rev-parse', 'HEAD^{tree}'),
    git('rev-parse', 'HEAD^{tree}'),
  );
  assert.equal(exported('ls-tree', '-r', 'HEAD'), git('ls-tree', '-r', 'HEAD'));
  assert.equal(
    exported('show', 'HEAD:.factory/project.yml'),
    'Private source settings',
  );
  assert.equal(
    exported('show', '-s', '--format=%s', 'HEAD'),
    'Initial Crewmill release',
  );
  assert.match(exported('ls-tree', 'HEAD', 'tracked.sh'), /^100755 blob /);
  assert.match(exported('ls-tree', 'HEAD', 'link'), /^120000 blob /);
  assert.equal(exported('show', 'HEAD:link'), 'tracked.sh');
  assert.equal(
    exported('show', 'HEAD:nested/.factory/project.yml'),
    'Public example settings',
  );
  assert.equal(existsSync(join(output, '.factory', 'project.yml')), true);
});

// A fake public repository whose main the next release goes on top of.
function publicRepository(root: string, file = 'old.txt') {
  const repository = join(root, 'public');
  mkdirSync(repository);
  const git = (...args: string[]) => fixtureGit(repository, ...args);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repository, file), 'Earlier release\n');
  git('add', '.');
  git('commit', '-qm', 'Initial Crewmill release');
  git('tag', 'public-tag');
  git('branch', 'other');
  return { repository, sha: git('rev-parse', 'HEAD'), git };
}

test('exports one commit on top of the public main, with its history and nothing else', () => {
  const { root, git, output, run } = fixture();
  const { repository, sha } = publicRepository(root);
  const result = run('HEAD', process.env, ['--parent', repository, sha]);
  assert.equal(result.status, 0, result.stderr);
  const exported = (...args: string[]) => fixtureGit(output, ...args);
  assert.equal(exported('rev-parse', 'HEAD^'), sha);
  assert.equal(exported('show', '-s', '--format=%P', 'HEAD'), sha);
  assert.equal(exported('rev-list', '--count', '--all'), '2');
  assert.equal(exported('tag'), '');
  assert.equal(exported('branch', '--format=%(refname)'), 'refs/heads/main');
  assert.equal(exported('remote'), '');
  assert.equal(exported('status', '--porcelain'), '');
  assert.equal(
    exported('rev-parse', 'HEAD^{tree}'),
    git('rev-parse', 'HEAD^{tree}'),
  );
  assert.equal(
    exported('show', '-s', '--format=%s', 'HEAD'),
    'Crewmill release',
  );
  // The release removes what the source no longer has.
  assert.equal(existsSync(join(output, 'old.txt')), false);
  assert.match(result.stdout, new RegExp(`^Parent ${sha}$`, 'm'));
});

test('takes another identity and refuses one Git would misread', () => {
  const { root, output, run } = fixture();
  const identity = 'Release Bot <1+release-bot@users.noreply.github.com>';
  const result = run('HEAD', process.env, ['--identity', identity]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fixtureGit(output, 'show', '-s', '--format=%an <%ae>%n%cn <%ce>'),
    `${identity}\n${identity}`,
  );
  const second = join(root, 'second');
  for (const bad of [
    'No Address',
    'Two <a@example.test> <b@example.test>',
    ' <a@example.test>',
    'Name <no-at-sign>',
    'Line\nBreak <a@example.test>',
  ]) {
    const refused = spawnSync(
      'bash',
      [
        join(root, 'source/scripts/ci/export-public-release.sh'),
        '--identity',
        bad,
        'HEAD',
        second,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(refused.status, 2, bad);
    assert.equal(existsSync(second), false, bad);
  }
});

test('refuses a stale, short or unchanged public main and leaves no output', () => {
  const { root, source, git, output, run } = fixture();
  const { repository, sha, git: publicGit } = publicRepository(root);
  writeFileSync(join(repository, 'newer.txt'), 'A newer public commit\n');
  publicGit('add', '.');
  publicGit('commit', '-qm', 'Newer');
  const stale = run('HEAD', process.env, ['--parent', repository, sha]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /The public main is at [0-9a-f]+, not /);
  assert.equal(existsSync(output), false);

  const short = run('HEAD', process.env, [
    '--parent',
    repository,
    sha.slice(0, 12),
  ]);
  assert.equal(short.status, 2);
  assert.equal(existsSync(output), false);

  // A public main that already holds the source tree gets no empty release.
  const same = join(root, 'same');
  mkdirSync(same);
  fixtureGit(same, 'init', '-q', '--bare');
  fixtureGit(same, 'fetch', '-q', source, '+HEAD:refs/heads/main');
  const unchanged = run('HEAD', process.env, [
    '--parent',
    same,
    git('rev-parse', 'HEAD'),
  ]);
  assert.equal(unchanged.status, 1);
  assert.match(unchanged.stderr, /already holds this tree/);
  assert.equal(existsSync(output), false);
});

test('refuses invalid revisions and leaves an existing destination alone', () => {
  const { output, git, run } = fixture();
  for (const ref of [
    'missing-commit',
    'HEAD^{tree}',
    git('rev-parse', 'HEAD:link'),
    '--help',
  ]) {
    assert.notEqual(run(ref).status, 0, ref);
    assert.equal(existsSync(output), false, ref);
  }
  mkdirSync(output);
  const marker = join(output, 'existing');
  writeFileSync(marker, 'Existing data');
  assert.notEqual(run('HEAD').status, 0);
  assert.equal(readFileSync(marker, 'utf8'), 'Existing data');
  assert.equal(existsSync(join(output, '.git')), false);
});

test('removes a partial export when Git archive entries differ from the source', () => {
  const { source, output, git, run } = fixture();
  writeFileSync(join(source, '.gitattributes'), 'tracked.sh export-ignore\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'Archive omits a tracked path');
  const result = run('HEAD');
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Exported entries differ from the reviewed source/,
  );
  assert.equal(existsSync(output), false);
});

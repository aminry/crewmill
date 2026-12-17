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
  const run = (ref: string, env = process.env) =>
    spawnSync('bash', [script, ref, output], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
  return { root, source, output, git, run };
}

test('exports one clean commit with exact tracked entries and a fixed identity', () => {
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
  const identity = 'Crewmill contributors <contributors@example.invalid>';
  assert.equal(
    exported('show', '-s', '--format=%an <%ae>%n%cn <%ce>'),
    `${identity}\n${identity}`,
  );
  assert.equal(
    exported('ls-tree', '-r', 'HEAD'),
    git('ls-tree', '-r', 'HEAD')
      .split('\n')
      .filter((line) => !line.split('\t')[1]?.startsWith('.factory/'))
      .join('\n'),
  );
  assert.match(exported('ls-tree', 'HEAD', 'tracked.sh'), /^100755 blob /);
  assert.match(exported('ls-tree', 'HEAD', 'link'), /^120000 blob /);
  assert.equal(exported('show', 'HEAD:link'), 'tracked.sh');
  assert.equal(
    exported('show', 'HEAD:nested/.factory/project.yml'),
    'Public example settings',
  );
  assert.equal(existsSync(join(output, '.factory')), false);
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

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { privateDetails, scanTree } from '../check-private-details.ts';

test('flags synthetic representatives for private details and accepts public examples', () => {
  const https = 'https:';
  const blocked = [
    [['', 'Users', 'sample', 'project'].join('/'), 'absolute home path'],
    [[192, 168, 12, 34].join('.'), 'private network address'],
    [[169, 254, 12, 34].join('.'), 'private network address'],
    [[100, 82, 12, 34].join('.'), 'private network address'],
    [['fd45', '', '1234'].join(':'), 'private network address'],
    [['sample@unlisted', 'org'].join('.'), 'personal email'],
    [['https:', '', 'build-host/jobs'].join('/'), 'internal hostname'],
    [
      [https, '', ['runner', 'internal/jobs'].join('.')].join('/'),
      'internal hostname',
    ],
    [
      [https, '', ['runner', 'private-tailnet', 'ts', 'net/'].join('.')].join(
        '/',
      ),
      'internal hostname',
    ],
    ['accountId: ' + '1'.repeat(12), 'account or project identifier'],
  ];

  for (const [value = '', kind] of blocked)
    assert.deepEqual(privateDetails(value), [kind]);
  const internal = ['runner', 'internal'].join('.');
  const local = ['my-mac', 'local'].join('.');
  const tailnet = ['mac', 'private-net', 'ts', 'net'].join('.');
  const extendedTailnet = [
    'foo',
    'example',
    'ts',
    'net',
    'other',
    'ts',
    'net',
  ].join('.');
  for (const value of [
    `host=${internal}`,
    `${internal},`,
    `ssh ${local}`,
    `host: ${local}:8080`,
    `TAILNET_HOST=${tailnet}`,
    `(${tailnet})`,
    `[${tailnet}]`,
    `https://${extendedTailnet}`,
  ])
    assert.deepEqual(privateDetails(value), ['internal hostname']);
  // GitHub noreply addresses name only a public login; a lookalike does not pass.
  for (const value of [
    '6414758+aminry@users.noreply.github.com',
    'aminry@users.noreply.github.com',
    '41898282+github-actions[bot]@users.noreply.github.com',
    'Committer <noreply@github.com>',
    'Mergify <commit-signer@mergify.com>',
  ])
    assert.deepEqual(privateDetails(value), [], value);
  for (const value of [
    ['person@users', 'noreply', 'github', 'com', 'evil', 'org'].join('.'),
    ['other@github', 'com'].join('.'),
    ['a.b@users', 'noreply', 'github', 'com'].join('.'),
    ['someone@mergify', 'com'].join('.'),
  ])
    assert.deepEqual(privateDetails(value), ['personal email'], value);
  assert.deepEqual(
    privateDetails('https://github.com/acme/archive', 'Acme/Archive'),
    ['private repository reference'],
  );
  for (const value of [
    'http://127.0.0.1:8000',
    'http://169.254.169.254/latest/api/token',
    'const port = ports.local;',
    'https://mac.example.ts.net',
    'https://shop.example.com',
    'https://github.com/acme/repo',
    'user@example.test',
    'git@github.com:acme/repo.git',
    'ssh://git@ssh.github.com:443/acme/repo.git',
    'pnpm@10.12.1',
  ])
    assert.deepEqual(privateDetails(value), []);
});

test('checks committed paths and blobs without exposing matched values', () => {
  const cwd = testTempDir('private-details-');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Factory Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd, stdio: 'ignore' },
    );
  const path = ['system', 'internal'].join('.');
  const address = [10, 32, 43, 7].join('.');
  git('init', '-q');
  mkdirSync(join(cwd, 'subdirectory'));
  writeFileSync(join(cwd, 'subdirectory', 'clean.txt'), 'a public example\n');
  writeFileSync(join(cwd, 'test.txt'), 'a public example\n');
  git('add', '.');
  git('commit', '-qm', 'Clean');
  writeFileSync(join(cwd, path), 'synthetic internal hostname\n');
  writeFileSync(join(cwd, 'test.txt'), 'synthetic address: ' + address + '\n');
  assert.deepEqual(scanTree('HEAD', cwd), []);
  git('add', '.');
  git('commit', '-qm', 'Synthetic private details');
  assert.deepEqual(scanTree('HEAD', cwd), [
    'tree entry 2: path (internal hostname)',
    '"test.txt":1: private network address',
  ]);
  assert.deepEqual(
    scanTree('HEAD', join(cwd, 'subdirectory')),
    scanTree('HEAD', cwd),
  );
});

test('only private source scans exclude the root project settings', () => {
  const cwd = testTempDir('private-project-settings-');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  git('init', '-q');
  mkdirSync(join(cwd, '.factory'));
  mkdirSync(join(cwd, 'example', '.factory'), { recursive: true });
  const address = [10, 32, 43, 7].join('.');
  writeFileSync(join(cwd, '.factory', 'project.yml'), address + '\n');
  writeFileSync(
    join(cwd, 'example', '.factory', 'project.yml'),
    address + '\n',
  );
  git('add', '.');
  const tree = execFileSync('git', ['-C', cwd, 'write-tree']).toString().trim();
  assert.deepEqual(scanTree(tree, join(cwd, 'example'), 'acme/archive'), [
    '"example/.factory/project.yml":1: private network address',
  ]);
  assert.deepEqual(scanTree(tree, cwd), [
    '".factory/project.yml":1: private network address',
    '"example/.factory/project.yml":1: private network address',
  ]);
});

test('a release scan keeps the root project settings and finds the private repository name there', () => {
  const cwd = testTempDir('private-release-settings-');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  git('init', '-q');
  mkdirSync(join(cwd, '.factory'));
  writeFileSync(
    join(cwd, '.factory', 'project.yml'),
    'product:\n  repo: acme/archive\n',
  );
  writeFileSync(join(cwd, 'README.md'), 'Public text\n');
  git('add', '.');
  const tree = execFileSync('git', ['-C', cwd, 'write-tree']).toString().trim();
  assert.deepEqual(scanTree(tree, cwd, 'acme/archive'), []);
  assert.deepEqual(scanTree(tree, cwd, 'acme/archive', { release: true }), [
    '".factory/project.yml":2: private repository reference',
  ]);
  const script = resolve(import.meta.dirname, '../check-private-details.ts');
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
  const refused = cli('--release', 'acme/archive', tree);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /private repository reference/);
  assert.equal(cli('--release').status, 2);
  writeFileSync(
    join(cwd, '.factory', 'project.yml'),
    'product:\n  repo: acme/public\n',
  );
  git('add', '.');
  const flipped = execFileSync('git', ['-C', cwd, 'write-tree'])
    .toString()
    .trim();
  assert.equal(cli('--release', 'acme/archive', flipped).status, 0);
});

test('inspects symlink targets and rejects gitlinks in the committed tree', () => {
  const cwd = testTempDir('private-details-git-objects-');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'user.name=Factory Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'Initial fixture');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `160000,${git('rev-parse', 'HEAD')},external`,
  );
  symlinkSync(['', 'home', 'sample', 'target'].join('/'), join(cwd, 'target'));
  git('add', 'target');
  const tree = git('write-tree');
  assert.deepEqual(scanTree(tree, cwd), [
    '"external": Git link cannot be inspected',
    '"target":1: absolute home path',
  ]);
});

test('the CLI follows its own symlink and isolates Git repository selection', () => {
  const cwd = testTempDir('private-details-cli-');
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args]);
  git('init', '-q');
  writeFileSync(join(cwd, 'fixture.txt'), [10, 32, 43, 7].join('.') + '\n');
  git('add', 'fixture.txt');
  const tree = git('write-tree').toString().trim();
  const cli = join(cwd, 'check.ts');
  symlinkSync(resolve(import.meta.dirname, '../check-private-details.ts'), cli);
  const result = spawnSync(process.execPath, [cli, tree], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_DIR: join(cwd, 'wrong-git-directory') },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /"fixture\.txt":1: private network address/);
});

// Scratch checkout and bare origin. Only pull metadata and issue writes are
// simulated. Capture the Git arguments as well as checking their effects.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { readyToArchive } from '../finished-workspace.ts';
import { heldWorkspaces } from '../workspace-holds.ts';
import { PRODUCT } from '../project.ts';
import { realRunner, type Runner } from '../runner.ts';
import { fixtureGit } from './project-fixture.ts';

function fixture() {
  const home = testTempDir('finished-builder-');
  const checkout = join(home, 'checkout');
  const folder = join(home, 'tree');
  const origin = join(home, 'origin');
  const branch = 'backend-a/issue-4100-10';
  const main = PRODUCT.base;
  mkdirSync(checkout);
  const mainGit = (...args: string[]) => fixtureGit(checkout, ...args);
  mainGit('init', '-q', '--bare', '-b', main, origin);
  mainGit('init', '-q', '-b', main);
  mainGit('remote', 'add', 'origin', origin);
  mainGit('config', 'user.name', 'Factory Test');
  mainGit('config', 'user.email', 'test@example.com');
  writeFileSync(join(checkout, 'tracked'), 'start');
  mainGit('add', 'tracked');
  mainGit('commit', '-qm', 'first');
  mainGit('push', '-q', 'origin', main);
  mainGit('worktree', 'add', '-q', '-b', branch, folder);
  const git = (...args: string[]) => fixtureGit(folder, ...args);
  const messages: string[] = [];
  const log: string[] = [];
  const calls: string[][] = [];
  const run: Runner = (cmd, args, options) => {
    calls.push([cmd, ...args]);
    if (cmd === 'git') {
      expect(options?.env?.GIT_TERMINAL_PROMPT).toBe('0');
      expect(args).toEqual(
        expect.arrayContaining([
          '--no-replace-objects',
          'core.hooksPath=/dev/null',
          'core.fsmonitor=false',
          'commit.gpgsign=false',
        ]),
      );
      return realRunner(cmd, args, options);
    }
    if (cmd === 'gh' && args[0] === 'pr')
      return { code: 0, stderr: '', stdout: '[]' };
    throw new Error('private diagnostic');
  };
  const work = {
    id: 'ws-0123456789ab',
    home,
    checkout,
    folder,
    slot: 'backend-a',
    issue: '4100',
    run,
    out: (line: string) => log.push(line),
    report: (line: string) => {
      messages.push(line);
      return true;
    },
  };
  const noPublish = () => {
    expect(
      calls.some(
        (args) =>
          args.includes('push') ||
          args.includes('commit') ||
          args.includes('POST'),
      ),
    ).toBe(false);
  };
  return {
    work,
    origin,
    mainGit,
    git,
    branch,
    folder,
    home,
    messages,
    log,
    calls,
    noPublish,
  };
}

test('a clean local branch behind the remote base archives without publishing or asking GitHub', () => {
  const t = fixture();
  const other = testTempDir('advance-base-');
  fixtureGit(other, 'clone', '-q', t.origin, '.');
  fixtureGit(other, 'commit', '-q', '--allow-empty', '-m', 'advance');
  fixtureGit(other, 'push', '-q', 'origin', PRODUCT.base);
  expect(readyToArchive(t.work), t.log.join(' ')).toBe(true);
  t.noPublish();
  expect(t.calls.some(([cmd]) => cmd === 'gh')).toBe(false);
  expect(t.calls.some((args) => args.includes('fetch'))).toBe(true);
  expect(t.git('ls-remote', 'origin', 'refs/heads/' + t.branch)).toBe('');
});

test('tracked changes survive hostile hooks and signing config, and drafts stay private', () => {
  const t = fixture();
  const hooks = join(t.folder, '.hooks');
  mkdirSync(hooks);
  for (const name of [
    'pre-commit',
    'pre-push',
    'prepare-commit-msg',
    'post-commit',
    'monitor',
  ]) {
    writeFileSync(join(hooks, name), '#!/bin/sh\ntouch ran-hook\nexit 1\n', {
      mode: 0o700,
    });
  }
  t.git('config', 'core.hooksPath', '.hooks');
  t.git('config', 'core.fsmonitor', join(hooks, 'monitor'));
  t.git('config', 'commit.gpgSign', 'true');
  writeFileSync(join(t.folder, 'tracked'), 'WIP');
  writeFileSync(join(t.folder, 'draft.md'), 'private');
  const run: Runner = (cmd, args, options) =>
    cmd === 'gh'
      ? { code: 0, stdout: '{}', stderr: '' }
      : t.work.run(cmd, args, options);
  expect(readyToArchive({ ...t.work, run }), t.log.join(' ')).toBe(true);
  for (const verb of ['push', 'commit'])
    expect(t.calls.find((args) => args.includes(verb))).toContain(
      '--no-verify',
    );
  expect(existsSync(join(t.folder, 'ran-hook'))).toBe(false);
  const sha = t
    .git('ls-remote', 'origin', 'refs/heads/' + t.branch)
    .split('\t')[0]!;
  expect(t.git('show', '-s', '--format=%an %ae %cn %ce', sha)).toBe(
    'Factory Branch Updater factory@users.noreply.github.com Factory Branch Updater factory@users.noreply.github.com',
  );
  expect(t.git('show', sha + ':tracked')).toBe('WIP');
  expect(t.git('ls-tree', '--name-only', sha)).toBe('tracked');
  const saved = readdirSync(t.home).find((name) =>
    name.startsWith('recycle-files-'),
  )!;
  expect(readFileSync(join(t.home, saved, 'draft.md'), 'utf8')).toBe('private');
});

test.each([
  'directory',
  'symlink',
  'other checkout',
  'different root',
  'fetch URL',
  'push URL',
] as const)('refuses a worktree with %s before saving', (kind) => {
  const t = fixture();
  const work = { ...t.work };
  if (kind === 'directory') work.folder = t.work.checkout;
  if (kind === 'symlink') {
    work.folder = join(t.home, 'alias');
    mkdirSync(work.folder);
    symlinkSync(join(t.folder, '.git'), join(work.folder, '.git'));
  }
  if (kind === 'other checkout') {
    work.checkout = join(t.home, 'other');
    t.git('init', '-q', work.checkout);
  }
  if (kind === 'different root')
    work.run = (cmd, args, opts) =>
      args.includes('--show-toplevel')
        ? { code: 0, stdout: t.home, stderr: '' }
        : t.work.run(cmd, args, opts);
  if (kind === 'fetch URL' || kind === 'push URL') {
    t.git('config', 'extensions.worktreeConfig', 'true');
    t.git(
      'config',
      '--worktree',
      kind === 'fetch URL' ? 'remote.origin.url' : 'remote.origin.pushurl',
      join(t.home, 'other'),
    );
  }
  expect(readyToArchive(work)).toBe(false);
  expect(t.messages[0]).toContain(
    kind.endsWith('URL') ? 'push destination' : 'project worktree',
  );
  t.noPublish();
});

test.each(['fork', 'earlier merge', 'unavailable'] as const)(
  'a %s lookup cannot establish a merged tip',
  (kind) => {
    const t = fixture();
    const old = t.git('rev-parse', 'HEAD');
    t.git('commit', '--allow-empty', '-qm', 'new tip');
    const run: Runner = (cmd, args, options) => {
      if (cmd !== 'gh') return t.work.run(cmd, args, options);
      expect(args).toContain('--head=' + t.branch);
      return {
        code: kind === 'unavailable' ? 1 : 0,
        stdout: JSON.stringify([
          {
            headRefOid:
              kind === 'earlier merge' ? old : t.git('rev-parse', 'HEAD'),
            isCrossRepository: kind === 'fork',
          },
        ]),
        stderr: '',
      };
    };
    expect(readyToArchive({ ...t.work, run, issue: null })).toBe(false);
    expect(t.messages[0]).toContain(
      kind === 'unavailable' ? 'cannot verify merged' : 'cannot match',
    );
    t.noPublish();
  },
);

test.each(['slot', 'issue', 'base', 'unsafe'] as const)(
  'refuses a %s branch mismatch before commit',
  (kind) => {
    const t = fixture();
    const work = { ...t.work };
    if (kind === 'slot') work.slot = 'another-slot';
    if (kind === 'issue') work.issue = '4101';
    if (kind === 'unsafe')
      t.git('branch', '-m', t.branch + String.fromCharCode(96));
    if (kind === 'base') {
      t.mainGit('switch', '--detach');
      t.git('switch', PRODUCT.base);
    }
    writeFileSync(join(t.folder, 'tracked'), 'edits');
    expect(readyToArchive(work)).toBe(false);
    expect(t.messages[0]).toContain(
      kind === 'unsafe' ? 'unsafe branch' : 'cannot match',
    );
    t.noPublish();
  },
);

test('an embedded repository after a draft leaves the entire list in place', () => {
  const t = fixture();
  writeFileSync(join(t.folder, 'a.txt'), 'keep');
  t.git('init', '-q', 'z');
  expect(readyToArchive(t.work)).toBe(false);
  expect(t.messages[0]).toContain('untracked path');
  expect(readFileSync(join(t.folder, 'a.txt'), 'utf8')).toBe('keep');
  expect(
    readdirSync(t.home).some((name) => name.startsWith('recycle-files-')),
  ).toBe(false);
});

test('a failed comment keeps the pushed folder and repeated calls deliver one sanitized notice', () => {
  const t = fixture();
  writeFileSync(join(t.folder, 'tracked'), 'unfinished');
  expect(readyToArchive(t.work)).toBe(false);
  expect(t.calls.some((args) => args.includes('POST'))).toBe(true);
  expect(existsSync(t.folder)).toBe(true);
  expect(heldWorkspaces(t.home)).toHaveLength(1);
  expect(t.messages[0]).toContain('inspection or preservation failed');
  expect(t.messages[0]).not.toContain('private diagnostic');
  expect(
    readyToArchive({
      ...t.work,
      run: () => ({ code: 1, stderr: 'private stderr', stdout: '' }),
    }),
  ).toBe(false);
  expect(t.messages).toHaveLength(1);
  expect(t.log.join(' ')).not.toContain('private stderr');
});

test.each(['/absolute', 'a//b', 'a/./b', 'a/../b', 'a/\uFFFD', 'a/'] as const)(
  'validates %s before moving the preceding draft or committing changes',
  (path) => {
    const t = fixture();
    writeFileSync(join(t.folder, 'tracked'), 'unfinished');
    writeFileSync(join(t.folder, 'draft'), 'private');
    const run: Runner = (cmd, args, opts) =>
      args.includes('ls-files')
        ? { code: 0, stdout: ['draft', path, ''].join('\0'), stderr: '' }
        : t.work.run(cmd, args, opts);
    expect(readyToArchive({ ...t.work, run })).toBe(false);
    expect(t.messages[0]).toContain('untracked path');
    expect(existsSync(join(t.folder, 'draft'))).toBe(true);
    expect(
      readdirSync(t.home).some((name) => name.startsWith('recycle-files-')),
    ).toBe(false);
    t.noPublish();
  },
);

test('an invalid runtime ID never becomes a file path', () => {
  const t = fixture();
  expect(readyToArchive({ ...t.work, id: '../outside' })).toBe(false);
  expect(t.calls).toEqual([]);
  expect(existsSync(join(t.home, 'outside'))).toBe(false);
});

test('holds unpublished private commits before pushing WIP', () => {
  const t = fixture();
  t.git('commit', '--allow-empty', '-m', 'private');
  const before = t.git('rev-parse', 'HEAD');
  writeFileSync(join(t.folder, 'tracked'), 'unfinished');
  expect(readyToArchive(t.work)).toBe(false);
  expect(t.git('rev-parse', 'HEAD^')).toBe(before);
  expect(t.messages.join(' ')).toContain('commit identity refused');
  expect(t.messages.join(' ')).not.toContain('@');
  expect(t.calls.some((args) => args.includes('push'))).toBe(false);
});

test('saves tracked edits when a private base advances beyond local history', () => {
  const t = fixture();
  const other = testTempDir('advanced-origin-');
  fixtureGit(other, 'clone', '-q', t.origin, '.');
  fixtureGit(other, 'commit', '--allow-empty', '-qm', 'advance');
  fixtureGit(other, 'push', '-q', 'origin', PRODUCT.base);
  const config = join(t.home, 'global');
  writeFileSync(
    config,
    '[user]\n name = Private\n email = private@example.test\n',
  );
  writeFileSync(join(t.folder, 'tracked'), 'edited');
  const run: Runner = (cmd, args, options) =>
    cmd === 'gh'
      ? { code: 0, stdout: '{}', stderr: '' }
      : t.work.run(cmd, args, {
          ...options,
          env: { ...options?.env, GIT_CONFIG_GLOBAL: config },
        });
  expect(readyToArchive({ ...t.work, run }), t.log.join(' ')).toBe(true);
  expect(t.git('show', '-s', '--format=%ae %ce', 'HEAD')).toBe(
    'factory@users.noreply.github.com factory@users.noreply.github.com',
  );
  expect(t.git('ls-remote', 'origin', 'refs/heads/' + t.branch)).toContain(
    t.git('rev-parse', 'HEAD'),
  );
});

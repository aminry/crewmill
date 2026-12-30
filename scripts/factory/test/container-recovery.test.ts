import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { recover } from '../save-container.ts';
import {
  verifySave,
  verifyStopped,
  saveStopped,
  requireReleased,
  bindScratch,
  provision,
  verifyScratch,
  durable,
} from '../container-recovery.ts';

function example() {
  const home = realpathSync(testTempDir('recover-'));
  const cwd = join(home, 'checkout');
  const out = join(home, 'out');
  mkdirSync(cwd);
  mkdirSync(out);
  const owner = {
    home,
    cwd,
    name: 'cm-fixture',
    session: 'one',
    generation: 'sample',
    image: 'sha256:' + 'a'.repeat(64),
    id: 'b'.repeat(64),
  };
  provision(home, owner.name, owner.generation);
  bindScratch(owner);
  const scratch = verifyScratch(owner);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
  git('init', '-q', '-b', 'local');
  const commit = (message: string) =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      message,
    );
  writeFileSync(join(cwd, 'work'), 'unpublished');
  git('add', 'work');
  commit('local');
  return { cwd, home, out, owner, scratch, git, commit };
}

it('restores a detached tip and local branch, worktree edits and proof from a verified bundle and inert files', () => {
  const { cwd, out, home, scratch, git, commit } = example();
  const local = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach');
  writeFileSync(join(cwd, 'work'), 'detached');
  git('add', 'work');
  commit('detached');
  const tip = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'work'), 'edited');
  writeFileSync(join(cwd, 'new'), 'untracked');
  writeFileSync(join(scratch, 'handover.md'), 'handover');
  writeFileSync(join(scratch, 'turn.log'), 'token=fixture-value');
  writeFileSync(join(scratch, 'proof.png'), Buffer.from([0, 255]));
  const turns = join(home, 'turns');
  mkdirSync(join(turns, '1'), { recursive: true });
  writeFileSync(join(turns, '1', 'output.jsonl'), '{"token":"synthetic"}');
  writeFileSync(join(turns, '1', 'prompt'), 'excluded');
  recover(cwd, scratch, out, turns);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  expect(manifest.head).toBe(tip);
  expect(manifest.dirty).toBe(true);
  expect(JSON.stringify(manifest)).not.toContain('prompt');
  const restored = join(home, 'restored');
  git('clone', '-q', join(out, 'history.bundle'), restored);
  expect(git('-C', restored, 'rev-parse', 'refs/remotes/origin/local')).toBe(
    local,
  );
  expect(git('-C', restored, 'rev-parse', 'HEAD')).toBe(tip);
  const read = (path: string) =>
    readFileSync(
      join(
        out,
        'blobs',
        manifest.files.find((x: { path: string }) => x.path === path).blob,
      ),
    );
  expect(read('turns/1/output.jsonl').toString()).toBe('{"token":[redacted]');
  expect(read('checkout/work').toString()).toBe('edited');
  expect(read('checkout/new').toString()).toBe('untracked');
  expect(read('scratch/handover.md').toString()).toBe('handover');
  expect(read('scratch/turn.log').toString()).toBe('token=[redacted]');
  expect(read('scratch/proof.png')).toEqual(Buffer.from([0, 255]));
});

it('leaves clean tracked bytes in history and saves only actual edits and additions', () => {
  const { cwd, scratch, out, git, commit } = example();
  const text =
    'task-runner-restart-summary ask-confirm-summary disk-recovery-volume';
  writeFileSync(join(cwd, 'doc'), text);
  writeFileSync(join(cwd, 'example'), 'fixture: -----BEGIN PRIVATE KEY-----');
  git('add', 'doc', 'example');
  commit('ordinary code');
  git('gc', '--quiet');
  git('remote', 'add', 'origin', 'fixture://offline');
  git('update-ref', 'refs/remotes/origin/local', git('rev-parse', 'HEAD'));
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/local');
  recover(cwd, scratch, out);
  expect(
    JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')),
  ).toMatchObject({ dirty: false, files: [], deleted: [] });
  writeFileSync(join(cwd, 'doc'), text + ' updated');
  rmSync(join(cwd, 'example'));
  const next = join(cwd, '..', 'second');
  mkdirSync(next);
  recover(cwd, scratch, next);
  const row = JSON.parse(readFileSync(join(next, 'manifest.json'), 'utf8'));
  expect(row.dirty).toBe(true);
  expect(row.deleted).toEqual(['example']);
  expect(row.files).toEqual([
    expect.objectContaining({ path: 'checkout/doc' }),
  ]);
});

it.each(['repository', 'gitfile', 'scratch'])(
  'refuses a nested %s before claiming a complete recovery',
  (kind) => {
    const { cwd, scratch, out, git } = example();
    const nested = join(kind === 'scratch' ? scratch : cwd, 'nested');
    mkdirSync(nested);
    if (kind === 'repository') git('init', '-q', nested);
    else writeFileSync(join(nested, '.git'), 'gitdir: ../.git\n');
    writeFileSync(join(nested, 'work'), 'unpublished');
    expect(() => recover(cwd, scratch, out)).toThrow('unsafe');
    expect(() => readFileSync(join(out, 'manifest.json'))).toThrow();
  },
);

it.each(['HEAD', 'unpublished'])(
  'rejects gitlinks on %s even when other branches are safe',
  (ref) => {
    const { cwd, scratch, out, git, commit } = example();
    if (ref !== 'HEAD') git('checkout', '-q', '-b', ref);
    git(
      'update-index',
      '--add',
      '--cacheinfo',
      '160000,' + git('rev-parse', 'HEAD') + ',nested',
    );
    commit('gitlink');
    if (ref !== 'HEAD') git('checkout', '-q', 'local');
    expect(() => recover(cwd, scratch, out)).toThrow('unsafe');
  },
);

it.each([
  'missing HEAD',
  'newline config',
  'embedded credential',
  'fifo',
  'symlink',
  'hardlink',
  'hook',
  'config',
  'alternates',
  'credential',
  'depth',
  'corrupt',
])('refuses %s before publishing a manifest', (kind) => {
  const { cwd, out, scratch, git } = example();
  const file = join(scratch, 'one');
  writeFileSync(file, 'x');
  switch (kind) {
    case 'missing HEAD':
      git('branch', 'master');
      rmSync(join(cwd, '.git/HEAD'));
      break;
    case 'newline config':
      writeFileSync(
        join(cwd, '.git/config'),
        '[core]\nbare =\nfsmonitor = /unsafe\n',
      );
      break;
    case 'embedded credential':
      writeFileSync(file, 'example ' + 'sk-' + 'x'.repeat(24));
      break;
    case 'fifo':
      execFileSync('mkfifo', [join(scratch, 'pipe')]);
      break;
    case 'symlink':
      symlinkSync('../checkout', join(scratch, 'link'));
      break;
    case 'hardlink':
      linkSync(file, join(scratch, 'link'));
      break;
    case 'hook':
      writeFileSync(join(cwd, '.git/hooks/post-checkout'), 'exit 0');
      break;
    case 'config':
      git('config', 'core.fsmonitor', 'bad');
      break;
    case 'alternates':
      writeFileSync(join(cwd, '.git/objects/info/alternates'), '/outside');
      break;
    case 'credential':
      writeFileSync(join(scratch, '.env'), 'fixture');
      break;
    case 'depth':
      mkdirSync(join(scratch, 'x/'.repeat(50)), { recursive: true });
      break;
    case 'corrupt': {
      const hash = git('rev-parse', 'HEAD');
      const object = join(cwd, '.git/objects', hash.slice(0, 2), hash.slice(2));
      rmSync(object);
      writeFileSync(object, 'invalid');
    }
  }
  expect(() => recover(cwd, scratch, out)).toThrow();
  expect(() => readFileSync(join(out, 'manifest.json'))).toThrow();
});

it('only accepts ordinary receipt, manifest and history files outside quarantine', () => {
  const { owner, home, cwd, scratch } = example();
  const out = join(home, 'recovery', 'sample');
  mkdirSync(out, { recursive: true });
  recover(cwd, scratch, out);
  const receipt = join(out, 'verified.json');
  writeFileSync(
    receipt,
    readFileSync(join(dirname(scratch), 'ownership.json')),
  );
  verifySave(owner, out);
  for (const file of ['history.bundle', 'manifest.json', 'verified.json']) {
    const path = join(out, file);
    renameSync(path, path + '.copy');
    symlinkSync(path + '.copy', path);
    expect(() => verifySave(owner, out)).toThrow('unsafe recovery file');
    rmSync(path);
    renameSync(path + '.copy', path);
  }
  writeFileSync(join(out, 'QUARANTINE'), 'hold');
  expect(() => verifySave(owner, out)).toThrow('unsafe recovery');
});

it('refuses missing, shared, linked and stale scratch even with another valid marker', () => {
  const { home, owner, scratch } = example();
  expect(() => verifyScratch({ ...owner, id: 'c'.repeat(64) })).toThrow();
  provision(home, owner.name, 'other');
  bindScratch({ ...owner, generation: 'other' });
  expect(() =>
    verifyScratch({ ...owner, generation: 'other', session: 'two' }),
  ).toThrow();
  chmodSync(scratch, 0o755);
  expect(() => verifyScratch(owner)).toThrow();
  chmodSync(scratch, 0o700);
  renameSync(scratch, scratch + '.saved');
  expect(() => verifyScratch(owner)).toThrow();
  symlinkSync(durable(home, owner.name, 'other'), scratch);
  expect(() => verifyScratch(owner)).toThrow();
});

it('puts an incomplete export on hold, keeps both sources and refuses a second attempt', () => {
  const { owner, cwd, scratch, home } = example();
  const mounts = [
    { Source: cwd, Destination: cwd, Type: 'bind', RW: true },
    {
      Source: scratch,
      Destination: join(home, 'scratch'),
      Type: 'bind',
      RW: true,
      Options: ['nosuid', 'nodev', 'noexec'],
    },
  ];
  const inspected = [
    owner.id,
    owner.image.slice(7),
    owner.cwd,
    owner.name,
    owner.generation,
    'false',
    JSON.stringify(mounts),
  ].join('\n');
  const check = (stdout: string) =>
    verifyStopped(owner, () => ({ code: 0, stdout, stderr: '' }));
  expect(check(inspected)).toBe(scratch);
  expect(() => check(inspected.replace(owner.generation, 'stale'))).toThrow();
  expect(() => check(inspected.replace('noexec', 'exec'))).toThrow();
  expect(() =>
    check(inspected.replace(scratch, join(home, 'scratch'))),
  ).toThrow();
  expect(() => check(inspected.replace('false', 'true'))).toThrow();
  for (const path of [
    dirname(home),
    home,
    join(home, 'container-scratch'),
    join(home, 'scratch'),
    join(home, 'recovery'),
    durable(home, owner.name, 'sibling'),
  ]) {
    const extra = {
      Source: path,
      Destination: '/elsewhere',
      Type: 'bind',
      RW: true,
    };
    expect(() =>
      check(
        inspected.replace(
          JSON.stringify(mounts),
          JSON.stringify([...mounts, extra]),
        ),
      ),
    ).toThrow('shared scratch mount');
  }
  expect(() =>
    verifyStopped(owner, (_, __, options) => {
      expect(options?.timeoutMs).toBe(30000);
      return { code: 0, stdout: inspected, stderr: '', signal: 'SIGTERM' };
    }),
  ).toThrow('ownership');

  const run = (_: string, words: readonly string[]) =>
    words[0] === 'container'
      ? { code: 0, stdout: inspected, stderr: '' }
      : { code: 1, stdout: '', stderr: '' };
  // An overlapping failure must leave its own receipt even if another
  // worker published the hold while the helper was running.
  const race: typeof run = (cmd, words) => {
    if (words[0] === 'run')
      writeFileSync(join(dirname(scratch), 'HOLD'), 'first', { flag: 'wx' });
    return run(cmd, words);
  };
  expect(() => saveStopped(owner, race)).toThrow('quarantined');
  expect(readFileSync(join(dirname(scratch), 'HOLD'), 'utf8')).toBe('first');
  const outputs = readdirSync(join(home, 'recovery'));
  expect(outputs).toHaveLength(1);
  expect(
    JSON.parse(
      readFileSync(join(home, 'recovery', outputs[0]!, 'QUARANTINE'), 'utf8'),
    ),
  ).toMatchObject({ id: owner.id });
  expect(() => requireReleased(owner)).toThrow('quarantined');
  expect(verifyScratch(owner)).toBe(scratch);
  expect(() => saveStopped(owner, run)).toThrow('quarantined');
});

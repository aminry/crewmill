import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { recover } from '../save-container.ts';
import {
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

it.each([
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
  const run = (_: string, words: readonly string[]) =>
    words[0] === 'container'
      ? { code: 0, stdout: inspected, stderr: '' }
      : { code: 1, stdout: '', stderr: '' };
  expect(() => saveStopped(owner, run)).toThrow('quarantined');
  expect(() => requireReleased(owner)).toThrow('quarantined');
  expect(verifyScratch(owner)).toBe(scratch);
  expect(() => saveStopped(owner, run)).toThrow('quarantined');
});

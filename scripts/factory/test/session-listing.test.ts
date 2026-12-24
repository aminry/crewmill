import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { RunResult, Runner } from '../runner.ts';
import {
  GLOBAL_LISTING,
  LISTING,
  inScope,
  installationRoots,
  projectWorktrees,
  scopedListing,
  scopedRunner,
} from '../session-listing.ts';
import { PRODUCT } from '../project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const ok = (body: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: '',
});

/** An installation with one worktree root, and a folder outside it. */
function installation() {
  const root = testTempDir('listing-root-');
  const inside = join(root, 'seat-a');
  mkdirSync(inside);
  const outside = testTempDir('listing-elsewhere-');
  return { root, inside, outside, scope: { team: 'shop', roots: [root] } };
}

const session = (id: string, team: string | undefined, cwd: string) => ({
  id,
  status: 'running',
  cwd,
  labels: { ...(team ? { team } : {}), role: 'backend-a' },
});

/** A runner answering the plain and the global listing, recording the calls. */
function paseo(plain: RunResult, global: RunResult) {
  const calls: string[][] = [];
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (args.join(' ') === GLOBAL_LISTING.join(' ')) return global;
    if (args.join(' ') === LISTING.join(' ')) return plain;
    return { code: 0, stdout: 'other', stderr: '' };
  };
  return { run, calls };
}

const ids = (result: RunResult) =>
  (JSON.parse(result.stdout) as { id: string }[]).map(({ id }) => id);

describe('the scoped session listing (a session Paseo created late)', () => {
  test('adds only this team’s sessions in the installation’s worktrees from the global listing', () => {
    const { inside, outside, scope } = installation();
    const listed = session('a', 'shop', inside);
    const { run } = paseo(
      ok([listed]),
      ok([
        listed,
        session('late', 'shop', inside),
        session('other-team', 'other', inside),
        session('no-team', undefined, inside),
        session('elsewhere', 'shop', outside),
        { id: 'no-folder', labels: { team: 'shop' } },
      ]),
    );
    expect(ids(scopedListing(run, scope))).toEqual(['a', 'late']);
  });

  test('reads a folder by its real path, and `~` as the home directory', () => {
    const { root, inside, scope } = installation();
    const link = join(testTempDir('listing-link-'), 'seat');
    symlinkSync(inside, link);
    expect(inScope(session('x', 'shop', link), scope)).toBe(true);
    expect(inScope(session('x', 'shop', `${root}/../`), scope)).toBe(false);
    expect(
      inScope(session('x', 'shop', '~/nowhere-under-roots'), {
        ...scope,
        roots: [join(process.env.HOME ?? '/', 'nowhere-under-roots')],
      }),
    ).toBe(false);
  });

  test('keeps the plain answer when the plain listing fails, or the global one fails or is no list', () => {
    const { inside, scope } = installation();
    const failed: RunResult = { code: 1, stdout: '', stderr: 'no daemon' };
    expect(scopedListing(paseo(failed, ok([])).run, scope)).toEqual(failed);
    const plain = ok([session('a', 'shop', inside)]);
    for (const global of [
      failed,
      ok({ not: 'a list' }),
      { ...ok([]), stdout: '{' },
    ])
      expect(scopedListing(paseo(plain, global).run, scope)).toBe(plain);
    // With nothing to add, the plain answer is returned as it is.
    expect(scopedListing(paseo(plain, ok([])).run, scope)).toBe(plain);
  });

  test('a scoped runner answers only the plain listing with the scoped one', () => {
    const { inside, scope } = installation();
    const { run, calls } = paseo(ok([]), ok([session('late', 'shop', inside)]));
    const scoped = scopedRunner(run, scope);
    expect(ids(scoped('paseo', [...LISTING]))).toEqual(['late']);
    expect(scoped('paseo', ['inspect', 'x']).stdout).toBe('other');
    expect(calls).toEqual([
      ['paseo', ...LISTING],
      ['paseo', ...GLOBAL_LISTING],
      ['paseo', 'inspect', 'x'],
    ]);
  });

  test('a same-team session in another project’s folder under the shared Paseo worktree root is not added', () => {
    const home = testTempDir('listing-home-');
    const own = projectWorktrees(paseo(ok([]), ok([])).run, home);
    expect(own).toBe(join(home, PRODUCT.paseoWorktrees));
    const sibling = join(home, PRODUCT.paseoWorktreeRoot, 'f0e1d2c3', 'seat');
    const mine = join(own!, 'seat');
    mkdirSync(sibling, { recursive: true });
    mkdirSync(mine, { recursive: true });
    const roots = installationRoots({}, paseo(ok([]), ok([])).run, home);
    expect(roots).not.toContain(join(home, PRODUCT.paseoWorktreeRoot));
    const scope = { team: 'shop', roots };
    const { run } = paseo(
      ok([]),
      ok([
        session('other-install', 'shop', sibling),
        session('late', 'shop', mine),
      ]),
    );
    expect(ids(scopedListing(run, scope))).toEqual(['late']);
  });

  test('the project’s Paseo worktree folder: configured, else as Paseo lists it, else none (no shared root)', () => {
    const home = testTempDir('listing-home-');
    const root = join(home, PRODUCT.paseoWorktreeRoot);
    const workspaces =
      (...cwds: string[]): Runner =>
      (_, args) =>
        args[0] === 'workspace'
          ? ok(
              cwds.map((cwd) => ({
                project: PRODUCT.paseoProject,
                isolation: 'worktree',
                cwd,
              })),
            )
          : ok([]);
    expect(projectWorktrees(workspaces(), home, 'custom/place')).toBe(
      join(home, 'custom/place'),
    );
    expect(
      projectWorktrees(workspaces(join(root, 'abcd', 'seat')), home, ''),
    ).toBe(join(root, 'abcd'));
    // Unplaced (none listed, or the listed ones disagree): no Paseo folder at all.
    expect(projectWorktrees(workspaces(), home, '')).toBeNull();
    expect(
      projectWorktrees(
        workspaces(join(root, 'abcd', 'a'), join(root, 'efgh', 'b')),
        home,
        '',
      ),
    ).toBeNull();
    const failing: Runner = () => ({ code: 1, stdout: '', stderr: 'no' });
    expect(projectWorktrees(failing, home, '')).toBeNull();
  });
});

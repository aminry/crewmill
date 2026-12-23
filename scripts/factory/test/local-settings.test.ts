import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';
import {
  claudeMemoryDir,
  paseoProjectIdAt,
  paseoWorktreesIn,
} from '../local-settings.ts';
import { PRODUCT } from '../project.ts';
import { openWorkspace, reviewProjectId } from '../review-runner.ts';
import { paseoWorktreesRel } from '../workspace-sweep.ts';

// Built from parts, so no home path sits in the tree.
const home = ['', 'Users', 'me'].join('/');

test('the memory folder is Claude Code’s for the checkout, relative to home', () => {
  expect(claudeMemoryDir(home, 'repo/shop')).toBe(
    join(
      '.claude',
      'projects',
      ['', 'Users', 'me', 'repo', 'shop'].join('-'),
      'memory',
    ),
  );
  expect(claudeMemoryDir(home, join(home, 'repo/my.shop_2'))).toBe(
    join('.claude', 'projects', '-Users-me-repo-my-shop-2', 'memory'),
  );
  expect(claudeMemoryDir(home + '/', 'repo//shop/')).toBe(
    claudeMemoryDir(home, 'repo/shop'),
  );
});

test('the Paseo project is the one whose folder is the checkout', () => {
  const root = testTempDir('local-settings-');
  const checkout = join(root, 'shop');
  mkdirSync(checkout);
  const link = join(root, 'shop-link');
  symlinkSync(checkout, link);
  const id = 'prj_0123456789abcdef';
  const other = 'prj_fedcba9876543210';
  expect(
    paseoProjectIdAt(
      [
        { projectId: other, path: root },
        { projectId: id, path: link },
        { projectId: other },
        null,
      ],
      checkout,
    ),
  ).toBe(id);
  // The same project listed twice is still one.
  expect(
    paseoProjectIdAt(
      [
        { projectId: id, path: checkout },
        { projectId: id, path: link },
      ],
      checkout,
    ),
  ).toBe(id);
  for (const listed of [
    [],
    [{ projectId: other, path: root }],
    [
      { projectId: id, path: checkout },
      { projectId: other, path: link },
    ],
    [{ projectId: 'PRJ bad', path: checkout }],
    [{ projectId: id, path: 'shop' }],
    { projectId: id, path: checkout },
    undefined,
  ])
    expect(paseoProjectIdAt(listed, checkout), JSON.stringify(listed)).toBe('');
});

test('the worktree folder is the one first folder all the project’s worktrees share', () => {
  const root = join(home, '.paseo', 'worktrees');
  const worktree = (
    project: string,
    folder: string,
    isolation = 'worktree',
  ) => ({
    project,
    isolation,
    cwd: join(root, folder),
  });
  expect(
    paseoWorktreesIn(
      [
        worktree('shop', 'ab12cd34/cm-a'),
        worktree('shop', 'ab12cd34/cm-b'),
        worktree('blog', 'ff00ff00/x'),
        { project: 'shop', isolation: 'local', cwd: join(home, 'repo/shop') },
        null,
      ],
      'shop',
      home,
      '.paseo/worktrees',
    ),
  ).toBe(join('.paseo', 'worktrees', 'ab12cd34'));
  for (const listed of [
    [],
    [worktree('blog', 'ff00ff00/x')],
    [worktree('shop', 'ab12cd34/a'), worktree('shop', 'ef56ab78/b')],
    [worktree('shop', 'ab12cd34')],
    [worktree('shop', '.hidden/a')],
    [
      {
        project: 'shop',
        isolation: 'worktree',
        cwd: join(home, 'elsewhere/a/b'),
      },
    ],
    [{ project: 'shop', isolation: 'worktree', cwd: 'relative/a/b' }],
    [
      worktree('shop', 'ab12cd34/a'),
      { project: 'shop', isolation: 'worktree' },
    ],
    'not a list',
  ])
    expect(
      paseoWorktreesIn(listed, 'shop', home, '.paseo/worktrees'),
      JSON.stringify(listed),
    ).toBe('');
});

test('a project file without installation-local fields loads today’s derived values', () => {
  const root = testTempDir('local-settings-product-');
  const product = projectFixture(
    join(root, 'product'),
    defaultProjectYaml()
      .replace(/^\s*paseoProjectId: .*\n/m, '')
      .replace(/^\s*paseoWorktrees: .*\n/m, '')
      .replace(/^\s*memoryDir: .*\n/m, ''),
  );
  const fakeHome = join(root, 'home');
  mkdirSync(fakeHome);
  const run = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `const { PRODUCT } = await import(${JSON.stringify(
        pathToFileURL(resolve(import.meta.dirname, '../project.ts')).href,
      )});
      console.log(JSON.stringify([PRODUCT.checkout, PRODUCT.memoryDir, PRODUCT.paseoProjectId, PRODUCT.paseoWorktrees]));`,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        FACTORY_HOME: join(root, 'factory'),
        FACTORY_PRODUCT_DIR: product,
      },
    },
  );
  expect(run.status, run.stderr).toBe(0);
  const [checkout, memoryDir, projectId, worktrees] = JSON.parse(run.stdout);
  expect(memoryDir).toBe(claudeMemoryDir(fakeHome, checkout));
  expect([projectId, worktrees]).toEqual(['', '']);
});

test('a review workspace opens in the configured Paseo project, else the checkout’s', () => {
  const root = testTempDir('local-settings-review-');
  const checkout = join(root, 'shop');
  mkdirSync(checkout);
  const calls: string[][] = [];
  const run =
    (projects: unknown, code = 0) =>
    (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return {
        code,
        stdout: JSON.stringify(projects),
        stderr: code ? 'down' : '',
      };
    };
  const id = 'prj_0123456789abcdef';
  expect(reviewProjectId(run([]), id, checkout)).toBe(id);
  expect(calls).toEqual([]);
  expect(
    reviewProjectId(run([{ projectId: id, path: checkout }]), '', checkout),
  ).toBe(id);
  expect(calls).toEqual([['paseo', 'project', 'ls', '--json']]);
  expect(
    reviewProjectId(run([{ projectId: id, path: root }]), '', checkout),
  ).toBe('');
  expect(() => reviewProjectId(run([], 1), '', checkout)).toThrow(
    'paseo project ls failed',
  );
});

test('the sweep takes the configured worktree folder, else Paseo’s, else one that does not exist', () => {
  const calls: string[][] = [];
  const run =
    (stdout: string, code = 0) =>
    (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { code, stdout, stderr: '' };
    };
  const configured = join('.paseo', 'worktrees', 'ab12cd34');
  expect(paseoWorktreesRel(run('[]'), home, configured)).toBe(configured);
  expect(calls).toEqual([]);
  const listed = JSON.stringify([
    {
      project: PRODUCT.paseoProject,
      isolation: 'worktree',
      cwd: join(home, PRODUCT.paseoWorktreeRoot, 'ef56ab78', 'cm-a'),
    },
  ]);
  expect(paseoWorktreesRel(run(listed), home, '')).toBe(
    join(PRODUCT.paseoWorktreeRoot, 'ef56ab78'),
  );
  expect(calls.at(-1)).toEqual([
    'paseo',
    'workspace',
    'ls',
    '--json',
    '--background',
  ]);
  const none = join(PRODUCT.paseoWorktreeRoot, '.unresolved');
  expect(paseoWorktreesRel(run('[]'), home, '')).toBe(none);
  expect(paseoWorktreesRel(run('not json'), home, '')).toBe(none);
  expect(paseoWorktreesRel(run(listed, 1), home, '')).toBe(none);
});

test('a review workspace with no Paseo project to open in is not created', () => {
  const root = testTempDir('local-settings-open-');
  const calls: string[][] = [];
  const run = (projects: unknown) => (command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (args[0] === 'workspace' && args[1] === 'ls')
      return { code: 0, stdout: '[]', stderr: '' };
    if (args[0] === 'project')
      return { code: 0, stdout: JSON.stringify(projects), stderr: '' };
    return {
      code: 0,
      stdout: JSON.stringify({ workspaceId: 'wks_1', cwd: args[5] }),
      stderr: '',
    };
  };
  const cwd = join(root, 'review');
  expect(
    openWorkspace(
      { run: run([{ projectId: 'prj_0123456789abcdef', path: root }]) },
      cwd,
      'G6 review',
      '',
    ),
  ).toBeUndefined();
  expect(calls.some((call) => call[2] === 'create')).toBe(false);
  // The same start with a configured ID creates it in that project.
  expect(
    openWorkspace({ run: run([]) }, cwd, 'G6 review', 'prj_0123456789abcdef'),
  ).toBe('wks_1');
  expect(calls.find((call) => call[2] === 'create')).toContain(
    'prj_0123456789abcdef',
  );
});

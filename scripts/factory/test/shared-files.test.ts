// The files a session shares with the factory outside its worktree
// (docs/plans/remote-runtime.md, "Shared files"): what a builder's spec
// declares, where its prompt names them on its host, and what a spec or a
// record may declare.
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { GATES, TASK_PROJECT } from '../project.ts';
import { sessionSpec } from '../recycle.ts';
import { realRunner } from '../runner.ts';
import {
  LOCAL_PATHS,
  RuntimeError,
  type HostPaths,
  type SharedFile,
} from '../runtime/runtime.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import {
  hostPaths,
  hostSharedPath,
  RELEASE_ROOT,
  sharedFilesRefusal,
} from '../runtime/standalone/shared-files.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { MODEL_ENTRIES } from '../model-routes.ts';

const PROGRAM = '/installation/program';
const HOST = { home: '/runner/home', release: '/runner/release' };
const remote: HostPaths = hostPaths(HOST.home, HOST.release);

const builderSpec = (task: Parameters<typeof sessionSpec>[9]) =>
  sessionSpec(
    'backend-a',
    PROGRAM,
    'SHOP backend-a #7',
    undefined,
    '/worktree',
    '/scratch/root',
    MODEL_ENTRIES.opus,
    false,
    false,
    task,
  );

describe('the files a builder shares with the factory', () => {
  test("a builder's spec declares its slot's handover, a stopped session's saved handover and a bundle's members file", () => {
    const handover = `${PROGRAM}/handover/backend-a.md`;
    expect(builderSpec({ issue: '7' }).files).toEqual([
      { path: handover, direction: 'both' },
    ]);
    expect(
      builderSpec({
        issue: '7',
        resumed: {
          pull: 'pr:9',
          savedHandover: '/installation/task-handovers/a.md',
        },
      }).files,
    ).toEqual([
      { path: handover, direction: 'both' },
      { path: '/installation/task-handovers/a.md', direction: 'in' },
    ]);
    expect(
      builderSpec({
        issue: '7',
        bundleContext: 'This is bundle #7.',
        bundleFile: '/scratch/root/bundle-7-x/members.json',
      }).files,
    ).toEqual([
      { path: handover, direction: 'both' },
      { path: '/scratch/root/bundle-7-x/members.json', direction: 'in' },
    ]);
    // A standing seat and the desk run only on the installation's own host.
    expect(sessionSpec(GATES[1], PROGRAM, 'G6')).not.toHaveProperty('files');
    expect(sessionSpec(TASK_PROJECT.desk, PROGRAM, 'Desk')).not.toHaveProperty(
      'files',
    );
  });

  test("a seat's second session declares only its own handover, and its prompt names no path of the other's", () => {
    const spec = sessionSpec(
      'backend-a-2',
      PROGRAM,
      'SHOP backend-a-2 #7',
      undefined,
      '/worktree',
      '/scratch/root',
      MODEL_ENTRIES.opus,
      false,
      false,
      { issue: '7', placement: { host: 'build-1', paths: remote } },
    );
    expect(spec.files).toEqual([
      { path: `${PROGRAM}/handover/backend-a-2.md`, direction: 'both' },
    ]);
    expect(spec.prompt).toContain(
      hostSharedPath(HOST.home, `${PROGRAM}/handover/backend-a-2.md`),
    );
    expect(spec.prompt).not.toContain('handover/backend-a.md');
    expect(spec.prompt).toContain("handover (the backend-a slot's)");
  });

  test('on the installation the prompt names every file where it is', () => {
    const spec = builderSpec({
      issue: '7',
      resumed: {
        pull: 'pr:9',
        savedHandover: '/installation/task-handovers/a.md',
      },
    });
    expect(spec).not.toHaveProperty('host');
    for (const { path } of spec.files!) expect(spec.prompt).toContain(path);
    expect(spec.prompt).toContain(TASK_PROJECT.factoryNotes);
  });

  test('on a remote host the prompt names the paths the session opens there, and none of the installation', () => {
    const placement = { host: 'build-1', paths: remote };
    const resumed = builderSpec({
      issue: '7',
      resumed: {
        pull: 'pr:9',
        savedHandover: '/installation/task-handovers/a.md',
      },
      placement,
    });
    const bundle = builderSpec({
      issue: '7',
      bundleContext: 'This is bundle #7.',
      bundleFile: '/scratch/root/bundle-7-x/members.json',
      placement,
    });
    for (const spec of [resumed, bundle]) {
      expect(spec.host).toBe('build-1');
      // Every installation path it names is inside the host's copy of it.
      const bare = (path: string) =>
        spec.prompt.split(path).length -
        spec.prompt.split(hostSharedPath(HOST.home, path)).length;
      for (const { path } of spec.files!) {
        expect(spec.prompt).toContain(hostSharedPath(HOST.home, path));
        expect(bare(path)).toBe(0);
      }
      expect(bare(PROGRAM)).toBe(0);
      expect(spec.prompt).not.toContain(RELEASE_ROOT);
      expect(spec.prompt).toContain(
        join(HOST.release, 'docs', 'notes', 'README.md'),
      );
    }
    expect(bundle.prompt).toContain(
      `Read the member issue JSON at ${JSON.stringify(hostSharedPath(HOST.home, '/scratch/root/bundle-7-x/members.json'))}.`,
    );
  });

  test("a host's paths: a shared file under its runner home's shared/, the app release's documents in its own release", () => {
    expect(remote.file('/a/b.md')).toBe(hostSharedPath(HOST.home, '/a/b.md'));
    expect(remote.file(join(RELEASE_ROOT, 'docs/notes/README.md'))).toBe(
      '/runner/release/docs/notes/README.md',
    );
    // A sibling folder whose name starts like the release's is not in it.
    expect(remote.file(`${RELEASE_ROOT}-other/x.md`)).toBe(
      hostSharedPath(HOST.home, `${RELEASE_ROOT}-other/x.md`),
    );
    expect(LOCAL_PATHS.file('/a/b.md')).toBe('/a/b.md');
  });
});

describe('what a spec or a record may declare', () => {
  test.each<[unknown, string | null]>([
    [undefined, null],
    [[], null],
    [
      [
        { path: '/a/b.md', direction: 'both' },
        { path: '/c', direction: 'in' },
      ],
      null,
    ],
    ['/a/b.md', 'files must be a list'],
    [
      [{ path: 'a/b.md', direction: 'in' }],
      'a shared file needs an absolute, normal path: "a/b.md"',
    ],
    [
      [{ path: '/a/../b.md', direction: 'in' }],
      'a shared file needs an absolute, normal path: "/a/../b.md"',
    ],
    [
      [{ path: '/a/', direction: 'in' }],
      'a shared file needs an absolute, normal path: "/a/"',
    ],
    [
      [{ path: '/a', direction: 'out' }],
      'shared file /a: direction is in or both',
    ],
    [
      [{ path: '/a', direction: 'in', text: 'x' }],
      'a shared file is a path and a direction',
    ],
    [
      [
        { path: '/a', direction: 'in' },
        { path: '/a', direction: 'both' },
      ],
      'shared file /a is declared twice',
    ],
  ])('%j: %s', (files, refusal) => {
    expect(sharedFilesRefusal(files)).toBe(refusal);
  });

  test('the standalone runtime refuses a start that declares a file it cannot share, and a record that does is unreadable', () => {
    const root = realpathSync(testTempDir('shared-spec-'));
    const home = join(root, 'home');
    const work = join(root, 'work');
    mkdirSync(home);
    mkdirSync(work);
    const runtime = createStandaloneRuntime({ home, run: realRunner, env: {} });
    const spec = {
      role: 'builder',
      entry: MODEL_ENTRIES.opus,
      workspace: work,
      prompt: 'work',
    };
    const files: SharedFile[] = [{ path: 'relative.md', direction: 'both' }];
    expect(() => runtime.start({ ...spec, files })).toThrow(RuntimeError);
    expect(() => runtime.start({ ...spec, files })).toThrow(
      'a shared file needs an absolute, normal path: "relative.md"',
    );
    const id = runtime.start({
      ...spec,
      files: [{ path: join(root, 'handover.md'), direction: 'both' }],
    }).id!;
    const store = createSessionStore({ home, env: {} });
    expect(store.read(id).files).toEqual([
      { path: join(root, 'handover.md'), direction: 'both' },
    ]);
    const other = randomUUID();
    writeFileSync(
      join(home, 'sessions', `${other}.json`),
      JSON.stringify({
        ...store.read(id),
        id: other,
        files: [{ path: 'relative.md', direction: 'both' }],
      }),
    );
    expect(() => store.read(other)).toThrow('is not a readable record');
  });

  test("a host's paths come from its runner, and an unlisted host has none", () => {
    const root = realpathSync(testTempDir('shared-paths-'));
    const runtime = createStandaloneRuntime({
      home: root,
      run: realRunner,
      env: {},
      remoteCall: () => () => ({ version: 1, home: '/runner/home' }),
    });
    expect(runtime.paths!('local')).toBe(LOCAL_PATHS);
    expect(() => runtime.paths!('build-1')).toThrow(
      'no host "build-1" is listed in installation-settings.json',
    );
  });
});

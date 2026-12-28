import {
  defaultProjectYaml,
  exposeGit,
  fixtureGit,
  writeProjectYaml,
} from './project-fixture.ts';
// Real folders in a temporary tree: the scratch root is made with its marker
// and trusted only while it is exactly that.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import {
  sharedScratchRoot,
  defaultScratchRoot,
  ensureScratchRoot,
  MARKER,
  MARKER_TEXT,
  rootFault,
  scratchRootLines,
  SHARED,
} from '../scratch.ts';
import { FACTORY_PATHS } from '../project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';

const oldRoot = '.cache/shop-scratch';
const oldMarker = '.shop-factory-scratch-root';
const uid = process.getuid!();
const legacyMarkerText =
  'Acme Shop factory scratch root.\n' +
  'The scratch sweep deletes unused folders directly inside this one, and nothing outside it. Remove this file and the sweep refuses to look here.\n';

function setup() {
  const base = realpathSync(testTempDir('scratch-'));
  const home = join(base, 'home');
  mkdirSync(home);
  return {
    base,
    home,
    check: { uid, home },
    root: defaultScratchRoot(home),
  };
}

describe('the factory scratch root', () => {
  test('the default is in the user’s own cache folder, never a shared temp folder', () => {
    expect(defaultScratchRoot('/fixture/alex')).toBe(
      join('/fixture/alex', FACTORY_PATHS.scratch),
    );
  });

  test('it is made with a marker and mode 0700, and made again as it is', () => {
    const t = setup();
    expect(ensureScratchRoot(t.root, t.check)).toEqual({ root: t.root });
    expect(readFileSync(join(t.root, MARKER), 'utf8')).toBe(MARKER_TEXT);
    expect(readdirSync(t.root)).toEqual([MARKER]);
    expect((lstatSync(t.root).mode & 0o777).toString(8)).toBe('700');
    writeFileSync(join(t.root, 'work'), 'x');
    expect(ensureScratchRoot(t.root, t.check)).toEqual({ root: t.root });
    expect(readdirSync(t.root).sort()).toEqual([MARKER, 'work'].sort());
    expect(rootFault(t.root, t.check)).toBeNull();
  });

  test('accepts a non-empty root with the original factory marker', () => {
    const t = setup();
    const legacyRoot = join(t.home, oldRoot);
    mkdirSync(legacyRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(legacyRoot, oldMarker), legacyMarkerText);
    writeFileSync(join(legacyRoot, 'existing-work'), 'keep');
    expect(rootFault(legacyRoot, t.check)).toBeNull();
    expect(ensureScratchRoot(legacyRoot, t.check)).toEqual({
      root: legacyRoot,
    });
    expect(readdirSync(legacyRoot).sort()).toEqual(
      [oldMarker, 'existing-work'].sort(),
    );
  });

  test('accepts each listed earlier root with its own marker only', () => {
    const t = setup();
    const older = join(t.home, '.cache/shop-older');
    mkdirSync(older, { recursive: true, mode: 0o700 });
    writeFileSync(join(older, '.shop-older-scratch-root'), MARKER_TEXT);
    expect(rootFault(older, t.check)).toBeNull();
    rmSync(join(older, '.shop-older-scratch-root'));
    // The marker of the other listed root does not count here.
    writeFileSync(join(older, oldMarker), MARKER_TEXT);
    expect(rootFault(older, t.check)).toBe(
      'the scratch root has no marker file',
    );
  });

  test.each([
    legacyMarkerText.replace('Acme Shop', ''),
    legacyMarkerText.replace('Acme Shop', 'Acme\nShop'),
    legacyMarkerText.replace('unused folders', 'all folders'),
    `${legacyMarkerText}\n`,
  ])('rejects an altered legacy marker (%j)', (text) => {
    const t = setup();
    mkdirSync(t.root, { recursive: true, mode: 0o700 });
    writeFileSync(join(t.root, MARKER), text);
    expect(rootFault(t.root, t.check)).toBe(
      'the scratch root’s marker is not the factory’s',
    );
  });

  test.each(['wrong text', 'symlink'] as const)(
    'rejects a %s marker under either accepted name',
    (kind) => {
      const t = setup();
      const root = join(t.home, oldRoot);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const original = join(root, oldMarker);
      const current = join(root, MARKER);
      const external = join(t.home, 'outside-marker');
      writeFileSync(external, MARKER_TEXT);

      const tamper = (path: string) =>
        kind === 'symlink'
          ? symlinkSync(external, path)
          : writeFileSync(path, 'wrong');
      const reason =
        kind === 'symlink'
          ? 'the scratch root has no marker file of its own'
          : 'the scratch root’s marker is not the factory’s';

      tamper(original);
      expect(rootFault(root, t.check)).toBe(reason);
      rmSync(original);
      writeFileSync(original, MARKER_TEXT);
      tamper(current);
      expect(rootFault(root, t.check)).toBe(reason);
    },
  );

  test('a root that is not there is missing, not a fault of the sweep', () => {
    const t = setup();
    expect(rootFault(t.root, t.check)).toBe('missing');
  });

  test('an empty folder gets a marker, a folder with things in it never does', () => {
    const t = setup();
    mkdirSync(t.root, { recursive: true, mode: 0o700 });
    expect(ensureScratchRoot(t.root, t.check)).toEqual({ root: t.root });
    const full = join(t.home, 'full');
    mkdirSync(full, { mode: 0o700 });
    writeFileSync(join(full, 'mine.txt'), 'x');
    expect(ensureScratchRoot(full, t.check)).toEqual({
      refused: 'the folder is not empty and has no marker file',
    });
    expect(existsSync(join(full, MARKER))).toBe(false);
    expect(rootFault(full, t.check)).toBe(
      'the scratch root has no marker file',
    );
  });

  test('a link, a loose mode, a wrong marker and a folder of another user are refused', () => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    const link = join(t.home, 'link');
    symlinkSync(t.root, link);
    expect(rootFault(link, t.check)).toBe('the scratch root is a link');
    expect(ensureScratchRoot(link, t.check)).toEqual({
      refused: 'the scratch root is a link',
    });
    chmodSync(t.root, 0o777);
    expect(rootFault(t.root, t.check)).toBe(
      'the scratch root can be written by others',
    );
    chmodSync(t.root, 0o700);
    writeFileSync(join(t.root, MARKER), 'something else\n');
    expect(rootFault(t.root, t.check)).toBe(
      'the scratch root’s marker is not the factory’s',
    );
    writeFileSync(join(t.root, MARKER), MARKER_TEXT);
    expect(rootFault(t.root, { uid: uid + 1, home: t.home })).toBe(
      'the scratch root is not this user’s',
    );
  });

  test('a marker that is a link is refused', () => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    const copy = join(t.home, 'marker-copy');
    writeFileSync(copy, MARKER_TEXT);
    rmSync(join(t.root, MARKER));
    symlinkSync(copy, join(t.root, MARKER));
    expect(rootFault(t.root, t.check)).toBe(
      'the scratch root has no marker file of its own',
    );
  });

  test.each(['/', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'])(
    'the shared folder %s is never a scratch root, even with a marker',
    (shared) => {
      const t = setup();
      // The marker cannot be written there by a test; the path check comes first.
      expect(rootFault(shared, t.check)).not.toBeNull();
      expect(rootFault(shared, t.check)).not.toBe('missing');
      expect(ensureScratchRoot(shared, t.check)).toHaveProperty('refused');
    },
  );

  test('the home folder is never a scratch root, even with a marker, nor a path that is not normal', () => {
    const t = setup();
    writeFileSync(join(t.home, MARKER), MARKER_TEXT);
    expect(rootFault(t.home, t.check)).toBe(
      'the scratch root is a shared or home folder',
    );
    expect(rootFault(`${t.root}/`, t.check)).toBe(
      'the scratch root is not a normal absolute path',
    );
    expect(rootFault(`${t.home}/a/../b`, t.check)).toBe(
      'the scratch root is not a normal absolute path',
    );
    expect(rootFault('relative/root', t.check)).toBe(
      'the scratch root is not a normal absolute path',
    );
  });

  describe('a marker does not make these a root', () => {
    const marked = (path: string) => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      writeFileSync(join(path, MARKER), MARKER_TEXT);
      return path;
    };

    test('the list of shared folders is the five the owner’s ruling names', () => {
      expect([...SHARED]).toEqual([
        '/',
        '/tmp',
        '/private/tmp',
        '/var/tmp',
        '/private/var/tmp',
      ]);
    });

    test('a shared folder with a marker is refused, each of the listed ones', () => {
      const t = setup();
      const folder = marked(join(t.base, 'shared'));
      expect(rootFault(folder, t.check)).toBeNull();
      for (const path of SHARED)
        expect(rootFault(folder, { ...t.check, shared: [path, folder] })).toBe(
          'the scratch root is a shared or home folder',
        );
      expect(rootFault(folder, { ...t.check, shared: [] })).toBeNull();
    });

    test('a forbidden folder that does not exist is refused, not missing, and is never made', () => {
      const t = setup();
      const nowhere = join(t.home, 'nowhere');
      const check = { ...t.check, shared: [nowhere] };
      expect(rootFault(nowhere, check)).toBe(
        'the scratch root is a shared or home folder',
      );
      expect(ensureScratchRoot(nowhere, check)).toEqual({
        refused: 'the scratch root is a shared or home folder',
      });
      expect(existsSync(nowhere)).toBe(false);
    });

    test('a folder above the home folder, with a marker, is refused', () => {
      const t = setup();
      marked(t.base);
      expect(rootFault(t.base, t.check)).toBe(
        'the scratch root is a shared or home folder',
      );
    });

    test('a folder with a git checkout, with a marker, is refused', () => {
      const t = setup();
      const folder = marked(join(t.base, 'clone'));
      mkdirSync(join(folder, '.git'));
      expect(rootFault(folder, t.check)).toBe(
        'the scratch root holds a git checkout',
      );
    });

    test('a folder that holds this repo, or lies inside it, with a marker, is refused', () => {
      const t = setup();
      const folder = marked(join(t.base, 'root'));
      const inside = join(folder, 'work', 'repo');
      mkdirSync(inside, { recursive: true });
      expect(rootFault(folder, { ...t.check, repo: inside })).toBe(
        'the scratch root holds or is inside the factory’s checkout',
      );
      expect(
        rootFault(folder, { ...t.check, repo: join(t.base, 'elsewhere') }),
      ).toBeNull();
      const repo = join(t.base, 'repo');
      mkdirSync(repo);
      expect(
        rootFault(marked(join(repo, 'scratch')), { ...t.check, repo }),
      ).toBe('the scratch root holds or is inside the factory’s checkout');
    });
  });
});

// The lead, 2026-12-07: recycle started sessions without FACTORY_SCRATCH for seven
// hours over a stray repository and only its log said so.
describe('the watcher’s line for a root recycle would refuse', () => {
  const line = (word: string) =>
    `ACTION scratch-root-refused factory:scratch ${word} 0`;

  /** A made root, then one thing wrong with it. */
  const broken: [string, (root: string) => void, string][] = [
    [
      'a stray repository',
      (root) => mkdirSync(join(root, '.git')),
      'holds-a-git-checkout',
    ],
    [
      'a loose mode',
      (root) => chmodSync(root, 0o722),
      'can-be-written-by-others',
    ],
    [
      'things in it and no marker',
      (root) => {
        rmSync(join(root, MARKER));
        writeFileSync(join(root, 'work'), 'x');
      },
      'folder-is-not-empty-and-has-no-marker-file',
    ],
    [
      'a link in its place',
      (root) => {
        rmSync(root, { recursive: true });
        symlinkSync(tmpdir(), root);
      },
      'is-a-link',
    ],
  ];

  test.each(broken)('%s is said, as recycle refuses it', (_, spoil, word) => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    spoil(t.root);
    expect(scratchRootLines(t.root, t.check)).toEqual([line(word)]);
    expect(ensureScratchRoot(t.root, t.check)).toHaveProperty('refused');
  });

  test('a root that recycle would use or make says nothing, and nothing is made', () => {
    const t = setup();
    expect(scratchRootLines(t.root, t.check)).toEqual([]);
    expect(existsSync(t.root)).toBe(false);
    mkdirSync(t.root, { recursive: true, mode: 0o700 });
    expect(scratchRootLines(t.root, t.check)).toEqual([]);
    expect(readdirSync(t.root)).toEqual([]);
    ensureScratchRoot(t.root, t.check);
    writeFileSync(join(t.root, 'work'), 'x');
    expect(scratchRootLines(t.root, t.check)).toEqual([]);
  });

  test('a reason with punctuation is cleaned to a single state word', () => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    expect(
      scratchRootLines(t.root, { ...t.check, uid: t.check.uid + 1 }),
    ).toEqual([line('is-not-this-user-s')]);
  });

  const runWatch = (
    t: ReturnType<typeof setup>,
    args: string[],
    extraEnv: Record<string, string> = {},
  ) =>
    String(
      execFileSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          fileURLToPath(new URL('../factory.ts', import.meta.url)),
          'watch',
          ...args,
        ],
        {
          // PATH provides local Git for configuration and no remote probes.
          env: {
            PATH: exposeGit(testTempDir('watch-tools-')),
            HOME: t.home,
            FACTORY_HOME: join(t.base, 'factory'),
            FACTORY_MERGE_DIR: join(t.base, 'merge'),
            FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
            ...extraEnv,
          },
        },
      ),
    );

  test.each(['new', 'legacy'] as const)(
    'two projects share a %s marker',
    (kind) => {
      const t = setup();
      const secondProject = exampleProjectCheckout(join(t.base, 'blog'));
      writeProjectYaml(
        secondProject,
        defaultProjectYaml().replace('name: Acme Shop', 'name: Acme Blog'),
      );
      fixtureGit(secondProject, 'commit', '-am', 'Name the second project');
      fixtureGit(
        secondProject,
        'update-ref',
        'refs/remotes/origin/main',
        'HEAD',
      );
      const marker = join(t.root, MARKER);
      if (kind === 'legacy') {
        mkdirSync(t.root, { recursive: true, mode: 0o700 });
        writeFileSync(marker, legacyMarkerText);
      }
      expect(ensureScratchRoot(t.root, t.check)).toEqual({ root: t.root });
      const before = readFileSync(marker, 'utf8');
      expect(before).toBe(kind === 'legacy' ? legacyMarkerText : MARKER_TEXT);
      if (kind === 'new')
        expect(before.split('\n')[0]).toBe('Crewmill scratch root.');
      expect(
        runWatch(t, ['--all'], { FACTORY_PRODUCT_DIR: secondProject }),
      ).toBe('OK\n');
      expect(readFileSync(marker, 'utf8')).toBe(before);
    },
  );

  test('the watch job’s command prints it, for the root recycle takes', () => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    mkdirSync(join(t.root, '.git'));
    // As launchd runs it: no FACTORY_SCRATCH, so the default root under HOME.
    expect(runWatch(t, ['--push', '--only', 'routed'])).toBe(
      `${line('holds-a-git-checkout')}\n`,
    );
  }, 30_000);

  test('watch --all prints the scratch-root line, and respects FACTORY_SCRATCH', () => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    mkdirSync(join(t.root, '.git'));
    expect(runWatch(t, ['--all'])).toBe(`${line('holds-a-git-checkout')}\n`);

    // A clean FACTORY_SCRATCH overrides the spoiled default root under HOME.
    const clean = join(t.base, 'clean-scratch');
    ensureScratchRoot(clean, t.check);
    expect(runWatch(t, ['--all'], { FACTORY_SCRATCH: clean })).toBe('OK\n');
    expect(sharedScratchRoot('', clean)).toBe(clean);
    const privateSeat = join(clean, 'session-watch');
    mkdirSync(privateSeat, { mode: 0o700 });
    writeFileSync(join(privateSeat, '.factory-session'), 'session-watch');
    expect(runWatch(t, ['--all'], { FACTORY_SCRATCH: privateSeat })).toBe(
      'OK\n',
    );
    expect(
      runWatch(t, ['--push', '--only', 'routed'], { FACTORY_SCRATCH: clean }),
    ).toBe('');

    // A spoiled FACTORY_SCRATCH is reported even when the default root is absent.
    const t2 = setup();
    const custom = join(t2.base, 'custom-scratch');
    ensureScratchRoot(custom, t2.check);
    chmodSync(custom, 0o722);
    expect(runWatch(t2, ['--all'], { FACTORY_SCRATCH: custom })).toBe(
      `${line('can-be-written-by-others')}\n`,
    );
    expect(
      runWatch(t2, ['--push', '--only', 'routed'], { FACTORY_SCRATCH: custom }),
    ).toBe(`${line('can-be-written-by-others')}\n`);
  }, 30_000);
});

// Start the job commands with a real private root. Stop at their first
// installation lookup, before dispatch, Git or host inspection can begin.
test.each([
  ['contract-runs', () => import('../commands/contract-runs.ts')],
  ['recycle', () => import('../commands/recycle.ts')],
  ['reviews', () => import('../commands/reviews.ts')],
  ['sweep', () => import('../commands/sweep.ts')],
  ['workspace-sweep', () => import('../commands/workspace-sweep.ts')],
])(
  '%s uses the installation root from a private session',
  async (_name, load) => {
    const t = setup();
    ensureScratchRoot(t.root, t.check);
    const child = join(t.root, 'session-seat');
    mkdirSync(child, { mode: 0o700 });
    writeFileSync(join(child, '.factory-session'), 'session-seat');
    const scratch = await import('../scratch.ts');
    const stop = Error('shared path reached');
    try {
      vi.stubEnv('FACTORY_SCRATCH', child);
      vi.stubEnv('FACTORY_HOME', t.home);
      vi.stubEnv('FACTORY_DATA', t.home);
      vi.stubEnv('FACTORY_RECYCLE', 'off');
      vi.stubEnv('FACTORY_SWEEP', 'off');
      vi.stubEnv('FACTORY_WORKSPACE_SWEEP', 'dry');
      const observed: string[] = [];
      const resolve = sharedScratchRoot;
      vi.spyOn(scratch, 'sharedScratchRoot').mockImplementation((...args) => {
        observed.push(resolve(...args));
        throw stop;
      });
      if (_name === 'reviews') {
        const watchdog = await import('../pass-watchdog.ts');
        const boundary = await import('../repository-boundary.ts');
        vi.stubEnv('FACTORY_RECYCLE', 'on');
        vi.stubEnv(watchdog.PASS_STEP_FD, '1');
        vi.spyOn(boundary, 'requireVerifiedRepository').mockImplementation(
          () => {},
        );
        vi.spyOn(watchdog, 'passSteps').mockReturnValue(watchdog.untimedSteps);
      }
      if (_name === 'contract-runs') {
        const project = await import('../project.ts');
        vi.doMock('../project.ts', () => ({
          ...project,
          PRODUCT: { ...project.PRODUCT, repo: project.FACTORY.repo },
        }));
      }
      const command = (await load()).default;
      await expect(command.run([])).rejects.toBe(stop);
      expect(observed).toEqual([t.root]);
    } finally {
      vi.doUnmock('../project.ts');
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  },
);

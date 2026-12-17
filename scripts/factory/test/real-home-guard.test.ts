import { FACTORY_PATHS, PRODUCT } from '../project.ts';
import { exposeGit } from './project-fixture.ts';
// Incident 2026-12-06 08:29Z: a G5 mutant that dropped the `--delete` check of
// `crewmill sweep legacy-pass` met the CLI tests of #2156, which spawned the
// CLI with only PATH. With no HOME the child fell back to the passwd entry,
// the REAL home, and ran the one-time pass on the real factory home and the
// real /private/tmp: 40 folders deleted, the done file written. These tests pin
// the two guards that stop a repeat: factory paths refuse the real home when
// VITEST is set, and the legacy pass never runs from a test.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { FACTORY_HOME } from '../project-bootstrap.ts';
import { legacyInstallation } from '../legacy-installation.ts';
import { factoryPaths, refuseRealFactoryHome, sameFolder } from '../log.ts';
import { withLock } from '../lock.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const realHome = join(userInfo().homedir, '.local', 'share', 'old-factory');
const throwaway = () => realpathSync(testTempDir('real-home-guard-'));

describe('the home of a named installation under a test', () => {
  const named = join(userInfo().homedir, '.local', 'share', 'crewmill-demo');
  test('is the real factory home too, however it is reached', () => {
    expect(() => factoryPaths({ VITEST: 'true', FACTORY_HOME: named })).toThrow(
      /real factory home/,
    );
    expect(() =>
      refuseRealFactoryHome(join(named, 'projects', 'x'), {}),
    ).toThrow(/real factory home/);
    const link = join(throwaway(), 'link');
    symlinkSync(named, link);
    expect(() => refuseRealFactoryHome(join(link, 'new'), {})).toThrow(
      /real factory home/,
    );
  });

  test('an installed factory remains protected without its compatibility declaration', () => {
    const home = throwaway();
    const installed = join(home, '.local', 'share', 'unnamed-installation');
    const app = join(installed, 'app', 'scripts', 'factory');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'factory.ts'), '');
    vi.stubEnv('HOME', home);
    try {
      expect(() =>
        refuseRealFactoryHome(join(installed, 'events.jsonl'), {}),
      ).toThrow(/real factory home/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('another folder under .local/share is not guarded', () => {
    expect(() =>
      refuseRealFactoryHome(
        join(userInfo().homedir, '.local', 'share', 'other'),
        {},
      ),
    ).not.toThrow();
  });
});

describe('factory paths under a test', () => {
  test('refuse the real factory home when VITEST is set and nothing moves it', () => {
    expect(() => factoryPaths({ VITEST: 'true' })).toThrow(/real factory home/);
    expect(() => factoryPaths({ VITEST: '1', HOME: homedir() })).toThrow(
      /real factory home/,
    );
  });

  test('refuse the real factory home even when FACTORY_HOME names it', () => {
    expect(() =>
      factoryPaths({ VITEST: 'true', FACTORY_HOME: realHome }),
    ).toThrow(/real factory home/);
    expect(() =>
      factoryPaths({ VITEST: 'true', FACTORY_HOME: `${realHome}/` }),
    ).toThrow(/real factory home/);
  });

  test('refuse a link to the real factory home', () => {
    // A throwaway name that resolves to the real home is the real home.
    const base = throwaway();
    const link = join(base, 'looks-harmless');
    spawnSync('ln', ['-s', realHome, link]);
    expect(() => factoryPaths({ VITEST: 'true', FACTORY_HOME: link })).toThrow(
      /real factory home/,
    );
  });

  test('a link counts as its target even when the target is missing (a runner has no real home yet)', () => {
    const base = throwaway();
    const missing = join(base, 'not-made-yet', 'factory');
    const link = join(base, 'link');
    spawnSync('ln', ['-s', missing, link]);
    expect(sameFolder(link, missing)).toBe(true);
    expect(sameFolder(link, join(base, 'other'))).toBe(false);
  });

  test('allow a throwaway factory home, and a throwaway HOME, under a test', () => {
    const base = throwaway();
    expect(
      factoryPaths({ VITEST: 'true', FACTORY_HOME: join(base, 'f') }).root,
    ).toBe(join(base, 'f'));
    expect(factoryPaths({ VITEST: 'true', HOME: base }).root).toBe(
      join(base, FACTORY_PATHS.home),
    );
  });

  test('refuse the real factory home inside Vitest even when the passed env omits VITEST', () => {
    // Incident 2026-12-10: a test passed { FACTORY_DATA: dir } (wrong var,
    // no VITEST key on the passed object), falling back to real home.
    expect(() => factoryPaths({})).toThrow(/real factory home/);
    expect(() =>
      factoryPaths({ FACTORY_DATA: join(throwaway(), 'ignored') }),
    ).toThrow(/real factory home/);
    expect(() => factoryPaths({ HOME: undefined })).toThrow(
      /real factory home/,
    );
    expect(() => factoryPaths({ FACTORY_HOME: realHome })).toThrow(
      /real factory home/,
    );
    expect(() =>
      factoryPaths({ FACTORY_HOME: join(realHome, 'nested') }),
    ).toThrow(/real factory home/);
  });

  test('refuse a missing child under a symlinked ancestor pointing to the real factory home (R3)', () => {
    const base = throwaway();
    const link = join(base, 'link-to-real');
    spawnSync('ln', ['-s', realHome, link]);
    expect(() =>
      factoryPaths({
        VITEST: 'true',
        FACTORY_HOME: join(link, 'new-subdir', 'leaf'),
      }),
    ).toThrow(/real factory home/);
    expect(() =>
      refuseRealFactoryHome(join(link, 'nested', 'events.jsonl')),
    ).toThrow(/real factory home/);
  });

  test('refuse writes via ensureRoot, writeLocked, appendLines, writeSnapshot, and record with split Paths under throwaway HOME (R1, R2)', () => {
    // R1: run mutating entrypoints ONLY in a child whose $HOME is throwaway
    // (realHomes() includes $HOME, so $HOME/.local/share/old-factory is
    // enforced as a real factory home while even a mutated guard can never touch
    // the real passwdHome() folder).
    const fakeHome = throwaway();
    const guarded = join(fakeHome, '.local', 'share', 'old-factory');
    mkdirSync(guarded, { recursive: true });
    const safeRoot = join(throwaway(), 'safe-root');
    mkdirSync(safeRoot, { recursive: true });
    const logUrl = new URL('../log.ts', import.meta.url).href;
    const stateUrl = new URL('../state.ts', import.meta.url).href;
    const script = `
      import { join } from 'node:path';
      import { appendLines, ensureRoot, writeLocked } from ${JSON.stringify(logUrl)};
      import { record, writeSnapshot } from ${JSON.stringify(stateUrl)};
      const guarded = ${JSON.stringify(guarded)};
      const safe = ${JSON.stringify(safeRoot)};
      const checks = [
        ['ensureRoot(root)', () => ensureRoot({
          root: guarded,
          log: join(safe, 'events.jsonl'),
          lock: join(safe, 'events.lock'),
          state: join(safe, 'state.json'),
        })],
        ['writeLocked(log)', () => writeLocked({
          root: safe,
          log: join(guarded, 'events.jsonl'),
          lock: join(safe, 'events.lock'),
          state: join(safe, 'state.json'),
        }, ['{"v":1}'])],
        ['appendLines(lock)', () => appendLines({
          root: safe,
          log: join(safe, 'events.jsonl'),
          lock: join(guarded, 'events.lock'),
          state: join(safe, 'state.json'),
        }, ['{"v":1}'])],
        ['writeSnapshot(state)', () => writeSnapshot({
          root: safe,
          log: join(safe, 'events.jsonl'),
          lock: join(safe, 'events.lock'),
          state: join(guarded, 'state.json'),
        })],
        ['record(lock)', () => record({
          root: safe,
          log: join(safe, 'events.jsonl'),
          lock: join(guarded, 'events.lock'),
          state: join(safe, 'state.json'),
        }, () => ({ skip: 'noop' }))],
      ];
      const failures = [];
      for (const [name, fn] of checks) {
        try {
          fn();
          failures.push(name + ': did not throw');
        } catch (err) {
          if (!/real factory home/.test(String(err)))
            failures.push(name + ': wrong error: ' + String(err));
        }
      }
      if (failures.length) {
        console.error(failures.join('\\n'));
        process.exit(1);
      }
    `;
    const run = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '-e',
        script,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: fakeHome,
          VITEST: '1',
          FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
        },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(guarded, 'events.jsonl'))).toBe(false);
    expect(existsSync(join(guarded, 'events.lock'))).toBe(false);
    expect(existsSync(join(guarded, 'state.json'))).toBe(false);
    // Read-only refuseRealFactoryHome still covers passwdHome() descendants too.
    expect(() => refuseRealFactoryHome(join(realHome, 'sub', 'file'))).toThrow(
      /real factory home/,
    );
  });

  function nonTestFactoryRoot(env: Record<string, string>) {
    const logUrl = new URL('../log.ts', import.meta.url).href;
    const run = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '-e',
        `import { factoryPaths } from ${JSON.stringify(logUrl)}; console.log(factoryPaths().root);`,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
          ...env,
        },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    return run.stdout.trim();
  }

  test('outside a test the default is still the real home', () => {
    expect(nonTestFactoryRoot({})).toBe(
      join(userInfo().homedir, FACTORY_PATHS.home),
    );
  });

  test('outside a test a launchd job names the real home and gets it', () => {
    expect(nonTestFactoryRoot({ FACTORY_HOME: realHome })).toBe(realHome);
  });
});

/** The CLI as a child with exactly this environment; PATH holds local Git for configuration and a `paseo` that refuses session reads. */
function cli(args: string[], env: Record<string, string>) {
  const bin = exposeGit(throwaway());
  standIn(join(bin, 'paseo'), '#!/bin/sh\nexit 1\n');
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      fileURLToPath(new URL('../factory.ts', import.meta.url)),
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: bin,
        FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
        ...env,
      },
    },
  );
}

describe('the CLI under a test', () => {
  test('a child that carries VITEST and no HOME refuses the real home and makes nothing', () => {
    // The incident's shape: env without HOME, so os.homedir() is the passwd home.
    const run = cli(['sweep', 'legacy-list'], { VITEST: 'true' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/real factory home/);
    expect(run.stdout).toBe('');
  });

  test('the legacy pass is never run from a test, even on a throwaway home', () => {
    const home = throwaway();
    const run = cli(['sweep', 'legacy-pass', '--delete'], {
      VITEST: 'true',
      HOME: home,
      FACTORY_HOME: join(home, 'factory'),
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/legacy pass is never run from a test/);
    expect(existsSync(join(home, 'factory', 'legacy-pass.done'))).toBe(false);
  });

  test('the legacy pass refuses a child with a thin environment: no VITEST, no HOME, no agent session', () => {
    // Exactly the environment of the 2026-12-06 incident.
    const run = cli(['sweep', 'legacy-pass', '--delete'], {});
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/only from an agent session/);
  });

  test('the legacy pass refuses a child with a full environment under a test', () => {
    const run = cli(['sweep', 'legacy-pass', '--delete'], {
      PASEO_AGENT_ID: 'a'.repeat(8),
      VITEST: 'true',
    });
    expect(run.status).not.toBe(0);
    expect(`${run.stderr}`).toMatch(/real factory home|never run from a test/);
  });

  test('a test child never acts in the real scratch root (G6 N2)', () => {
    const home = throwaway();
    mkdirSync(join(home, 'factory'));
    for (const real of [userInfo().homedir]) {
      const run = cli(['sweep'], {
        VITEST: 'true',
        FACTORY_HOME: join(home, 'factory'),
        FACTORY_SWEEP: 'dry',
        FACTORY_SCRATCH: join(real, FACTORY_PATHS.scratch),
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toMatch(/real scratch root/);
    }
  });

  test('workspace-sweep under a test refuses the real scratch root, Paseo worktrees, product checkout and product repo', () => {
    const home = throwaway();
    mkdirSync(join(home, 'factory'));
    const real = userInfo().homedir;
    const baseEnv = {
      VITEST: 'true',
      HOME: home,
      FACTORY_HOME: join(home, 'factory'),
      FACTORY_WORKSPACE_SWEEP: 'dry',
      FACTORY_SCRATCH: join(home, 'scratch'),
      FACTORY_PASEO_WORKTREES: join(home, 'paseo-wt'),
      FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
      FACTORY_PRODUCT_CHECKOUT: join(home, 'product'),
      FACTORY_WORKSPACE_SWEEP_REPO: join(home, 'product-repo'),
    };
    const r1 = cli(['workspace-sweep'], {
      ...baseEnv,
      FACTORY_SCRATCH: join(real, FACTORY_PATHS.scratch),
    });
    expect(r1.status).toBe(2);
    expect(r1.stderr).toMatch(/real scratch root/);
    const r2 = cli(['workspace-sweep'], {
      ...baseEnv,
      FACTORY_PASEO_WORKTREES: join(real, PRODUCT.paseoWorktrees),
    });
    expect(r2.status).toBe(2);
    expect(r2.stderr).toMatch(/real Paseo worktrees root/);
    const r3 = cli(['workspace-sweep'], {
      ...baseEnv,
      FACTORY_PRODUCT_CHECKOUT: join(real, PRODUCT.checkout),
    });
    expect(r3.status).toBe(2);
    expect(r3.stderr).toMatch(/real product checkout/);
    const r4 = cli(['workspace-sweep'], {
      ...baseEnv,
      FACTORY_WORKSPACE_SWEEP_REPO: join(real, PRODUCT.checkout),
    });
    expect(r4.status).toBe(2);
    expect(r4.stderr).toMatch(/real product repository/);
    for (const factoryHome of [FACTORY_HOME, legacyInstallation()!.home]) {
      const result = cli(['workspace-sweep'], {
        ...baseEnv,
        FACTORY_WORKSPACE_SWEEP_REPO: join(real, factoryHome, 'product'),
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/real product repository/);
    }
  });

  test('workspace-sweep skips its pass while another pass holds the lock', () => {
    const home = throwaway();
    mkdirSync(join(home, 'factory'));
    const run = withLock(join(home, 'factory', 'workspace-sweep.lock'), () =>
      cli(['workspace-sweep'], {
        VITEST: 'true',
        HOME: home,
        FACTORY_HOME: join(home, 'factory'),
        FACTORY_WORKSPACE_SWEEP: 'dry',
        FACTORY_SCRATCH: join(home, 'scratch'),
        FACTORY_PASEO_WORKTREES: join(home, 'paseo-wt'),
        FACTORY_PRODUCT_CHECKOUT: join(home, 'product'),
        FACTORY_WORKSPACE_SWEEP_REPO: join(home, 'product-repo'),
      }),
    );
    expect(run.stdout).toMatch(
      /busy: another workspace sweep pass is running; skipped/,
    );
    expect(run.status).toBe(0);
  });

  test('the hourly sweep and the other verbs meet no refusal of the legacy pass: a launchd job has no PASEO_AGENT_ID and no VITEST', () => {
    const home = throwaway();
    mkdirSync(join(home, 'factory'));
    // The sweep job's own environment (sweep/install.sh), on a throwaway home.
    const run = cli(['sweep'], {
      FACTORY_HOME: join(home, 'factory'),
      FACTORY_SWEEP: 'dry',
      FACTORY_SCRATCH: join(home, 'scratch'),
    });
    expect(run.stderr).not.toMatch(/agent session|never run from a test/);
    expect(run.stderr).not.toMatch(/real factory home/);
  });

  test('the legacy list stays readable from a test on a throwaway home', () => {
    const home = throwaway();
    mkdirSync(join(home, 'factory'));
    const run = cli(['sweep', 'legacy-list'], {
      VITEST: 'true',
      HOME: home,
      FACTORY_HOME: join(home, 'factory'),
    });
    expect(run.stderr).not.toMatch(/never run from a test/);
    expect(run.stderr).not.toMatch(/real factory home/);
  });
});

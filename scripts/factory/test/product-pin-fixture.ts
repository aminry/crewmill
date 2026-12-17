import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, expect } from 'vitest';
import { defaultProjectYaml, writeProjectYaml } from './project-fixture.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

export const scripts = fileURLToPath(new URL('../..', import.meta.url));
const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
export const folder = () => {
  const made = realpathSync(testTempDir('shop-pin-'));
  scratch.push(made);
  return made;
};
export const stub = (bin: string, name: string, body: string) => {
  mkdirSync(bin, { recursive: true });
  standIn(join(bin, name), `#!/bin/sh\n${body}\n`);
};

/** A factory home installed by the real installers; the system tools are stand-ins. */
export function install(productSource?: string) {
  const root = folder();
  const bin = join(root, 'bin');
  for (const tool of ['plutil', 'paseo']) stub(bin, tool, 'exit 0');
  stub(bin, 'gh', 'echo success');
  stub(bin, 'launchctl', 'test "$1" != print');
  stub(bin, 'getconf', `echo ${root}/tmp/`);
  stub(
    bin,
    'pnpm',
    'test "$3" != install || ln -s "$FACTORY_TEST_FACTORY_MODULES" "$2/node_modules" 2>/dev/null || true',
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: join(root, 'home'),
    FACTORY_HOME: join(root, 'factory'),
    FACTORY_TEST_INSTALL_TRACE: join(root, 'install.trace'),
    FACTORY_TEST_FACTORY_MODULES: join(scripts, '../node_modules'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    // No background repacking while a clone copies the objects.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'maintenance.auto',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  mkdirSync(env.HOME);
  const origin = (name: string, fill: (work: string) => void) => {
    const work = join(root, `${name}-work`);
    mkdirSync(work);
    fill(work);
    git(work, 'init', '-q', '--initial-branch=main');
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', name);
    git(root, 'clone', '-q', '--bare', work, `${name}.git`);
    git(root, 'clone', '-q', `${name}.git`, name);
    return join(root, name);
  };
  const factory = origin('factory-source', (work) => {
    cpSync(join(scripts, '../package.json'), join(work, 'package.json'));
    writeFileSync(join(work, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    cpSync(scripts, join(work, 'scripts'), {
      recursive: true,
      filter: (path) => !path.includes('/test'),
    });
  });
  symlinkSync(env.FACTORY_TEST_FACTORY_MODULES, join(factory, 'node_modules'));
  const product = origin('product-source', (work) => {
    writeProjectYaml(work, defaultProjectYaml());
    if (productSource) {
      // The project's own fleet hook, and what it imports.
      cpSync(
        join(productSource, 'scripts/ops/fleet'),
        join(work, 'scripts/ops/fleet'),
        { recursive: true },
      );
      mkdirSync(join(work, 'scripts/ci'), { recursive: true });
      cpSync(
        join(productSource, 'scripts/ci/entry-point.mjs'),
        join(work, 'scripts/ci/entry-point.mjs'),
      );
      // Fleet recovery imports this module before the controller checks fleet.off.
      cpSync(
        join(productSource, 'scripts/ci/queue-cancellation.ts'),
        join(work, 'scripts/ci/queue-cancellation.ts'),
      );
    } else {
      // A stand-in for the declared fleet hook: like the real one, it does
      // nothing while the stop file exists.
      const hook = join(work, 'scripts/ops/fleet/tick.sh');
      mkdirSync(dirname(hook), { recursive: true });
      writeFileSync(
        hook,
        '#!/bin/sh\n[ ! -e "$FACTORY_HOME/fleet.off" ] || echo "fleet.off exists: nothing is done"\n',
        { mode: 0o755 },
      );
    }
    writeFileSync(join(work, 'package.json'), '{"type":"module"}\n');
  });
  const execute = (script: string, ...args: string[]) =>
    spawnSync('bash', [join(factory, script), ...args], {
      env: { ...env, FACTORY_PRODUCT_REPO: product },
      encoding: 'utf8',
      timeout: 20_000,
    });
  const run = (script: string, ...args: string[]) => {
    const result = execute(script, ...args);
    expect([script, result.status, result.stderr]).toEqual([
      script,
      0,
      expect.any(String),
    ]);
  };
  return { root, bin, env, execute, run, factory, git };
}

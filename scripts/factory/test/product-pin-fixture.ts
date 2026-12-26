import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { RUNTIME_KINDS } from '../runtime/runtime.ts';
import { runtimeCommands } from '../runtime/standalone/adapters.ts';
import { defaultProjectYaml, writeProjectYaml } from './project-fixture.ts';
import { standIn } from '../../testing/stand-in.ts';
import { fileTempDir, testTempDir } from '../../testing/temp-dir.ts';

export const scripts = fileURLToPath(new URL('../..', import.meta.url));
export const folder = () => realpathSync(testTempDir('shop-pin-'));
/** The tools the installers run, which a host must have. */
export const HOST_TOOLS: ReadonlySet<string> = new Set([
  'node',
  'git',
  'python3',
  'curl',
]);
export const stub = (bin: string, name: string, body: string) => {
  mkdirSync(bin, { recursive: true });
  standIn(join(bin, name), `#!/bin/sh\n${body}\n`);
};

const BASE_GIT_ENV = {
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

/**
 * The tools one installer looks up: its `for tool in ...; do` loops and its
 * `job_path <installer> [--first <folder>] <tool>...` calls, in order. The
 * agent runtime's commands (`"${runtime_commands[@]}"`, from `runtime_tools`)
 * count as every runtime's, since an installation may run on either, unless
 * `runtime` names them; another array (the tools a loop found) is left to
 * that loop.
 */
export function installerTools(
  text: string,
  runtime: readonly string[] = RUNTIME_KINDS.flatMap((kind) =>
    runtimeCommands(kind),
  ),
): string[] {
  return [
    ...text.matchAll(
      /^\s*for tool in ([^;]+); do$|\$\(job_path \S+ (?:--first \S+ )?([^)]+)\)/gm,
    ),
  ].flatMap(([, loop, job]) =>
    (loop ?? job)!
      .trim()
      .split(/\s+/)
      .flatMap((tool) =>
        tool === '"${runtime_commands[@]}"'
          ? runtime
          : tool.includes('$')
            ? []
            : [tool],
      ),
  );
}

function scanTools(paths: string[]): string[] {
  const found = new Set<string>();
  for (const path of paths)
    for (const tool of installerTools(readFileSync(path, 'utf8')))
      if (/^[a-z0-9][a-z0-9._-]*$/i.test(tool) && !HOST_TOOLS.has(tool))
        found.add(tool);
  return [...found];
}

let cachedTemplate:
  | {
      root: string;
      factoryBare: string;
      productBare: string;
      factoryTools: string[];
    }
  | undefined;

/**
 * Build the read-only bare templates for `factory-source` and the default
 * `product-source` once per test file (removed with the file, by `fileTempDir`).
 * Each `install()` call clones its own isolated bare repo and working tree from
 * these templates instead of copying `scripts/` and committing 200+ files per test.
 */
function pinTemplate() {
  if (
    cachedTemplate &&
    existsSync(cachedTemplate.factoryBare) &&
    existsSync(cachedTemplate.productBare)
  )
    return cachedTemplate;
  const root = realpathSync(fileTempDir('shop-pin-template-'));
  const env = { ...process.env, ...BASE_GIT_ENV };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  const buildBare = (name: string, fill: (work: string) => void) => {
    const work = join(root, `${name}-work`);
    mkdirSync(work);
    fill(work);
    git(work, 'init', '-q', '--initial-branch=main');
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', name);
    const bare = join(root, `${name}.git`);
    git(root, 'clone', '-q', '--bare', work, bare);
    return { work, bare };
  };
  const { work: factoryWork, bare: factoryBare } = buildBare(
    'factory-source',
    (work) => {
      cpSync(join(scripts, '../package.json'), join(work, 'package.json'));
      writeFileSync(join(work, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      cpSync(scripts, join(work, 'scripts'), {
        recursive: true,
        filter: (path) => !path.includes('/test'),
      });
    },
  );
  const { bare: productBare } = buildBare('product-source', (work) => {
    writeProjectYaml(work, defaultProjectYaml());
    // A stand-in for the declared fleet hook: like the real one, it does
    // nothing while the stop file exists.
    const hook = join(work, 'scripts/ops/fleet/tick.sh');
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(
      hook,
      '#!/bin/sh\n[ ! -e "$FACTORY_HOME/fleet.off" ] || echo "fleet.off exists: nothing is done"\n',
      { mode: 0o755 },
    );
    writeFileSync(join(work, 'package.json'), '{"type":"module"}\n');
  });
  const factoryInstallers = [
    join(factoryWork, 'scripts/factory/install.sh'),
    ...readdirSync(join(factoryWork, 'scripts/factory'), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) =>
        join(factoryWork, 'scripts/factory', name, 'install.sh'),
      ),
  ].filter((path) => existsSync(path));
  const factoryTools = scanTools(factoryInstallers);
  rmSync(factoryWork, { recursive: true, force: true });
  rmSync(join(root, 'product-source-work'), { recursive: true, force: true });
  cachedTemplate = { root, factoryBare, productBare, factoryTools };
  return cachedTemplate;
}

/**
 * The fixture's pnpm: an install links the factory's packages into the folder
 * it runs in. Like Corepack, which runs the pnpm the working folder pins, it
 * refuses to be pointed at another folder (`--dir`, `-C`, `--prefix`).
 */
export const PNPM_STAND_IN = `case "$1" in --dir|--dir=*|-C|--prefix|--prefix=*) echo "pnpm stand-in: $1 runs the working folder's pnpm on another folder; run it from inside that folder" >&2; exit 64 ;; esac
test "$1" != install || ln -s "$FACTORY_TEST_FACTORY_MODULES" node_modules 2>/dev/null || true`;

/** A factory home installed by the real installers; the system tools are stand-ins. */
export function install(productSource?: string) {
  const template = pinTemplate();
  const root = folder();
  const bin = join(root, 'bin');
  for (const tool of ['plutil', 'paseo']) stub(bin, tool, 'exit 0');
  stub(bin, 'gh', 'echo success');
  stub(bin, 'launchctl', 'test "$1" != print');
  stub(bin, 'getconf', `echo ${root}/tmp/`);
  stub(bin, 'pnpm', PNPM_STAND_IN);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: join(root, 'home'),
    FACTORY_HOME: join(root, 'factory'),
    // The stand-ins are a Mac's launchd, on any host.
    FACTORY_SCHEDULER: 'launchd',
    FACTORY_TEST_INSTALL_TRACE: join(root, 'install.trace'),
    FACTORY_TEST_FACTORY_MODULES: join(scripts, '../node_modules'),
    ...BASE_GIT_ENV,
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  mkdirSync(env.HOME);
  const cloneFrom = (name: string, bareTemplate: string) => {
    git(root, 'clone', '-q', '--bare', bareTemplate, `${name}.git`);
    git(root, 'clone', '-q', `${name}.git`, name);
    return join(root, name);
  };
  const factory = cloneFrom('factory-source', template.factoryBare);
  symlinkSync(env.FACTORY_TEST_FACTORY_MODULES, join(factory, 'node_modules'));
  const product = productSource
    ? (() => {
        const work = join(root, 'product-source-work');
        mkdirSync(work);
        writeProjectYaml(work, defaultProjectYaml());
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
        writeFileSync(join(work, 'package.json'), '{"type":"module"}\n');
        git(work, 'init', '-q', '--initial-branch=main');
        git(work, 'add', '-A');
        git(work, 'commit', '-qm', 'product-source');
        git(root, 'clone', '-q', '--bare', work, 'product-source.git');
        git(root, 'clone', '-q', 'product-source.git', 'product-source');
        return join(root, 'product-source');
      })()
    : cloneFrom('product-source', template.productBare);
  // The installers, the factory's and the project's fleet hook, look up the
  // tools a launchd job will run (`for tool in ...; do`) without running them,
  // and CI images lack some (lsof, aws). Only the tools they run come from
  // the host.
  const productTools =
    productSource && existsSync(join(product, 'scripts/ops/fleet'))
      ? scanTools(
          readdirSync(join(product, 'scripts/ops/fleet'), { recursive: true })
            .map(String)
            .filter((name) => name.endsWith('.sh'))
            .map((name) => join(product, 'scripts/ops/fleet', name)),
        )
      : [];
  for (const tool of [...template.factoryTools, ...productTools])
    if (!existsSync(join(bin, tool))) stub(bin, tool, 'exit 0');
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

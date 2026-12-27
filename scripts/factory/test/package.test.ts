// The factory's npm package (bin/crewmill.js, docs/guides/package.md): the
// repository packs into a tarball that holds no tests, fixtures or project
// folders, and the tarball, installed into a folder of its own, runs
// `crewmill --version` and setup's plan with no checkout of the factory.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, test } from 'vitest';
import { fileTempDir, testTempDir } from '../../testing/temp-dir.ts';
import { defaultProjectYaml } from './project-fixture.ts';
import { install, stub } from './product-pin-fixture.ts';
import { expectPlanSchema } from './setup-plan-schema.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const MANIFEST = JSON.parse(
  readFileSync(join(ROOT, 'package.json'), 'utf8'),
) as { version: string; dependencies: Record<string, string> };

/** What bin/crewmill.js exports, for the tests of its parts. */
interface Bin {
  WRAPPER_MARKER: string;
  STAGE_FOLDER: string;
  installationCommand(env: NodeJS.ProcessEnv, userHome: string): string | null;
  nodeRefusal(current: string, required: string): string | null;
  installationName(name: string): boolean;
  packageFiles(root: string): string[];
  dependencyFolders(root: string): Map<string, string>;
  stage(root: string, cacheRoot: string): string;
  stagedCommand(
    folder: string,
    cacheRoot: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): { command: string; args: string[]; env: NodeJS.ProcessEnv };
}
const loadBin = async () =>
  (await import(pathToFileURL(join(ROOT, 'bin', 'crewmill.js')).href)) as Bin;

/** The Node that runs the suite, first on PATH, since the bin's `#!` line names `node`. */
const NODE_PATH = `${dirname(process.execPath)}:${process.env.PATH}`;

let tarball = '';
let installed = '';

beforeAll(() => {
  const packed = fileTempDir('package-tarball-');
  execFileSync('pnpm', ['pack', '--pack-destination', packed], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [name, ...more] = readdirSync(packed);
  expect(more).toEqual([]);
  tarball = join(packed, name!);
  // A folder of its own, as `npx <tarball>` makes one: the store this checkout
  // installed from has the dependencies, and the registry is asked only for
  // what it lacks.
  installed = realpathSync(fileTempDir('package-install-'));
  writeFileSync(
    join(installed, 'package.json'),
    JSON.stringify({ name: 'package-test', private: true }),
  );
  execFileSync(
    'pnpm',
    ['add', '--prefer-offline', '--ignore-workspace', tarball],
    { cwd: installed, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}, 120_000);

/** Every file in the tarball, without npm's `package/` prefix. */
function tarballFiles() {
  return execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line && !line.endsWith('/'))
    .map((line) => line.replace(/^package\//, ''))
    .sort();
}

describe('the tarball', () => {
  test('holds the commands and the factory, and no tests, fixtures, scratch files or project folders', () => {
    const files = tarballFiles();
    for (const needed of [
      'package.json',
      'LICENSE',
      'NOTICE',
      'README.md',
      '.nvmrc',
      'bin/crewmill.js',
      'scripts/factory/factory.ts',
      'scripts/factory/install.sh',
      'scripts/factory/update.sh',
      'scripts/factory/setup/plan.schema.json',
      'scripts/factory/project.schema.json',
      // The app's sources: the dashboard bundles them when it starts.
      'scripts/factory/dashboard/ui/main.tsx',
      'scripts/factory/dashboard/ui/style.css',
      'scripts/factory/dashboard/src/bundle.ts',
    ])
      expect(files).toContain(needed);
    const refused = files.filter(
      (file) =>
        /(^|\/)(test|tests|fixtures|testing|node_modules|\.factory)\//.test(
          file,
        ) ||
        /\.test\.tsx?$|(^|\/)test_[^/]*\.py$/.test(file) ||
        file.startsWith('scripts/factory/example-project/') ||
        file.startsWith('scripts/factory/contract/') ||
        /^scripts\/factory\/dashboard\/(check[^/]*|fixture)\.ts$/.test(file) ||
        file === 'scripts/setup.sh' ||
        file === 'pnpm-lock.yaml',
    );
    expect(refused).toEqual([]);
    // Nothing Git ignores, such as a staged contract suite or a scratch file:
    // every file is one the repository has, or a new one not yet added.
    const repository = new Set(
      execFileSync(
        'git',
        ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard'],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      )
        .split('\n')
        .filter(Boolean),
    );
    expect(files.filter((file) => !repository.has(file))).toEqual([]);
  });

  test('installs the crewmill command, and its package.json stays private', () => {
    const manifest = JSON.parse(
      execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], {
        encoding: 'utf8',
      }),
    ) as { private?: boolean; bin?: Record<string, string> };
    expect(manifest.private).toBe(true);
    expect(manifest.bin).toEqual({ crewmill: 'bin/crewmill.js' });
    expect(
      existsSync(join(installed, 'node_modules', '.bin', 'crewmill')),
    ).toBe(true);
  });
});

/** A user with no installation, in a folder outside any checkout. */
function user() {
  const root = realpathSync(testTempDir('package-user-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  return { root, home, work, bin };
}

/** Runs the installed `crewmill` as a person would, from `cwd`. */
function crewmill(
  args: string[],
  options: { home: string; cwd: string; env?: NodeJS.ProcessEnv },
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.home,
    PATH: NODE_PATH,
    ...options.env,
  };
  // A first install names no project checkout (the run names the example
  // project's), and the suite's guard of real homes (setup/home-guard.ts)
  // reads one under VITEST: HOME is a folder of the test's own instead.
  delete env.FACTORY_PRODUCT_DIR;
  delete env.VITEST;
  delete env.XDG_CACHE_HOME;
  return spawnSync(join(installed, 'node_modules', '.bin', 'crewmill'), args, {
    cwd: options.cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env,
  });
}

describe('the installed command', () => {
  test('crewmill --version names the package version, with no checkout of the factory', () => {
    const { home, work } = user();
    const result = crewmill(['--version'], { home, cwd: work });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`crewmill ${MANIFEST.version}\n`);
    // It ran from the staged copy, outside node_modules, where Node strips types.
    const stages = readdirSync(join(home, '.cache', 'crewmill-package'));
    expect(stages).toEqual([
      expect.stringMatching(
        new RegExp(`^${MANIFEST.version.replaceAll('.', '\\.')}-[0-9a-f]{16}$`),
      ),
    ]);
  });

  test("the staged copy's check-runtime bundles the dashboard from the packed files and production dependencies", () => {
    const { home, work } = user();
    expect(crewmill(['--version'], { home, cwd: work }).status).toBe(0);
    const cache = join(home, '.cache', 'crewmill-package');
    const [stage] = readdirSync(cache);
    // As update.sh checks a release: a UI file the tarball leaves out, or an
    // import of a development-only package, fails the bundle here.
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        join(cache, stage!, 'scripts', 'factory', 'project-cli.ts'),
        'check-runtime',
      ],
      {
        cwd: work,
        encoding: 'utf8',
        timeout: 60_000,
        env: { PATH: NODE_PATH, HOME: home },
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('crewmill setup --plan --json plans setup for the example project from the package', () => {
    const { home, work, bin } = user();
    const yaml = defaultProjectYaml();
    const repo = /^product:\n(?: .*\n)*? {2}repo: (\S+)$/m.exec(yaml)![1]!;
    const head = 'a'.repeat(40);
    const answers = join(work, 'setup.yml');
    const checkout = join(work, repo.split('/')[1]!);
    writeFileSync(answers, `repo: ${repo}\ncheckout: ${checkout}\n`);
    // GitHub serves the example project: its repository, its default branch
    // and its project file there. Every other read fails, as an unreadable
    // part, which the plan reports.
    const contents = JSON.stringify({
      type: 'file',
      sha: 'b'.repeat(40),
      encoding: 'base64',
      content: Buffer.from(yaml).toString('base64'),
    });
    stub(
      bin,
      'gh',
      `case "$*" in
  "--version") echo 'gh version 2.88.1 (2026-03-12)' ;;
  "auth status") printf "github.com\\n  ✓ Logged in to github.com account tester (keyring)\\n  - Token scopes: 'read:org', 'repo', 'workflow'\\n" ;;
  "api repos/${repo}/branches/main"*) echo '{"name":"main","commit":{"sha":"${head}"}}' ;;
  "api repos/${repo}/contents/.factory?ref=${head}"*) echo '[{"name":"project.yml","type":"file"}]' ;;
  "api repos/${repo}/contents/.factory/project.yml?ref=${head}"*) echo '${contents}' ;;
  "api repos/${repo}") echo '{"full_name":"${repo}","default_branch":"main","owner":{"type":"Organization"},"visibility":"private","private":true,"permissions":{"admin":true,"push":true}}' ;;
  *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac`,
    );
    for (const tool of ['paseo', 'claude', 'codex', 'agy', 'gemini'])
      stub(bin, tool, 'exit 1');
    const result = crewmill(
      ['setup', '--plan', '--json', '--answers', answers],
      {
        home,
        cwd: work,
        env: { PATH: `${bin}:${NODE_PATH}`, FACTORY_SCHEDULER: 'launchd' },
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const plan = JSON.parse(result.stdout) as {
      steps: {
        id: string;
        detected: unknown;
        questions: { id: string }[];
        changes: { kind: string; command?: string; args?: string[] }[];
      }[];
    };
    expectPlanSchema(plan);
    expect(plan.steps.map((step) => step.id)).toEqual([
      'prerequisites',
      'runtime',
      'hosts',
      'project',
      'project-file',
      'installation',
      'accounts',
      'github-settings',
      'merge-queue',
      'lead',
      'first-work',
      'jobs',
      'state',
      'verify',
    ]);
    const [stage] = readdirSync(join(home, '.cache', 'crewmill-package'));
    const staged = join(home, '.cache', 'crewmill-package', stage!);
    // The installation step installs as from a checkout: install.sh, from the
    // staged copy, with the project's checkout cloned in the folder setup runs in.
    const installation = plan.steps.find((step) => step.id === 'installation')!;
    expect(installation.detected).toMatchObject({
      facts: {
        suggested: { path: checkout },
        suggestedReason: 'in the folder setup runs in; it is cloned there',
        fromPackage: true,
      },
    });
    expect(installation.changes).toEqual([
      expect.objectContaining({
        kind: 'command',
        command: 'gh',
        args: ['repo', 'clone', `https://github.com/${repo}.git`, checkout],
      }),
      expect.objectContaining({
        kind: 'command',
        command: '/usr/bin/env',
        args: [
          `FACTORY_PRODUCT_REPO=${checkout}`,
          'bash',
          join(staged, 'scripts', 'factory', 'install.sh'),
        ],
      }),
    ]);
    expect(staged.split(sep)).not.toContain('node_modules');
    // Nothing was made but the staged copy.
    expect(readdirSync(home)).toEqual(['.cache']);
    expect(readdirSync(join(home, '.cache'))).toEqual(['crewmill-package']);
    expect(existsSync(checkout)).toBe(false);
  });

  test('hands every command to the installation the user already has', async () => {
    const { WRAPPER_MARKER } = await loadBin();
    const { home, work } = user();
    const command = join(home, '.local', 'bin', 'crewmill');
    mkdirSync(dirname(command), { recursive: true });
    writeFileSync(
      command,
      `#!/bin/sh\n${WRAPPER_MARKER}\necho "installed crewmill: $*"\nexit 3\n`,
    );
    chmodSync(command, 0o755);
    const result = crewmill(['status', '--all'], { home, cwd: work });
    expect(result.stdout).toBe('installed crewmill: status --all\n');
    expect(result.status).toBe(3);
    // It did not run the package's own copy.
    expect(existsSync(join(home, '.cache'))).toBe(false);

    // A named installation's command, with FACTORY_INSTALLATION.
    const named = join(home, '.local', 'bin', 'crewmill-second');
    writeFileSync(named, `#!/bin/sh\n${WRAPPER_MARKER}\necho "second: $*"\n`);
    chmodSync(named, 0o755);
    const second = crewmill(['--version'], {
      home,
      cwd: work,
      env: { FACTORY_INSTALLATION: 'second' },
    });
    expect(second.stdout).toBe('second: --version\n');
    expect(second.status).toBe(0);
  });

  test('a file at the command name that install-commands.sh did not write is not handed the command', () => {
    const { home, work } = user();
    const command = join(home, '.local', 'bin', 'crewmill');
    mkdirSync(dirname(command), { recursive: true });
    // A program of the user's own at that name, with the marker on another line.
    writeFileSync(
      command,
      '#!/bin/sh\necho other\n# Crewmill command wrapper\n',
    );
    chmodSync(command, 0o755);
    const plain = crewmill(['--version'], { home, cwd: work });
    expect(plain.stdout).toBe(`crewmill ${MANIFEST.version}\n`);
    expect(plain.status).toBe(0);
    // A name install-commands.sh would refuse does not reach outside the folder.
    const outside = join(home, '.local', 'crewmill-x');
    writeFileSync(
      outside,
      '#!/bin/sh\n# Crewmill command wrapper\necho outside\n',
    );
    chmodSync(outside, 0o755);
    const named = crewmill(['--version'], {
      home,
      cwd: work,
      // Without the name check, this path is the planted file.
      env: { FACTORY_INSTALLATION: 'x/../../crewmill-x' },
    });
    expect(named.stdout).not.toContain('outside');
    rmSync(command);
    // npm's own link to this package, with a prefix of ~/.local.
    symlinkSync(
      join(installed, 'node_modules', 'crewmill', 'bin', 'crewmill.js'),
      command,
    );
    const result = crewmill(['--version'], { home, cwd: work });
    expect(result.stdout).toBe(`crewmill ${MANIFEST.version}\n`);
    expect(result.status).toBe(0);
  });
});

describe('the staged copy', () => {
  test('is made again when its files no longer match, and its dependency links are repaired', async () => {
    const { stage, packageFiles, dependencyFolders } = await loadBin();
    const packageRoot = realpathSync(
      join(installed, 'node_modules', 'crewmill'),
    );
    const cache = join(realpathSync(testTempDir('package-cache-')), 'stages');
    const folder = stage(packageRoot, cache);
    expect(stage(packageRoot, cache)).toBe(folder);
    expect(packageFiles(folder)).toEqual(packageFiles(packageRoot));
    const links = dependencyFolders(packageRoot);
    expect([...links.keys()].sort()).toEqual(
      Object.keys(MANIFEST.dependencies).sort(),
    );
    for (const [name, target] of links)
      expect(realpathSync(join(folder, 'node_modules', name))).toBe(
        realpathSync(target),
      );

    // A cache cleaner removed a file, another changed and one was added:
    // repaired in place.
    rmSync(join(folder, 'scripts', 'factory', 'install.sh'));
    writeFileSync(join(folder, 'scripts', 'factory', 'factory.ts'), '');
    writeFileSync(join(folder, 'scripts', 'factory', 'planted.ts'), '');
    chmodSync(join(folder, 'bin', 'crewmill.js'), 0o644);
    expect(stage(packageRoot, cache)).toBe(folder);
    expect(statSync(join(folder, 'bin', 'crewmill.js')).mode & 0o777).toBe(
      statSync(join(packageRoot, 'bin', 'crewmill.js')).mode & 0o777,
    );
    expect(packageFiles(folder)).toEqual(packageFiles(packageRoot));
    expect(
      readFileSync(join(folder, 'scripts', 'factory', 'factory.ts')),
    ).toEqual(
      readFileSync(join(packageRoot, 'scripts', 'factory', 'factory.ts')),
    );
    // Only the one copy is left.
    expect(readdirSync(cache)).toEqual([folder.split(sep).at(-1)]);

    // A dependency link that points elsewhere is pointed back.
    const [first] = links.keys();
    rmSync(join(folder, 'node_modules', first!));
    symlinkSync(cache, join(folder, 'node_modules', first!));
    stage(packageRoot, cache);
    expect(realpathSync(join(folder, 'node_modules', first!))).toBe(
      realpathSync(links.get(first!)!),
    );
  });

  test('runs that stage the same package at the same moment all get the one whole copy', async () => {
    const { packageFiles } = await loadBin();
    const packageRoot = realpathSync(
      join(installed, 'node_modules', 'crewmill'),
    );
    const cache = join(realpathSync(testTempDir('package-race-')), 'stages');
    const binUrl = pathToFileURL(join(ROOT, 'bin', 'crewmill.js')).href;
    const signals = realpathSync(testTempDir('package-race-signals-'));
    let round = 0;
    // Each run says it is ready, and all stage once every one is: however
    // slowly they start, they overlap.
    const stageAll = async (count: number) => {
      const go = join(signals, `go-${++round}`);
      const ready = (index: number) => join(signals, `ready-${round}-${index}`);
      const script = (
        index: number,
      ) => `import { existsSync, writeFileSync } from 'node:fs';
import { stage } from ${JSON.stringify(binUrl)};
writeFileSync(${JSON.stringify(ready(index))}, '');
while (!existsSync(${JSON.stringify(go)}));
process.stdout.write(stage(${JSON.stringify(packageRoot)}, ${JSON.stringify(cache)}));`;
      const runs = Array.from(
        { length: count },
        (_, index) =>
          new Promise<{ code: number | null; out: string; err: string }>(
            (done) => {
              const child = spawn(
                process.execPath,
                ['--input-type=module', '-e', script(index)],
                { stdio: ['ignore', 'pipe', 'pipe'] },
              );
              let out = '';
              let err = '';
              child.stdout.on('data', (chunk) => (out += chunk));
              child.stderr.on('data', (chunk) => (err += chunk));
              child.on('close', (code) => done({ code, out, err }));
            },
          ),
      );
      const deadline = Date.now() + 25_000;
      while (
        Array.from({ length: count }, (_, index) => ready(index)).some(
          (file) => !existsSync(file),
        )
      ) {
        if (Date.now() > deadline) throw new Error('the runs did not start');
        await new Promise((wait) => setTimeout(wait, 20));
      }
      writeFileSync(go, '');
      return Promise.all(runs);
    };
    const check = (
      results: { code: number | null; out: string; err: string }[],
    ) => {
      expect(results.map(({ err }) => err)).toEqual(results.map(() => ''));
      expect(results.map(({ code }) => code)).toEqual(results.map(() => 0));
      const folders = new Set(results.map(({ out }) => out));
      expect(folders.size).toBe(1);
      const [folder] = folders;
      expect(packageFiles(folder!)).toEqual(packageFiles(packageRoot));
      // Nothing written on the way is left: no pending folder, one copy.
      expect(readdirSync(cache)).toEqual([folder!.split(sep).at(-1)]);
      return folder!;
    };

    // No copy yet.
    const folder = check(await stageAll(4));
    // A copy a cache cleaner left half: repaired by all of them at once.
    rmSync(join(folder, 'scripts', 'factory', 'setup'), { recursive: true });
    writeFileSync(join(folder, 'scripts', 'factory', 'factory.ts'), '');
    expect(check(await stageAll(4))).toBe(folder);
  });

  test('two installs of one tarball get a copy each', async () => {
    const { stage } = await loadBin();
    const first = realpathSync(join(installed, 'node_modules', 'crewmill'));
    const other = realpathSync(testTempDir('package-other-install-'));
    // A second install with its own dependencies, as a global install beside npx's.
    cpSync(first, join(other, 'node_modules', 'crewmill'), {
      recursive: true,
      dereference: true,
    });
    for (const name of Object.keys(MANIFEST.dependencies))
      cpSync(
        realpathSync(join(first, '..', name)),
        join(other, 'node_modules', name),
        { recursive: true, dereference: true },
      );
    const cache = join(realpathSync(testTempDir('package-two-')), 'stages');
    const one = stage(first, cache);
    const two = stage(join(other, 'node_modules', 'crewmill'), cache);
    expect(two).not.toBe(one);
    expect(stage(first, cache)).toBe(one);
  });

  test('a copy with entries of the wrong kind is repaired, and no write goes through a link', async () => {
    const { stage, packageFiles } = await loadBin();
    const packageRoot = realpathSync(
      join(installed, 'node_modules', 'crewmill'),
    );
    const cache = join(realpathSync(testTempDir('package-kinds-')), 'stages');
    const folder = stage(packageRoot, cache);
    const elsewhere = realpathSync(testTempDir('package-kinds-elsewhere-'));
    // A link inside the copy, one where a folder belongs, a folder where a
    // file belongs and a file where a folder belongs.
    symlinkSync(elsewhere, join(folder, 'scripts', 'planted-link'));
    rmSync(join(folder, 'scripts', 'program'), { recursive: true });
    symlinkSync(elsewhere, join(folder, 'scripts', 'program'));
    rmSync(join(folder, 'scripts', 'factory', 'install.sh'));
    mkdirSync(join(folder, 'scripts', 'factory', 'install.sh'));
    rmSync(join(folder, 'scripts', 'factory', 'setup'), { recursive: true });
    writeFileSync(join(folder, 'scripts', 'factory', 'setup'), '');
    expect(stage(packageRoot, cache)).toBe(folder);
    expect(packageFiles(folder)).toEqual(packageFiles(packageRoot));
    expect(lstatSync(join(folder, 'scripts', 'program')).isDirectory()).toBe(
      true,
    );
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test('is refused where another user could write', async () => {
    const { stage } = await loadBin();
    const packageRoot = realpathSync(
      join(installed, 'node_modules', 'crewmill'),
    );
    const cache = join(
      realpathSync(testTempDir('package-open-cache-')),
      'stages',
    );
    mkdirSync(cache);
    chmodSync(cache, 0o777);
    expect(() => stage(packageRoot, cache)).toThrow(
      `${cache} must be a folder of this user's that nobody else can write to`,
    );
    expect(readdirSync(cache)).toEqual([]);
    rmSync(cache, { recursive: true });
    symlinkSync(packageRoot, cache);
    expect(() => stage(packageRoot, cache)).toThrow(
      "must be a folder of this user's",
    );
  });

  test('finds the dependencies in npm’s flat layout as in pnpm’s', async () => {
    const { dependencyFolders } = await loadBin();
    const flat = realpathSync(testTempDir('package-flat-'));
    const own = join(flat, 'node_modules', 'crewmill');
    mkdirSync(own, { recursive: true });
    writeFileSync(
      join(own, 'package.json'),
      JSON.stringify({
        name: 'crewmill',
        dependencies: { yaml: '1', ajv: '1' },
      }),
    );
    for (const name of ['yaml', 'ajv']) {
      mkdirSync(join(flat, 'node_modules', name), { recursive: true });
      writeFileSync(join(flat, 'node_modules', name, 'package.json'), '{}');
    }
    // A dependency inside the package wins over one beside it.
    mkdirSync(join(own, 'node_modules', 'ajv'), { recursive: true });
    writeFileSync(join(own, 'node_modules', 'ajv', 'package.json'), '{}');
    expect(dependencyFolders(own)).toEqual(
      new Map([
        ['yaml', join(flat, 'node_modules', 'yaml')],
        ['ajv', join(own, 'node_modules', 'ajv')],
      ]),
    );
    rmSync(join(flat, 'node_modules', 'yaml'), { recursive: true });
    expect(() => dependencyFolders(own)).toThrow(
      "the package's dependency yaml is not installed beside it",
    );
  });

  test('runs with this Node, and Git finds no repository above it', async () => {
    const { stagedCommand } = await loadBin();
    const run = stagedCommand(
      '/cache/stages/1.0.0-0123',
      '/cache/stages',
      ['setup', '--dry-run'],
      {
        HOME: '/someone',
        GIT_CEILING_DIRECTORIES: '/elsewhere',
      },
    );
    expect(run.command).toBe(process.execPath);
    expect(run.args).toEqual([
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '/cache/stages/1.0.0-0123/scripts/factory/factory.ts',
      'setup',
      '--dry-run',
    ]);
    expect(run.env).toEqual({
      HOME: '/someone',
      GIT_CEILING_DIRECTORIES: '/elsewhere:/cache/stages',
    });
    expect(
      stagedCommand('/c/s/1', '/c/s', [], {}).env.GIT_CEILING_DIRECTORIES,
    ).toBe('/c/s');
  });

  test('hands commands only to an installation name install-commands.sh accepts', async () => {
    const { installationName } = await loadBin();
    for (const name of ['second', 'a1', 'shop-2', 'a'.repeat(24)])
      expect(installationName(name)).toBe(true);
    for (const name of [
      '',
      'x/../../crewmill-x',
      '..',
      'Second',
      '2nd',
      'a-',
      'a--b',
      'a'.repeat(25),
      'default',
      'task',
      'task-a',
    ])
      expect(installationName(name)).toBe(false);
  });

  test('refuses a Node older than the package’s .nvmrc', async () => {
    const { nodeRefusal } = await loadBin();
    expect(nodeRefusal('24.22.3', 'v24.22.3\n')).toBeNull();
    expect(nodeRefusal('25.0.0', '24.22.3')).toBeNull();
    expect(nodeRefusal('24.23.0', '24.22.3')).toBeNull();
    expect(nodeRefusal('24.22.2', '24.22.3')).toBe(
      "Node 24.22.2 is older than 24.22.3 from the package's .nvmrc: install Node 24.22.3 or newer with your Node version manager, then run it again",
    );
    expect(nodeRefusal('22.13.0', '24.22.3')).not.toBeNull();
  });
});

describe('install.sh from the package', () => {
  /** A copy of the fixture's factory checkout as the package stages it: no Git folder. */
  function packageCopy(
    root: string,
    factory: string,
    repository: unknown,
  ): string {
    const copy = join(root, 'package-copy');
    cpSync(factory, copy, {
      recursive: true,
      filter: (path) =>
        !['.git', 'node_modules'].includes(path.split(sep).at(-1)!),
    });
    symlinkSync(join(factory, 'node_modules'), join(copy, 'node_modules'));
    const manifest = JSON.parse(
      readFileSync(join(copy, 'package.json'), 'utf8'),
    ) as Record<string, unknown>;
    if (repository === undefined) delete manifest.repository;
    else manifest.repository = repository;
    writeFileSync(join(copy, 'package.json'), JSON.stringify(manifest));
    return copy;
  }

  test('clones the app from the repository its package.json names, so update.sh moves it as any other', () => {
    const { root, env, factory, git } = install();
    const origin = `file://${join(root, 'factory-source.git')}`;
    const copy = packageCopy(root, factory, {
      type: 'git',
      url: `git+${origin}`,
    });
    const result = spawnSync(
      'bash',
      [join(copy, 'scripts', 'factory', 'install.sh')],
      {
        env: { ...env, FACTORY_PRODUCT_REPO: join(root, 'product-source') },
        encoding: 'utf8',
        timeout: 100_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const app = join(env.FACTORY_HOME, 'app');
    expect(git(app, 'remote', 'get-url', 'origin').trim()).toBe(origin);
    expect(git(app, 'rev-parse', 'HEAD').trim()).toBe(
      git(factory, 'rev-parse', 'origin/main').trim(),
    );
    // The commands run the app, not the copy.
    const command = readFileSync(join(env.HOME, '.local/bin/crewmill'), 'utf8');
    expect(command).toContain(
      `${env.FACTORY_HOME}/app/scripts/factory/factory.ts`,
    );
    expect(command).not.toContain(copy);
  });

  test('stops before the app when its package.json names no repository', () => {
    const { root, env, factory } = install();
    const copy = packageCopy(root, factory, undefined);
    const result = spawnSync(
      'bash',
      [join(copy, 'scripts', 'factory', 'install.sh')],
      {
        env: { ...env, FACTORY_PRODUCT_REPO: join(root, 'product-source') },
        encoding: 'utf8',
        timeout: 100_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "the factory's package.json names no repository",
    );
    expect(existsSync(join(env.FACTORY_HOME, 'app'))).toBe(false);
  });
});

describe('the factory checkout', () => {
  test('crewmill --version names the commit too', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        join(ROOT, 'scripts', 'factory', 'factory.ts'),
        '--version',
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const commit = execFileSync(
      'git',
      ['-C', ROOT, 'rev-parse', '--short=12', 'HEAD'],
      { encoding: 'utf8' },
    ).trim();
    expect(result.stdout).toBe(`crewmill ${MANIFEST.version} (${commit})\n`);
  });

  test("setup's texts name the checkout's script, or the package's command and no registry name", async () => {
    const { firstSetupPhrase, ownInstallationText } =
      await import('../setup/factory-root.ts');
    expect(firstSetupPhrase(false)).toBe('`scripts/setup.sh`');
    expect(ownInstallationText('acme/shop', false)).toBe(
      'FACTORY_INSTALLATION=<name> scripts/setup.sh acme/shop',
    );
    for (const text of [
      firstSetupPhrase(true),
      ownInstallationText('acme/shop', true),
    ]) {
      expect(text).toContain("the package's");
      expect(text).not.toMatch(/npx|npm /);
    }
  });

  test('the package names its repository as a clone URL', async () => {
    const { packageRepositoryUrl } = await import('../factory-origin.ts');
    expect(packageRepositoryUrl(MANIFEST)).toMatch(/^https:\/\/github\.com\//);
    expect(
      packageRepositoryUrl({ repository: 'https://example.com/a.git' }),
    ).toBe('https://example.com/a.git');
    expect(() => packageRepositoryUrl({})).toThrow(
      "the factory's package.json names no repository",
    );
    expect(() =>
      packageRepositoryUrl({ repository: { url: '--upload-pack=x' } }),
    ).toThrow('is not a clone URL');
  });
});

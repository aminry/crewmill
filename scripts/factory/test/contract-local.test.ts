// `crewmill contract local` end to end: the real CLI, in a factory checkout,
// against an installation whose other project is the example project with a
// contract suite of its own. The factory checkout is a fixture with the real
// staging script and a stand-in for Vitest, and a stand-in pnpm runs its
// package scripts, so nothing reaches the network.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { LOCAL_RUN_PREFIX } from '../contract-local.ts';
import { QUEUE_NEXT_LOCK, TURN_LOCK } from '../contract-runs.ts';
import { reserveContract } from '../contract-priority.ts';
import { takeLock } from '../lock.ts';
import { gitEnvironment } from '../project-bootstrap.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const cli = resolve(import.meta.dirname, '../factory.ts');
const repoRoot = resolve(import.meta.dirname, '../../..');

function git(directory: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-C',
      directory,
      '-c',
      'user.name=Factory Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { encoding: 'utf8', env: gitEnvironment() },
  ).trim();
}

const commitAll = (directory: string, message: string) => {
  git(directory, 'add', '-A');
  git(directory, 'commit', '--quiet', '-m', message);
  return git(directory, 'rev-parse', 'HEAD');
};

// Runs each staged contract file's tests and prints Vitest's FAIL line for
// each that throws, which is what the command reads the failing test from.
const VITEST_STAND_IN = `import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const folder = 'scripts/factory/contract';
const tests = [];
globalThis.test = (name, fn) => tests.push({ name, fn });
let failed = 0;
for (const file of readdirSync(folder).filter((name) => name.endsWith('.test.ts')).sort()) {
  tests.length = 0;
  await import(pathToFileURL(join(process.cwd(), folder, file)).href);
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(' ✓ ' + folder + '/' + file + ' > ' + name);
    } catch (error) {
      failed += 1;
      // In colour, as Vitest prints with CI set: the project as a badge.
      console.log('\\x1b[41m\\x1b[1m FAIL \\x1b[22m\\x1b[49m \\x1b[30m\\x1b[42m contract \\x1b[49m\\x1b[39m ' + folder + '/' + file + '\\x1b[2m > \\x1b[22m' + name);
      console.log(String(error));
    }
  }
}
process.exit(failed ? 1 : 0);
`;

// `install` makes node_modules in the folder it runs in, and `<script>` runs
// that folder's script. Like Corepack, which runs the pnpm the working folder
// pins, it refuses to be pointed at another folder.
const PNPM_STAND_IN = `#!/bin/sh
case "$1" in --dir|--dir=*|-C|--prefix|--prefix=*) exit 64 ;; esac
if [ "$1" = install ]; then mkdir -p node_modules; exit 0; fi
script=$(node -e 'const s = require("./package.json").scripts[process.argv[1]]; if (!s) process.exit(1); console.log(s)' "$1") || exit 1
exec sh -c "$script"
`;

const PASSING_SUITE = `import { readFileSync } from 'node:fs';
declare const test: (name: string, fn: () => void) => void;
test('the project file names its repository', () => {
  const settings: string = readFileSync('product/.factory/project.yml', 'utf8');
  if (!/^ {2}repo: /m.test(settings)) throw new Error('no repository');
});
`;

const FAILING_TEST = `test('reads a field the factory no longer reads', () => {
  throw new Error('the field is gone');
});
`;

/** A factory checkout with the real staging script and a stand-in for Vitest. */
function factoryCheckout(directory: string) {
  mkdirSync(join(directory, 'scripts/ci'), { recursive: true });
  mkdirSync(join(directory, 'scripts/factory/contract'), { recursive: true });
  copyFileSync(
    join(repoRoot, 'scripts/ci/stage-contract.sh'),
    join(directory, 'scripts/ci/stage-contract.sh'),
  );
  copyFileSync(
    join(repoRoot, 'scripts/factory/contract/README.md'),
    join(directory, 'scripts/factory/contract/README.md'),
  );
  writeFileSync(join(directory, 'vitest-stand-in.mjs'), VITEST_STAND_IN);
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'factory',
      private: true,
      scripts: {
        'test:contract':
          'node --experimental-strip-types --disable-warning=ExperimentalWarning vitest-stand-in.mjs',
        'typecheck:contract': 'node -e 0',
      },
    }),
  );
  git(directory, 'init', '--quiet', '--initial-branch=main');
  commitAll(directory, 'Factory');
  return directory;
}

interface World {
  base: string;
  factory: string;
  project: string;
  installation: string;
  scratch: string;
  home: string;
  tmp: string;
  bin: string;
}

/**
 * An installation of two projects: the factory's own, and the example
 * project (`shop`), whose checkout's origin is `project`, with a suite.
 */
function world(): World {
  const base = testTempDir('contract-local-');
  // As Git names it: the real path, past the temp folder's links.
  const factory = realpathSync(factoryCheckout(join(base, 'factory')));
  const project = exampleProjectCheckout(join(base, 'project'));
  mkdirSync(join(project, '.factory/contract'));
  writeFileSync(
    join(project, '.factory/contract/settings.test.ts'),
    PASSING_SUITE,
  );
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'shop', private: true }),
  );
  commitAll(project, 'A contract suite');
  const installation = join(base, 'installation');
  exampleProjectCheckout(join(installation, 'projects/crewmill/product'));
  const shop = join(installation, 'projects/shop/product');
  mkdirSync(join(installation, 'projects/shop'), { recursive: true });
  execFileSync('git', ['clone', '--quiet', project, shop], {
    env: gitEnvironment(),
  });
  writeFileSync(
    join(installation, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'crewmill',
          repo: 'acme/crewmill',
          home: 'projects/crewmill',
          enabled: true,
        },
        { id: 'shop', repo: 'acme/shop', home: 'projects/shop', enabled: true },
      ],
    }),
  );
  const scratch = join(base, 'scratch');
  mkdirSync(scratch, { mode: 0o700 });
  writeFileSync(join(scratch, MARKER), MARKER_TEXT, { mode: 0o600 });
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  const bin = join(base, 'bin');
  for (const folder of [home, tmp, bin]) mkdirSync(folder);
  writeFileSync(join(bin, 'pnpm'), PNPM_STAND_IN, { mode: 0o755 });
  return { base, factory, project, installation, scratch, home, tmp, bin };
}

const cliArgs = (args: string[]) => [
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
  cli,
  'contract',
  'local',
  ...args,
];

const cliEnv = (w: World): NodeJS.ProcessEnv => ({
  PATH: `${w.bin}:${process.env.PATH}`,
  HOME: w.home,
  TMPDIR: w.tmp,
  VITEST: '1',
  FACTORY_HOME: w.installation,
  FACTORY_PRODUCT_DIR: join(w.installation, 'projects/crewmill/product'),
  FACTORY_SCRATCH: w.scratch,
});

function contractLocal(w: World, ...args: string[]) {
  const result = spawnSync(process.execPath, cliArgs(args), {
    cwd: w.factory,
    encoding: 'utf8',
    timeout: 60_000,
    env: cliEnv(w),
  });
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    lines: result.stdout.trim().split('\n'),
  };
}

/** The factory project's home, where the installation's contract runs take turns. */
const turnHome = (w: World) => join(w.installation, 'projects/crewmill');

const runFolders = (scratch: string) =>
  readdirSync(scratch)
    .filter((name) => name.startsWith(LOCAL_RUN_PREFIX))
    .map((name) => join(scratch, name));

/**
 * Every path under `root` but `skip`, with what a write would change. A
 * folder in `entriesOnly` is compared by its entries alone: a lock made and
 * removed in it changes its own time and nothing else.
 */
function tree(root: string, skip: string, entriesOnly: string[] = []) {
  const seen = new Map<string, string>();
  const walk = (path: string) => {
    if (path === skip) return;
    const found = lstatSync(path);
    seen.set(
      relative(root, path) || '.',
      `${found.mode} ${found.isDirectory() ? '' : found.size} ${entriesOnly.includes(path) ? '' : found.mtimeMs}`,
    );
    if (found.isDirectory())
      for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(root);
  return seen;
}

const breakTheSuite = (w: World) => {
  writeFileSync(
    join(w.project, '.factory/contract/settings.test.ts'),
    PASSING_SUITE + FAILING_TEST,
  );
  commitAll(w.project, 'A contract test the factory fails');
};

// Each test chains real processes (the CLI, Git, Node, the stand-ins), so it
// gets room past the suite's default on a busy host.
describe('crewmill contract local', { timeout: 90_000 }, () => {
  test('a passing suite prints a pass line with its log and leaves no clone', () => {
    const w = world();
    const factorySha = git(w.factory, 'rev-parse', 'HEAD');
    const ran = contractLocal(w);
    expect(ran.stderr).toBe('');
    expect(ran.code).toBe(0);
    const [folder] = runFolders(w.scratch);
    expect(folder).toBeDefined();
    const log = join(folder!, 'p1.log');
    expect(ran.lines).toEqual([
      `contract local: factory ${factorySha} in ${folder}`,
      `Contract: project 1 (shop): passed, log ${log}`,
    ]);
    // Only the log is left of the run.
    expect(readdirSync(folder!)).toEqual(['p1.log']);
    const text = readFileSync(log, 'utf8');
    expect(text).toContain('$ stage the contract suite');
    expect(text).toContain(
      ' ✓ scripts/factory/contract/settings.test.ts > the project file names its repository',
    );
    expect(text).toContain(`project at ${git(w.project, 'rev-parse', 'HEAD')}`);
    expect(text.trimEnd().split('\n').at(-1)).toBe('result: passed');
  });

  test('a failing suite prints the failing test, keeps the clones and exits non-zero', () => {
    const w = world();
    breakTheSuite(w);
    const ran = contractLocal(w);
    expect(ran.code).toBe(1);
    const [folder] = runFolders(w.scratch);
    const kept = join(folder!, 'p1');
    expect(ran.lines.at(-1)).toBe(
      `Contract: project 1 (shop): failed, the contract tests failed: scripts/factory/contract/settings.test.ts > reads a field the factory no longer reads; clones kept in ${kept}, log ${join(folder!, 'p1.log')}`,
    );
    // The clones are there to look into and run again: the factory with the
    // suite staged and its link to the project, at the project's head.
    expect(
      readFileSync(
        join(kept, 'factory/scripts/factory/contract/settings.test.ts'),
        'utf8',
      ),
    ).toContain(FAILING_TEST);
    expect(lstatSync(join(kept, 'factory/product')).isSymbolicLink()).toBe(
      true,
    );
    expect(git(join(kept, 'product'), 'rev-parse', 'HEAD')).toBe(
      git(w.project, 'rev-parse', 'HEAD'),
    );
    expect(git(join(kept, 'factory'), 'rev-parse', 'HEAD')).toBe(
      git(w.factory, 'rev-parse', 'HEAD'),
    );
  });

  test('writes nothing outside the scratch root but the turn, which it gives back', () => {
    const w = world();
    // A failed run keeps the most: both runs, side by side.
    const snapshot = () => tree(w.base, w.scratch, [turnHome(w)]);
    const before = snapshot();
    expect(contractLocal(w).code).toBe(0);
    expect(snapshot()).toEqual(before);
    breakTheSuite(w);
    const broken = snapshot();
    expect(contractLocal(w).code).toBe(1);
    expect(snapshot()).toEqual(broken);
    expect(runFolders(w.scratch)).toHaveLength(2);
  });

  test.each([
    ['has a due pulls run before it takes the turn', 'reservation'],
    ['runs a suite', TURN_LOCK],
    ['claimed the next turn for a queue draft', QUEUE_NEXT_LOCK],
  ])(
    'waits, running no suite, while the installation %s',
    async (_, lock) => {
      const w = world();
      const release =
        lock === 'reservation'
          ? reserveContract(w.scratch, 'pulls')
          : takeLock(join(turnHome(w), lock));
      let released = false;
      try {
        const child = spawn(process.execPath, cliArgs([]), {
          cwd: w.factory,
          env: cliEnv(w),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
        const exited = new Promise<number | null>((done) =>
          child.on('exit', (code) => done(code)),
        );
        const waiting =
          "contract local: waiting for the installation's contract run to end (one suite at a time on this host)";
        const deadline = Date.now() + 30_000;
        while (!stdout.includes(waiting) && Date.now() < deadline)
          await new Promise((done) => setTimeout(done, 100));
        expect(stdout).toContain(waiting);
        // Held a while: no clone and no log while the turn is taken.
        await new Promise((done) => setTimeout(done, 3_000));
        const [folder] = runFolders(w.scratch);
        expect(readdirSync(folder!)).toEqual([]);
        release();
        released = true;
        expect(await exited).toBe(0);
        expect(stdout).toContain('Contract: project 1 (shop): passed, log ');
        // The turn is given back.
        expect(existsSync(join(turnHome(w), TURN_LOCK))).toBe(false);
      } finally {
        if (!released) release();
      }
    },
    90_000,
  );

  test("removes its own earlier run folders unchanged for a day, and a clone failure keeps the run's folder", () => {
    const w = world();
    const old = join(w.scratch, `${LOCAL_RUN_PREFIX}old`);
    const recent = join(w.scratch, `${LOCAL_RUN_PREFIX}recent`);
    const other = join(w.scratch, 'other-old');
    for (const folder of [old, recent, other]) {
      mkdirSync(join(folder, 'p1/factory'), { recursive: true });
      writeFileSync(join(folder, 'p1/factory/package.json'), '{}');
    }
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    for (const folder of [old, other])
      for (const path of [
        join(folder, 'p1/factory/package.json'),
        join(folder, 'p1/factory'),
        join(folder, 'p1'),
        folder,
      ])
        utimesSync(path, twoDaysAgo, twoDaysAgo);
    // The project's origin is gone: its clone fails.
    git(
      join(w.installation, 'projects/shop/product'),
      'remote',
      'set-url',
      'origin',
      join(w.base, 'gone'),
    );
    const ran = contractLocal(w);
    expect(ran.code).toBe(1);
    expect(ran.lines[0]).toBe(
      'contract local: removed 1 earlier run folder unchanged for a day',
    );
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
    const folder = runFolders(w.scratch).find((one) => one !== recent)!;
    expect(ran.lines.at(-1)).toBe(
      `Contract: project 1 (shop): failed, the project cannot be cloned; clones kept in ${join(folder, 'p1')}, log ${join(folder, 'p1.log')}`,
    );
  });

  test('--ref tests another factory commit, and --project names the project', () => {
    const w = world();
    const good = git(w.factory, 'rev-parse', 'HEAD');
    writeFileSync(
      join(w.factory, 'package.json'),
      JSON.stringify({
        name: 'factory',
        private: true,
        scripts: { 'test:contract': 'exit 1', 'typecheck:contract': 'exit 1' },
      }),
    );
    commitAll(w.factory, 'A factory commit that breaks every suite');
    // Uncommitted changes, a new file among them, are not in the run, and
    // it says so.
    writeFileSync(join(w.factory, 'a-new-file.ts'), 'export {};\n');

    const head = contractLocal(w);
    expect(head.code).toBe(1);
    expect(head.lines[0]).toBe(
      `contract local: the uncommitted changes in ${w.factory} are not in the run, which tests the commit`,
    );
    expect(head.lines.at(-1)).toMatch(
      /^Contract: project 1 \(shop\): failed, the contract tests failed; clones kept in /,
    );

    const earlier = contractLocal(w, '--project', 'shop', '--ref', 'HEAD~1');
    expect(earlier.code).toBe(0);
    // Another commit than the checkout's has nothing to do with its changes.
    expect(earlier.stdout).not.toContain('uncommitted');
    expect(earlier.lines).toContain(
      `contract local: factory ${good} in ${runFolders(w.scratch).find((folder) => !existsSync(join(folder, 'p1')))}`,
    );

    const other = contractLocal(w, '--project', 'crewmill');
    expect(other.code).toBe(2);
    expect(other.stderr).toBe(
      'contract local: crewmill is not another enabled project of this installation (those are shop)\n',
    );
    const missing = contractLocal(w, '--ref', 'no-such-ref');
    expect(missing.code).toBe(2);
    expect(missing.stderr).toBe(
      `contract local: no-such-ref is not a commit in ${w.factory}\n`,
    );
    expect(contractLocal(w, '--ref').code).toBe(2);
    expect(contractLocal(w, '--bogus').stderr).toBe(
      'usage: crewmill contract local [--project <id>] [--ref <factory ref>]\n',
    );
  });
});

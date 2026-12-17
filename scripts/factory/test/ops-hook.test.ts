import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { runOpsHook } from '../ops-hook.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

const hook = {
  id: 'test-probe',
  source: 'product',
  entrypoint: 'scripts/ops/probe.ts',
} as const;

function checkouts() {
  const root = testTempDir('ops-hook-');
  const product = projectFixture(join(root, 'product'));
  const dir = join(product, 'scripts/ops');
  mkdirSync(dir, { recursive: true });
  return {
    product,
    dir,
    productCommit: fixtureGit(product, 'rev-parse', 'HEAD'),
  };
}

const code = `import { cwd, argv } from 'node:process';
console.log(JSON.stringify({ cwd: cwd(), args: argv.slice(2) }));`;

function commitProbe(paths: ReturnType<typeof checkouts>, source = code) {
  writeFileSync(join(paths.product, hook.entrypoint), source);
  fixtureGit(paths.product, 'add', hook.entrypoint);
  fixtureGit(paths.product, 'commit', '--quiet', '-m', 'Add operations hook');
  paths.productCommit = fixtureGit(paths.product, 'rev-parse', 'HEAD');
}

test('runs a declared product probe in the reviewed checkout with literal arguments', () => {
  const paths = checkouts();
  commitProbe(paths);
  const args = ['with spaces', '; ls', '$(pwd)'];
  const result = runOpsHook(hook, paths, args);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    cwd: realpathSync(paths.product),
    args,
  });
});

test('a tracked product shell hook preserves output and exit status', () => {
  const paths = checkouts();
  const entrypoint = 'scripts/ops/probe.sh';
  const declaration = { ...hook, entrypoint };
  writeFileSync(
    join(paths.product, entrypoint),
    'printf "%s\\n" "$1"\nexit 7\n',
  );
  expect(() => runOpsHook(declaration, paths, [])).toThrow(
    'reviewed entrypoint',
  );
  fixtureGit(paths.product, 'add', entrypoint);
  fixtureGit(paths.product, 'commit', '-qm', 'Add product shell hook');
  paths.productCommit = fixtureGit(paths.product, 'rev-parse', 'HEAD');
  expect(runOpsHook(declaration, paths, ['hook stdout'])).toEqual({
    code: 7,
    stdout: 'hook stdout\n',
  });
});

test('rejects untracked, modified and mismatched product revisions', () => {
  const paths = checkouts();
  const originalCommit = paths.productCommit;
  writeFileSync(join(paths.product, hook.entrypoint), code);
  expect(() => runOpsHook(hook, paths, [])).toThrow('reviewed entrypoint');

  commitProbe(paths);
  expect(() =>
    runOpsHook(hook, { ...paths, productCommit: originalCommit }, []),
  ).toThrow('outside the reviewed branch');
  writeFileSync(join(paths.product, hook.entrypoint), 'process.exit(0);');
  expect(() => runOpsHook(hook, paths, [])).toThrow('reviewed entrypoint');
});

test('rejects modified tracked dependencies before running a clean entrypoint', () => {
  const paths = checkouts();
  const dependency = 'scripts/ops/dependency.ts';
  const marker = join(paths.dir, 'invoked');
  writeFileSync(join(paths.product, dependency), 'export {};');
  fixtureGit(paths.product, 'add', dependency);
  commitProbe(paths, "import './dependency.ts';");
  writeFileSync(
    join(paths.product, dependency),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'invoked');`,
  );
  expect(() => runOpsHook(hook, paths, [])).toThrow();
  expect(existsSync(marker)).toBe(false);
});

test('rejects path traversal and symlinked files or directories, including links inside the checkout', () => {
  const paths = checkouts();
  commitProbe(paths);
  expect(() =>
    runOpsHook(
      { ...hook, entrypoint: '../product/scripts/ops/probe.ts' },
      paths,
      [],
    ),
  ).toThrow('Invalid operations hook entrypoint');

  const entry = join(paths.product, hook.entrypoint);
  renameSync(entry, join(paths.dir, 'original.ts'));
  symlinkSync('original.ts', entry);
  expect(() => runOpsHook(hook, paths, [])).toThrow('regular file');

  const linkedDir = join(paths.product, 'scripts/link');
  symlinkSync(paths.dir, linkedDir);
  expect(() =>
    runOpsHook({ ...hook, entrypoint: 'scripts/link/original.ts' }, paths, []),
  ).toThrow('regular file');
});

test('a clean deployed checkout runs an unchanged hook while its default branch advances', () => {
  const paths = checkouts();
  commitProbe(paths);
  const deployed = paths.productCommit;
  writeFileSync(join(paths.product, 'README.md'), 'An unrelated change');
  fixtureGit(paths.product, 'add', 'README.md');
  fixtureGit(paths.product, 'commit', '--quiet', '-m', 'Update readme');
  const updated = fixtureGit(paths.product, 'rev-parse', 'HEAD');
  writeFileSync(
    join(paths.product, hook.entrypoint),
    "console.log('updated hook');",
  );
  fixtureGit(paths.product, 'add', hook.entrypoint);
  fixtureGit(paths.product, 'commit', '--quiet', '-m', 'Update hook');
  const changed = fixtureGit(paths.product, 'rev-parse', 'HEAD');
  fixtureGit(paths.product, 'checkout', '--quiet', '--detach', deployed);

  expect(runOpsHook(hook, { ...paths, productCommit: updated }, []).code).toBe(
    0,
  );
  expect(() =>
    runOpsHook(hook, { ...paths, productCommit: changed }, []),
  ).toThrow('reviewed entrypoint');
});

test('runs the updated hook when the checkout advances to a reviewed landing', () => {
  const paths = checkouts();
  commitProbe(paths, "console.log('previous hook');");
  const reviewed = paths.productCommit;
  fixtureGit(paths.product, 'update-ref', 'refs/remotes/origin/main', reviewed);

  commitProbe(paths, "console.log('landed hook');");
  const landed = paths.productCommit;
  fixtureGit(paths.product, 'checkout', '--quiet', '--detach', landed);
  const staleConfig = { ...paths, productCommit: reviewed };

  expect(() => runOpsHook(hook, staleConfig, [])).toThrow(
    'outside the reviewed branch',
  );
  fixtureGit(paths.product, 'update-ref', 'refs/remotes/origin/main', landed);
  expect(runOpsHook(hook, staleConfig, [])).toEqual({
    code: 0,
    stdout: 'landed hook\n',
  });
});

test('a credential-free operation can omit the caller environment', () => {
  const paths = checkouts();
  commitProbe(
    paths,
    "console.log(String(Object.hasOwn(process.env, 'PATH')));",
  );
  expect(runOpsHook(hook, paths, []).stdout).toBe('true\n');
  expect(runOpsHook(hook, paths, [], { env: {} })).toEqual({
    code: 0,
    stdout: 'false\n',
  });
});

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  readFileSync,
  mkdirSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { commandRegistry } from '../command-registry.ts';

const factory = fileURLToPath(new URL('../', import.meta.url));

test('the registry preserves the exact installation scope and registers distinct operations separately', async () => {
  const registry = await commandRegistry();
  expect(
    [...registry]
      .filter(([, command]) => command.installation)
      .map(([name]) => name)
      .sort(),
  ).toEqual([
    'backup',
    'hosts',
    'init',
    'installations',
    'jobs',
    'offboard',
    'onboard',
    'project',
    'version',
  ]);
  for (const verbs of [
    ['onboard', 'offboard'],
    ['queue', 'requeue'],
    ['fleet', 'fleet-tick', 'fleet-install'],
    ['staging-reset', 'reset-end', 'lock'],
  ]) {
    const commands = verbs.map((verb) => registry.get(verb));
    for (const command of commands) expect(command).toBeDefined();
    expect(new Set(commands).size).toBe(verbs.length);
  }
});

function run(script: string, args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], {
    env: {
      ...process.env,
      FACTORY_PRODUCT_DIR: join(testTempDir('command-no-project-'), 'missing'),
    },
    encoding: 'utf8',
  });
}

test('both generated command reference blocks match the registry without a project checkout', () => {
  const result = run(join(factory, 'command-reference.ts'), ['--check']);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

function fixture() {
  const root = testTempDir('command-registry-');
  mkdirSync(join(root, 'commands'));
  for (const file of [
    'command-registry.ts',
    'factory-main.ts',
    'legacy-usage.ts',
  ])
    copyFileSync(join(factory, file), join(root, file));
  writeFileSync(
    join(root, 'invoke.ts'),
    "import { main } from './factory-main.ts';\nprocess.exitCode = await main(process.argv.slice(2));\n",
  );
  return root;
}

test('a command and its alias dispatch from a newly added module without a shared registration edit', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'commands', 'example.ts'),
    `export default {
      names: ['example', 'example-alias'],
      usage: ['crewmill example <arg>', 'crewmill example-alias <arg>'],
      run(rest, verb) { process.stdout.write([verb, ...rest].join(' ')); return 7; },
    };`,
  );
  const result = run(join(root, 'invoke.ts'), ['example-alias', 'one', 'two']);
  expect(result.stderr).toBe('');
  expect(result.stdout).toBe('example-alias one two');
  expect(result.status).toBe(7);
});

test('the registry refuses duplicate verb registrations before a handler runs', () => {
  const root = fixture();
  for (const name of ['first', 'second']) {
    writeFileSync(
      join(root, 'commands', name + '.ts'),
      `export default { names: ['${name}', 'shared'], usage: ['crewmill ${name}'], run() { throw new Error('handler ran'); } };`,
    );
  }
  const result = run(join(root, 'invoke.ts'), ['first']);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('invalid or duplicate command name shared');
  expect(result.status).toBe(1);
});

test("the reference check refuses an alias that is another module's primary name", () => {
  const root = fixture();
  for (const file of ['command-reference.ts', 'entry-point.ts', 'README.md'])
    copyFileSync(join(factory, file), join(root, file));
  writeFileSync(
    join(root, 'commands', 'first.ts'),
    "export default { names: ['first'], usage: ['crewmill first'], run() { process.stdout.write('first ran'); return 0; } };\n",
  );
  writeFileSync(
    join(root, 'commands', 'second.ts'),
    "export default { names: ['second', 'first'], usage: ['crewmill second'], run() { throw new Error('handler ran'); } };\n",
  );
  // A start loads only the module named for its verb, so that module wins.
  const first = run(join(root, 'invoke.ts'), ['first']);
  expect(first.stdout).toBe('first ran');
  expect(first.status).toBe(0);
  // The module that declares the alias checks every module, and so does the
  // reference check Factory CI runs, which keeps the collision from landing.
  const second = run(join(root, 'invoke.ts'), ['second']);
  expect(second.stdout).toBe('');
  expect(second.stderr).toContain('invalid or duplicate command name first');
  expect(second.status).toBe(1);
  const check = run(join(root, 'command-reference.ts'), ['--check']);
  expect(check.stderr).toContain('invalid or duplicate command name first');
  expect(check.status).toBe(1);
});

test('the registry refuses a command module linked outside its code directory', () => {
  const root = fixture();
  const other = join(root, 'target.ts');
  writeFileSync(other, "throw new Error('linked code ran');\n");
  symlinkSync(other, join(root, 'commands', 'linked.ts'));
  const result = run(join(root, 'invoke.ts'), ['linked']);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(
    'command module linked.ts is not a regular file',
  );
  expect(result.stderr).not.toContain('linked code ran');
  expect(result.status).toBe(1);
});

test('a stale reference fails the check and regeneration updates both marked blocks', () => {
  const root = fixture();
  for (const file of ['command-reference.ts', 'entry-point.ts', 'README.md'])
    copyFileSync(join(factory, file), join(root, file));
  writeFileSync(
    join(root, 'commands', 'example.ts'),
    "export default { names: ['example'], usage: ['crewmill example'], run() { return 0; } };\n",
  );
  const generator = join(root, 'command-reference.ts');
  const stale = run(generator, ['--check']);
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain(
    'Stale command reference in README.md, factory-main.ts',
  );
  const write = run(generator, ['--write']);
  expect(write.status).toBe(0);
  expect(write.stderr).toBe('');
  const current = run(generator, ['--check']);
  expect(current.stderr).toBe('');
  expect(current.status).toBe(0);
});

test('the installation-level init command still reaches its handler before a project exists', () => {
  const result = run(join(factory, 'factory.ts'), ['init']);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('usage: crewmill init <owner/repo>\n');
  expect(result.status).toBe(2);
});

test('the command directory itself cannot be a link to another directory', () => {
  const root = fixture();
  const linked = join(root, 'commands');
  rmdirSync(linked);
  const other = testTempDir('commands-outside-');
  writeFileSync(
    join(other, 'linked.ts'),
    "throw new Error('linked code ran');\n",
  );
  symlinkSync(other, linked);
  const result = run(join(root, 'invoke.ts'), ['linked']);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(
    'command directory is not a regular directory',
  );
  expect(result.stderr).not.toContain('linked code ran');
  expect(result.status).toBe(1);
});

test.each([
  { names: ['other'], usage: ['crewmill example'] },
  { names: ['example'], usage: ['crewmill example\nsecond line'] },
  { names: ['example'], usage: ['crewmill example\u2028second line'] },
  { names: ['example'], usage: ['crewmill example\u2029second line'] },
  { names: ['example'], usage: ['crewmill example'], installation: 'yes' },
])('the registry refuses an invalid module contract %#', (definition) => {
  const root = fixture();
  writeFileSync(
    join(root, 'commands', 'example.ts'),
    `export default { ...${JSON.stringify(definition)}, run() { throw new Error('handler ran'); } };`,
  );
  const result = run(join(root, 'invoke.ts'), ['example']);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('invalid command module example.ts');
  expect(result.stderr).not.toContain('handler ran');
  expect(result.status).toBe(1);
});

test('a malformed second reference block leaves both files untouched on write', () => {
  const root = fixture();
  for (const file of ['command-reference.ts', 'entry-point.ts', 'README.md'])
    copyFileSync(join(factory, file), join(root, file));
  writeFileSync(
    join(root, 'commands', 'example.ts'),
    "export default { names: ['example'], usage: ['crewmill example'], run() { return 0; } };\n",
  );
  const readme = join(root, 'README.md');
  const main = join(root, 'factory-main.ts');
  const original = readFileSync(readme, 'utf8');
  const damaged = readFileSync(main, 'utf8').replace(
    '// END COMMAND REFERENCE',
    '// missing end',
  );
  writeFileSync(main, damaged);
  const result = run(join(root, 'command-reference.ts'), ['--write']);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'Missing or repeated command reference markers',
  );
  expect(readFileSync(readme, 'utf8')).toBe(original);
  expect(readFileSync(main, 'utf8')).toBe(damaged);
});

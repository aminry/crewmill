import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const scripts = join(import.meta.dirname, '..');
const installer = join(scripts, 'install-commands.sh');
const commands = ['crewmill', 'crewmill-task', 'crewmill-slots'];
const retired = ['factory', 'factory-task', 'factory-slots'];
// The marker the wrappers carried before the rename, from the one file that may spell it.
const retiredMarker = /^retired_marker='(.+)'$/m.exec(
  readFileSync(join(scripts, 'retired-names.sh'), 'utf8'),
)![1]!;
const cutoff = 1_800_000_000;

function installation() {
  const user = join(testTempDir('command-install-'), 'a user');
  const home = join(user, '.local/share/crewmill');
  const bin = join(user, '.local/bin');
  const tools = join(user, 'tools');
  for (const path of [home, bin, tools]) mkdirSync(path, { recursive: true });
  const clock = join(user, 'clock');
  writeFileSync(clock, `${cutoff - 1}\n`);
  standIn(join(tools, 'date'), '#!/bin/sh\ncat "$CLOCK_FILE"\n');
  standIn(
    join(tools, 'node'),
    '#!/bin/sh\nprintf "%s\\n" "$FACTORY_HOME" "$FACTORY_PRODUCT_DIR" "$@"\nexit 17\n',
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: user,
    PATH: tools + ':' + process.env.PATH,
    CLOCK_FILE: clock,
    FACTORY_INSTALLATION: undefined,
  };
  const deadline = join(home, 'legacy-cli-until');
  return {
    user,
    home,
    bin,
    deadline,
    env,
    /** Sets the time the retired names end at, a second ahead of the clock. */
    retire: () => writeFileSync(deadline, `${cutoff}\n`),
    expire: () => writeFileSync(clock, `${cutoff}\n`),
    install: (path = home, ...args: string[]) =>
      spawnSync('bash', [installer, path, ...args], {
        cwd: user,
        env,
        encoding: 'utf8',
      }),
    run: (name: string) =>
      spawnSync(join(bin, name), ['an argument with spaces', '--flag'], {
        env,
        encoding: 'utf8',
      }),
    has: (name: string) => existsSync(join(bin, name)),
    read: (name: string) => readFileSync(join(bin, name), 'utf8'),
    /** The wrappers an installation had before the rename. */
    previous: () => {
      const wrapper = (body: string) =>
        `#!/usr/bin/env bash\n${retiredMarker}\n${body}\n`;
      for (const [name, script] of [
        ['factory', 'factory'],
        ['factory-task', 'task'],
      ])
        writeFileSync(
          join(bin, name!),
          wrapper(
            `exec node ${home.replace(/ /g, '\\ ')}/app/scripts/factory/${script}.ts "$@"`,
          ),
          { mode: 0o755 },
        );
      writeFileSync(
        join(bin, 'factory-slots'),
        wrapper(`exec ${bin.replace(/ /g, '\\ ')}/factory slots "$@"`),
        { mode: 0o755 },
      );
    },
  };
}

test.each(commands)('refuses to replace the symlinked %s command', (name) => {
  const t = installation();
  const target = join(t.user, 'untouched');
  const wrapper = '#!/usr/bin/env bash\n# Crewmill command wrapper\nexit 91\n';
  writeFileSync(target, wrapper);
  symlinkSync(target, join(t.bin, name));

  const result = t.install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${join(t.bin, name)} already exists`);
  expect(readlinkSync(join(t.bin, name))).toBe(target);
  expect(readFileSync(target, 'utf8')).toBe(wrapper);
});

test.each(retired)(
  'refuses to forward %s over an unrelated program, and writes nothing',
  (name) => {
    const t = installation();
    t.retire();
    const unrelated = '#!/bin/sh\nexit 91\n';
    writeFileSync(join(t.bin, name), unrelated, { mode: 0o755 });

    const result = t.install();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join(t.bin, name)} already exists`);
    expect(t.read(name)).toBe(unrelated);
    for (const command of commands) expect(t.has(command)).toBe(false);
  },
);

test('refuses a relative or symlinked home', () => {
  const t = installation();
  const link = join(t.user, 'linked-factory');
  symlinkSync(t.home, link);
  for (const invalid of [basename(t.home), link]) {
    const result = t.install(invalid);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('expected an absolute, real factory home');
  }
  expect(t.has('crewmill')).toBe(false);
});

test('publishes all canonical commands and preserves unrelated commands', () => {
  const t = installation();
  const unrelated = join(t.bin, 'shop-tool');
  const previous = '#!/bin/sh\nexit 91\n';
  writeFileSync(unrelated, previous, { mode: 0o755 });
  const created = t.install();
  expect(created.status, created.stderr).toBe(0);
  // With no deadline there is nothing to forward.
  for (const name of retired) expect(t.has(name)).toBe(false);

  for (const [name, script] of [
    ['crewmill', 'factory'],
    ['crewmill-task', 'task'],
    ['crewmill-slots', 'factory'],
  ] as const) {
    const result = t.run(name);
    expect(result.status).toBe(17);
    expect(result.stdout).toContain(
      join(t.home, `app/scripts/factory/${script}.ts`),
    );
    expect(result.stdout).toContain('an argument with spaces\n--flag\n');
    if (name === 'crewmill-slots') expect(result.stdout).toContain('\nslots\n');
  }
  expect(t.install(t.home, '--uninstall').status).toBe(0);
  for (const name of commands) expect(t.has(name)).toBe(false);
  expect(readFileSync(unrelated, 'utf8')).toBe(previous);
});

test('forwards each retired name, arguments and exit status, until the deadline', () => {
  const t = installation();
  t.previous();
  t.retire();
  const installed = t.install();
  expect(installed.status, installed.stderr).toBe(0);

  for (const [name, replacement] of retired.map(
    (name, index) => [name, commands[index]!] as const,
  )) {
    const before = t.run(name);
    const direct = t.run(replacement);
    expect(before.status).toBe(17);
    expect(before.stdout).toBe(direct.stdout);
    expect(before.stdout).toContain('an argument with spaces\n--flag\n');
  }

  t.expire();
  for (const [name, replacement] of retired.map(
    (name, index) => [name, commands[index]!] as const,
  )) {
    const after = t.run(name);
    expect(after.status).toBe(127);
    expect(after.stderr).toBe(`${name} has expired. Use ${replacement}.\n`);
    expect(t.run(replacement).status).toBe(17);
  }

  const removed = t.install(t.home, '--expire-aliases');
  expect(removed.status, removed.stderr).toBe(0);
  for (const name of retired) expect(t.has(name)).toBe(false);
  for (const name of commands) expect(t.has(name)).toBe(true);
});

test('keeps the aliases before the deadline, and another program at a retired name after it', () => {
  const t = installation();
  t.retire();
  expect(t.install().status).toBe(0);
  expect(t.install(t.home, '--expire-aliases').status).toBe(0);
  for (const name of retired) expect(t.has(name)).toBe(true);

  const unrelated = join(t.bin, 'factory-task');
  writeFileSync(unrelated, '#!/bin/sh\nexit 19\n');
  const target = join(t.user, 'alias-copy');
  renameSync(join(t.bin, 'factory'), target);
  symlinkSync(target, join(t.bin, 'factory'));
  t.expire();
  expect(t.install(t.home, '--expire-aliases').status).toBe(0);
  expect(readFileSync(unrelated, 'utf8')).toBe('#!/bin/sh\nexit 19\n');
  expect(readlinkSync(join(t.bin, 'factory'))).toBe(target);
  expect(t.has('factory-slots')).toBe(false);
});

test('expiry also removes the aliases a product forwards with this deadline, and no other file', () => {
  const t = installation();
  t.retire();
  expect(t.install().status).toBe(0);
  const forwarding = (deadline: string) =>
    `#!/usr/bin/env bash\n# Crewmill forwarding alias\n# until: ${deadline}\n# Acme alias\nexit 0\n`;
  const kept = {
    'other-home': forwarding(join(t.user, 'elsewhere/legacy-cli-until')),
    'quotes-the-alias': `#!/bin/sh\n${forwarding(t.deadline)}`,
    binary: '\u0000'.repeat(4096),
  };
  for (const [name, contents] of Object.entries(kept))
    writeFileSync(join(t.bin, name), contents, { mode: 0o755 });
  writeFileSync(join(t.bin, 'acme-old'), forwarding(t.deadline), {
    mode: 0o755,
  });
  expect(t.install(t.home, '--expire-aliases').status).toBe(0);
  expect(t.has('acme-old')).toBe(true);

  t.expire();
  const removed = t.install(t.home, '--expire-aliases');
  expect(removed.status, removed.stderr).toBe(0);
  expect(removed.stderr).toBe('');
  expect(t.has('acme-old')).toBe(false);
  for (const name of retired) expect(t.has(name)).toBe(false);
  for (const [name, contents] of Object.entries(kept))
    expect(t.read(name)).toBe(contents);
});

test('a refresh adds the commands beside the previous ones and changes none of them', () => {
  const t = installation();
  t.previous();
  // The deadline of an earlier rename must not turn the previous commands into aliases.
  t.retire();
  const before = retired.map((name) => t.read(name));
  const refreshed = t.install(t.home, '--refresh');
  expect(refreshed.status, refreshed.stderr).toBe(0);
  expect(t.run('crewmill-task').stdout).toContain(
    join(t.home, 'app/scripts/factory/task.ts'),
  );
  expect(retired.map((name) => t.read(name))).toEqual(before);
  // Nothing expires what is still the only working copy of a previous command.
  t.expire();
  expect(t.install(t.home, '--expire-aliases').status).toBe(0);
  expect(retired.map((name) => t.read(name))).toEqual(before);
});

test('a refresh keeps the commands current after the move', () => {
  const t = installation();
  t.retire();
  expect(t.install().status).toBe(0);
  const current = t.read('crewmill-task');
  unlinkSync(join(t.bin, 'crewmill-task'));
  const alias = t.read('factory');
  expect(t.install(t.home, '--refresh').status).toBe(0);
  expect(t.read('crewmill-task')).toBe(current);
  expect(t.read('factory')).toBe(alias);
});

test.each(['/extra', '/extra '])(
  'a refresh ignores a command of a home whose path only ends with this one (%j before it)',
  (prefix) => {
    const t = installation();
    const other = prefix + t.home;
    const wrapper =
      '#!/usr/bin/env bash\n# Crewmill command wrapper\n' +
      `exec node --disable-warning=ExperimentalWarning --experimental-strip-types ${other.replace(/ /g, '\\ ')}/app/scripts/factory/factory.ts "$@"\n`;
    writeFileSync(join(t.bin, 'crewmill'), wrapper, { mode: 0o755 });
    const refreshed = t.install(t.home, '--refresh');
    expect(refreshed.status, refreshed.stderr).toBe(0);
    expect(t.read('crewmill')).toBe(wrapper);
    for (const name of ['crewmill-task', 'crewmill-slots'])
      expect(t.has(name)).toBe(false);
  },
);

test.each(['a link', 'a folder'] as const)(
  'refuses a legacy-cli-until that is %s, and writes nothing',
  (kind) => {
    const t = installation();
    if (kind === 'a link') {
      const target = join(t.user, 'deadline-elsewhere');
      writeFileSync(target, `${cutoff}\n`);
      symlinkSync(target, t.deadline);
    } else mkdirSync(t.deadline);
    const result = t.install();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('expected a regular legacy-cli-until file');
    for (const name of [...commands, ...retired])
      expect(t.has(name)).toBe(false);
  },
);

test('a forwarding alias treats a deadline that became a link as expired', () => {
  const t = installation();
  t.previous();
  t.retire();
  expect(t.install().status).toBe(0);
  expect(t.run('factory').status).toBe(17);
  const target = join(t.user, 'later');
  writeFileSync(target, '9999999999\n');
  unlinkSync(t.deadline);
  symlinkSync(target, t.deadline);
  const after = t.run('factory');
  expect(after.status).toBe(127);
  expect(after.stderr).toBe('factory has expired. Use crewmill.\n');
});

test.each(['an unreadable deadline', 'a clock that fails'] as const)(
  'expiry leaves the aliases alone with %s',
  (kind) => {
    const t = installation();
    t.previous();
    t.retire();
    expect(t.install().status).toBe(0);
    t.expire();
    if (kind === 'an unreadable deadline') chmodSync(t.deadline, 0);
    else unlinkSync(join(t.user, 'clock'));
    const removed = t.install(t.home, '--expire-aliases');
    expect(removed.status, removed.stderr).toBe(0);
    for (const name of retired) expect(t.has(name)).toBe(true);
  },
);

test('a failed publish leaves no temporary file in the command folder', () => {
  const t = installation();
  writeFileSync(join(t.user, 'tools/mv'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
  const result = t.install();
  expect(result.status).not.toBe(0);
  expect(readdirSync(t.bin)).toEqual([]);
});

test.each(['no commands', "another home's commands"] as const)(
  'a refresh writes nothing where there are %s',
  (scenario) => {
    const t = installation();
    if (scenario === "another home's commands") {
      t.previous();
      t.retire();
    }
    const elsewhere = join(t.user, 'elsewhere');
    mkdirSync(elsewhere);
    const refreshed = t.install(
      scenario === 'no commands' ? t.home : elsewhere,
      '--refresh',
    );
    expect(refreshed.status, refreshed.stderr).toBe(0);
    for (const name of commands) expect(t.has(name)).toBe(false);
  },
);

test('uninstall removes the commands and the aliases', () => {
  const t = installation();
  t.retire();
  expect(t.install().status).toBe(0);
  expect(t.install(t.home, '--uninstall').status).toBe(0);
  for (const name of [...commands, ...retired]) expect(t.has(name)).toBe(false);
});

test('a named installation has commands and aliases of its own only', () => {
  const t = installation();
  t.env.FACTORY_INSTALLATION = 'demo';
  t.retire();
  const installed = t.install();
  expect(installed.status, installed.stderr).toBe(0);
  for (const name of ['crewmill-demo', 'crewmill-task-demo'])
    expect(t.has(name)).toBe(true);
  expect(t.run('factory-demo').status).toBe(17);
  expect(t.run('factory-task-demo').stdout).toContain(
    join(t.home, 'app/scripts/factory/task.ts'),
  );
  for (const name of [...commands, ...retired]) expect(t.has(name)).toBe(false);
});

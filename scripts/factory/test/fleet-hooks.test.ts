import { once } from 'node:events';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { ProjectFile } from '../project-types.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

const cli = resolve(import.meta.dirname, '../factory.ts');

function setup(status = 0, declare = true) {
  const home = testTempDir('fleet-hooks-');
  const calls = join(home, 'calls.jsonl');
  const yaml = parse(defaultProjectYaml()) as ProjectFile;
  const verb = 'host-offline';
  yaml.ops.scheduled = yaml.ops.scheduled.filter((hook) => hook.id !== verb);
  if (declare)
    yaml.ops.scheduled.push({
      id: verb,
      source: 'product',
      entrypoint: `ops/${verb}.mjs`,
      trigger: 'collect-tick',
    });
  const product = projectFixture(join(home, 'product'), stringify(yaml));
  mkdirSync(join(product, 'ops'));
  const entry = join(product, 'ops', `${verb}.mjs`);
  writeFileSync(
    entry,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify([${JSON.stringify(verb)}, ...process.argv.slice(2)]) + '\\n');
console.log(${JSON.stringify(verb)});
process.exitCode = ${status};
`,
  );
  fixtureGit(product, 'add', 'ops');
  fixtureGit(product, 'commit', '-qm', 'fixture hooks');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  // Neither the real gh nor a messaging tool is available to a child.
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const tool of ['gh', 'aws', 'paseo']) {
    standIn(join(bin, tool), '#!/bin/sh\nexit 99\n');
  }
  const env = {
    HOME: home,
    FACTORY_HOME: home,
    FACTORY_PRODUCT_DIR: product,
    PATH: `${bin}:/usr/bin:/bin`,
  };
  const run = (verb: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--experimental-strip-types', cli, verb, ...args],
      {
        env,
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
  return { bin, calls, entry, env, home, product, run };
}

test.each([0, 1])(
  'the reporter invokes one reviewed hook and preserves exit status %i',
  (status) => {
    const { calls, home, run } = setup(status);
    const result = run('host-offline', '--write');
    expect([result.status, result.stdout, result.stderr]).toEqual([
      status,
      'host-offline\n',
      '',
    ]);
    expect(
      readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([['host-offline', home, '--write']]);
  },
);

test('a project with no host-offline declaration passes quietly without starting the reporter', () => {
  const { calls, run } = setup(0, false);
  const result = run('host-offline', '--write');
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(existsSync(calls)).toBe(false);
});

function landHook(fixture: ReturnType<typeof setup>) {
  const { entry, home, product } = fixture;
  const remote = join(home, 'remote.git');
  const deployed = fixtureGit(product, 'rev-parse', 'HEAD');
  fixtureGit(home, 'clone', '--quiet', '--bare', product, remote);
  fixtureGit(product, 'remote', 'add', 'origin', remote);
  writeFileSync(
    entry,
    readFileSync(entry, 'utf8').replace(
      'console.log(',
      'console.log("landed hook"); console.log(',
    ),
  );
  fixtureGit(product, 'add', 'ops');
  fixtureGit(product, 'commit', '-qm', 'Land a change to the hook');
  const landed = fixtureGit(product, 'rev-parse', 'HEAD');
  fixtureGit(product, 'push', '--quiet', 'origin', 'main');
  fixtureGit(product, 'checkout', '--quiet', '--detach', deployed);
  fixtureGit(product, 'fetch', '--quiet', 'origin', 'main');
  return { deployed, landed };
}

test('the next collect tick runs a landed hook while its updater stamp is fresh', () => {
  const fixture = setup();
  const { bin, calls, env, home, product } = fixture;
  const { landed } = landHook(fixture);
  const app = join(home, 'app');
  mkdirSync(join(home, 'release'));
  symlinkSync(join(home, 'release'), app);
  writeFileSync(join(home, 'app-updated'), '');
  // Run the real CLI for host-offline and load real project settings.
  // Suppress the other jobs before they can collect or act on external data.
  standIn(
    join(bin, 'node'),
    `#!/bin/bash
case "$*" in
  *"/factory.ts host-offline "*) ;;
  *"/factory.ts "*) exit 0 ;;
esac
exec "$FACTORY_TEST_NODE" "$@"
`,
  );

  const tick = resolve(import.meta.dirname, '../tick.sh');
  const result = spawnSync('/bin/bash', [tick], {
    env: { ...env, FACTORY_TEST_NODE: process.execPath },
    encoding: 'utf8',
    timeout: 15_000,
  });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('the host-offline pass failed');
  expect(result.stderr).toBe('');
  expect(result.stdout.match(/^landed hook$/gm)).toHaveLength(1);
  expect(JSON.parse(readFileSync(calls, 'utf8'))).toEqual([
    'host-offline',
    home,
    '--write',
  ]);
  expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(landed);
});

test.each(['dirty', 'outside the reviewed branch', 'bad path'] as const)(
  'a pending landing logs %s and leaves the product checkout and hook alone',
  (reason) => {
    const fixture = setup();
    const { calls, entry, product, run } = fixture;
    landHook(fixture);
    const settings = join(product, '.factory/project.yml');
    if (reason === 'dirty') {
      writeFileSync(settings, '# local change\n', { flag: 'a' });
    } else if (reason === 'outside the reviewed branch') {
      fixtureGit(
        product,
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'Diverge',
      );
    } else {
      const invalid = entry.replace('.mjs', '-local.mjs');
      writeFileSync(invalid, readFileSync(entry, 'utf8'));
      unlinkSync(entry);
      symlinkSync(invalid, entry);
    }
    const head = fixtureGit(product, 'rev-parse', 'HEAD');
    const status = fixtureGit(product, 'status', '--porcelain');

    const result = run('host-offline', '--write');

    expect([result.status, result.stdout, result.stderr]).toEqual([
      1,
      '',
      `host-offline hook could not start (${reason})\n`,
    ]);
    expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(head);
    expect(fixtureGit(product, 'status', '--porcelain')).toBe(status);
    expect(existsSync(calls)).toBe(false);
  },
);

test.each(['project', 'installation'])(
  'a busy updater holding the %s lock leaves the checkout behind and names the refusal',
  (owner) => {
    const fixture = setup();
    const { calls, env, home, product } = fixture;
    const { deployed } = landHook(fixture);
    // Several projects share one installation, and update.sh locks that.
    const locked =
      owner === 'project' ? home : testTempDir('fleet-installation-');
    const inherited =
      owner === 'project' ? {} : { FACTORY_INSTALLATION_HOME: locked };
    // Apple's launcher can warn about DARWIN_USER_TEMP_DIR in a sandbox.
    // Start the lock holder directly so its stderr stays part of the check.
    const python = execFileSync(
      'python3',
      ['-I', '-c', 'import sys; print(sys.executable)'],
      { env, encoding: 'utf8', stdio: 'pipe', timeout: 15_000 },
    ).trim();
    const result = spawnSync(
      python,
      [
        '-I',
        '-c',
        [
          'import fcntl, subprocess, sys',
          'with open(sys.argv[1], "a") as lock:',
          '    fcntl.flock(lock, fcntl.LOCK_EX)',
          '    sys.exit(subprocess.call(sys.argv[2:]))',
        ].join('\n'),
        join(locked, 'app-update.lock'),
        process.execPath,
        '--experimental-strip-types',
        cli,
        'host-offline',
        '--write',
      ],
      { env: { ...env, ...inherited }, encoding: 'utf8', timeout: 15_000 },
    );

    expect([result.status, result.stdout, result.stderr]).toEqual([
      1,
      '',
      'host-offline hook could not start (behind)\n',
    ]);
    expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(deployed);
    expect(existsSync(calls)).toBe(false);
  },
);

test.each(['symlinked', 'explicit'])(
  'hook recovery leaves a %s alternate checkout untouched',
  (configuration) => {
    const fixture = setup();
    const { calls, env, home, product, run } = fixture;
    const { deployed } = landHook(fixture);
    const alternate = join(home, 'alternate');
    renameSync(product, alternate);
    if (configuration === 'symlinked') symlinkSync(alternate, product);
    else env.FACTORY_PRODUCT_DIR = alternate;

    const result = run('host-offline', '--write');

    expect([result.status, result.stdout, result.stderr]).toEqual([
      1,
      '',
      'host-offline hook could not start (behind)\n',
    ]);
    expect(fixtureGit(alternate, 'rev-parse', 'HEAD')).toBe(deployed);
    expect(existsSync(calls)).toBe(false);
  },
);

test('hook recovery does not move a named branch', () => {
  const fixture = setup();
  const { calls, product, run } = fixture;
  const { deployed } = landHook(fixture);
  fixtureGit(product, 'switch', '--quiet', '-c', 'keep-local-branch');

  const result = run('host-offline', '--write');

  expect([result.status, result.stdout, result.stderr]).toEqual([
    1,
    '',
    'host-offline hook could not start (behind)\n',
  ]);
  expect(fixtureGit(product, 'symbolic-ref', '--short', 'HEAD')).toBe(
    'keep-local-branch',
  );
  expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(deployed);
  expect(existsSync(calls)).toBe(false);
});

test('hook recovery preserves an untracked file and names the refusal', () => {
  const fixture = setup();
  const { calls, product, run } = fixture;
  const { deployed } = landHook(fixture);
  const untracked = join(product, 'local-notes.txt');
  writeFileSync(untracked, 'local notes');

  const result = run('host-offline', '--write');

  expect([result.status, result.stdout, result.stderr]).toEqual([
    1,
    '',
    'host-offline hook could not start (dirty)\n',
  ]);
  expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(deployed);
  expect(readFileSync(untracked, 'utf8')).toBe('local notes');
  expect(existsSync(calls)).toBe(false);
});

test('the recovery helper refuses a snapshot superseded on the default branch', () => {
  const fixture = setup();
  const { calls, entry, env, home, product } = fixture;
  const { deployed, landed } = landHook(fixture);
  fixtureGit(product, 'checkout', '--quiet', '--detach', landed);
  fixtureGit(
    product,
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'Advance main',
  );
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  fixtureGit(product, 'checkout', '--quiet', '--detach', deployed);

  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      resolve(import.meta.dirname, '../ops-hook.ts'),
      home,
      relative(product, entry),
      landed,
    ],
    { env, encoding: 'utf8', timeout: 15_000 },
  );

  expect([result.status, result.stdout, result.stderr]).toEqual([
    1,
    'behind',
    '',
  ]);
  expect(fixtureGit(product, 'rev-parse', 'HEAD')).toBe(deployed);
  expect(existsSync(calls)).toBe(false);
});

function intervalFixture(script: string) {
  const fixture = setup();
  const { product, bin } = fixture;
  const settings = parse(defaultProjectYaml()) as ProjectFile;
  const hook = settings.ops.scheduled.find(({ id }) => id === 'runner-fleet');
  expect(hook?.trigger).toBe('interval');
  const entry = join(product, hook!.entrypoint);
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, script);
  fixtureGit(product, 'add', hook!.entrypoint);
  fixtureGit(product, 'commit', '-qm', 'Add interval trace');
  fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  symlinkSync(process.execPath, join(bin, 'node'));
  return fixture;
}

test('the fleet interval tick invokes its declared product entrypoint once', () => {
  const { calls, env, home, product } = intervalFixture(
    'printf "%s\\n" "$PWD" "$@" > "$FLEET_CALLS.args"\nprintf "start\\n" >> "$FLEET_CALLS"\n',
  );
  // Above both platforms' PID ranges, within the signed kill(2) range.
  writeFileSync(join(home, '.fleet-tick-99999999-1'), '');
  const config = join(home, 'config with spaces');
  const result = spawnSync(
    '/bin/bash',
    [resolve(import.meta.dirname, '../fleet/tick.sh')],
    {
      env: { ...env, FLEET_CALLS: calls, FACTORY_FLEET_CONFIG: config },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect([result.status, result.stdout, result.stderr]).toEqual([0, '', '']);
  expect(readFileSync(calls, 'utf8')).toBe('start\n');
  expect(
    readdirSync(home).filter((name) => name.startsWith('.fleet-tick-')),
  ).toEqual([]);
  expect(
    readFileSync(calls + '.args', 'utf8')
      .trimEnd()
      .split('\n'),
  ).toEqual([product, 'tick', home, config, cli]);
});

test('fleet shows a live tick wait on stderr and preserves the foreground exit code', async () => {
  const { env, home } = intervalFixture(`
if [ "$1" = run ]; then
  echo status
  exit 3
fi
exec python3 -c '
import os, time
print("waiting", flush=True)
deadline = time.monotonic() + 20
while not os.path.exists("release") and time.monotonic() < deadline:
    time.sleep(0.05)
' private-argument
`);
  const tick = spawn(process.execPath, [cli, 'fleet-tick'], { env });
  const finished = once(tick, 'close');
  try {
    // Wait for the child to be visible to ps before taking the snapshot.
    const first = await Promise.race([once(tick.stdout, 'data'), finished]);
    expect(String(first[0])).toBe('waiting\n');
    const result = spawnSync(process.execPath, [cli, 'fleet'], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect([result.status, result.stdout]).toEqual([3, 'status\n']);
    expect(result.stderr).toMatch(
      /^fleet tick \d+s, step runner-fleet\/python3 waiting \d+s\n$/,
    );
  } finally {
    writeFileSync(join(home, 'product', 'release'), '');
    await finished;
  }
  expect(tick.exitCode).toBe(0);
});

// The host registry of the remote runtime (docs/plans/remote-runtime.md,
// "Hosts" and "The interface"): installation-settings.json lists remote hosts
// under a schema and only with the standalone runtime, every spec and listing
// carries an optional host that defaults to local, the Paseo runtime refuses
// any other, and `crewmill hosts` lists them.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { hostsCommand } from '../hosts-command.ts';
import type { RunResult, Runner } from '../runner.ts';
import { createPaseoRuntime, paseoRunArgs } from '../runtime/paseo.ts';
import {
  hostOf,
  LOCAL_HOST,
  RUNTIME_KINDS,
  RuntimeError,
  type SessionSpec,
  type WorkspaceSpec,
} from '../runtime/runtime.ts';
import schema from '../runtime/installation-settings.schema.json' with { type: 'json' };
import {
  HOST_ROLES,
  InstallationSettingsError,
  installationSettingsPath,
  parseInstallationSettings,
  readInstallationSettings,
  writeInstallationSettings,
  type RemoteHost,
} from '../runtime/settings.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';
import { ROLES_FILE } from '../runtime/standalone/roles.ts';

const build: RemoteHost = {
  name: 'build-1',
  ssh: 'crewmill-runner@build-1.example',
  maxTurns: 6,
  roles: ['builder', 'review'],
  providers: ['claude', 'codex'],
  diskBudgetGb: 15,
  diskStopPct: 88,
  cpuQuotaPct: 800,
  nice: 10,
  memoryMaxGb: 32,
};
const small: RemoteHost = {
  name: 'build-2',
  ssh: 'build-2',
  maxTurns: 1,
  roles: ['review'],
  providers: ['codex'],
};

const settings = (value: unknown) => JSON.stringify(value);
const standalone = (hosts: unknown) =>
  settings({ version: 1, runtime: 'standalone', hosts });

/** The message a settings text is refused with. */
function refusal(text: string): string {
  try {
    parseInstallationSettings(text);
  } catch (error) {
    expect(error).toBeInstanceOf(InstallationSettingsError);
    return (error as Error).message;
  }
  throw new Error(`not refused: ${text}`);
}

describe('installation-settings.json lists remote hosts', () => {
  test('a hosts list with name, ssh, maxTurns, roles, providers and the owner limits reads back as written', () => {
    expect(parseInstallationSettings(standalone([build, small]))).toEqual({
      version: 1,
      runtime: 'standalone',
      hosts: [build, small],
    });
    // An empty list is no hosts, on either runtime.
    expect(
      parseInstallationSettings(
        settings({ version: 1, runtime: 'paseo', hosts: [] }),
      ).hosts,
    ).toEqual([]);
    expect(parseInstallationSettings(settings({ version: 1 })).hosts).toEqual(
      [],
    );
  });

  test('hosts are refused unless the runtime is standalone', () => {
    const message =
      'installation-settings.json: hosts are listed, so runtime must be standalone (the paseo runtime runs every session on this host)';
    expect(
      refusal(settings({ version: 1, runtime: 'paseo', hosts: [build] })),
    ).toBe(message);
    // An omitted runtime is paseo.
    expect(refusal(settings({ version: 1, hosts: [build] }))).toBe(message);
  });

  test('the schema refuses each field out of its range, with a message that names the field', () => {
    const one = (change: Record<string, unknown>) =>
      refusal(standalone([{ ...small, ...change }]));
    const bare = (field: string) => {
      const host: Record<string, unknown> = { ...small };
      delete host[field];
      return refusal(standalone([host]));
    };
    const prefix = 'installation-settings.json: ';
    expect(refusal(standalone({}))).toBe(`${prefix}hosts must be a list`);
    for (const field of ['name', 'ssh', 'maxTurns', 'roles', 'providers'])
      expect(bare(field)).toBe(`${prefix}hosts[0] needs ${field}`);
    expect(one({ name: 'local' })).toBe(
      `${prefix}hosts[0].name must not be local, the name of the installation's own host`,
    );
    for (const name of ['Build', '1build', 'build_1', 'b'.repeat(41), ''])
      expect(one({ name })).toBe(
        `${prefix}hosts[0].name must be a lowercase name: a letter, then letters, digits or hyphens, at most 40`,
      );
    // Nothing an SSH client would read as an option or a second word.
    for (const ssh of [
      '-oProxyCommand=touch /tmp/x',
      'user@-host',
      'two words',
      'host\nnext',
      'user@host:22',
      'ssh://build-1.example',
      '',
    ])
      expect(one({ ssh })).toBe(
        `${prefix}hosts[0].ssh must be an SSH destination: a host name, an address or a Host alias, with an optional user@ in front`,
      );
    for (const ssh of ['build-1', 'runner@192.0.2.7', 'runner_1@build.example'])
      expect(
        parseInstallationSettings(standalone([{ ...small, ssh }])).hosts,
      ).toHaveLength(1);
    expect(one({ maxTurns: 0 })).toBe(
      `${prefix}hosts[0].maxTurns must be >= 1`,
    );
    expect(one({ maxTurns: 65 })).toBe(
      `${prefix}hosts[0].maxTurns must be <= 64`,
    );
    expect(one({ maxTurns: 1.5 })).toBe(
      `${prefix}hosts[0].maxTurns must be a whole number`,
    );
    expect(one({ roles: ['lead'] })).toBe(
      `${prefix}hosts[0].roles[0] must be one of builder, review`,
    );
    expect(one({ roles: [] })).toBe(
      `${prefix}hosts[0].roles needs at least 1 entry`,
    );
    expect(one({ roles: ['review', 'review'] })).toBe(
      `${prefix}hosts[0].roles names an entry twice`,
    );
    expect(one({ providers: ['paseo'] })).toBe(
      `${prefix}hosts[0].providers[0] must be one of claude, codex, antigravity, gemini`,
    );
    expect(one({ diskBudgetGb: 0 })).toBe(
      `${prefix}hosts[0].diskBudgetGb must be > 0`,
    );
    expect(one({ diskStopPct: 101 })).toBe(
      `${prefix}hosts[0].diskStopPct must be <= 100`,
    );
    expect(one({ cpuQuotaPct: 0 })).toBe(
      `${prefix}hosts[0].cpuQuotaPct must be >= 1`,
    );
    expect(one({ nice: -1 })).toBe(`${prefix}hosts[0].nice must be >= 0`);
    expect(one({ nice: 20 })).toBe(`${prefix}hosts[0].nice must be <= 19`);
    expect(one({ memoryMaxGb: '32' })).toBe(
      `${prefix}hosts[0].memoryMaxGb must be a number`,
    );
    expect(one({ port: 22 })).toBe(
      `${prefix}hosts[0] has an unknown field port (the fields are name, ssh, maxTurns, roles, providers, diskBudgetGb, diskStopPct, cpuQuotaPct, nice, memoryMaxGb)`,
    );
    // Several errors at once: the first three.
    expect(one({ name: 'local', maxTurns: 0, nice: 99, port: 1 })).toBe(
      `${prefix}hosts[0] has an unknown field port (the fields are name, ssh, maxTurns, roles, providers, diskBudgetGb, diskStopPct, cpuQuotaPct, nice, memoryMaxGb); hosts[0].name must not be local, the name of the installation's own host; hosts[0].maxTurns must be >= 1`,
    );
  });

  test('two hosts of one name are refused', () => {
    expect(refusal(standalone([small, { ...build, name: 'build-2' }]))).toBe(
      'installation-settings.json: hosts[1].name build-2 names a host listed before it',
    );
  });

  test("the schema's runtimes, roles and providers are the code's", () => {
    expect(schema.properties.runtime.enum).toEqual([...RUNTIME_KINDS]);
    expect(schema.$defs.host.properties.roles.items.enum).toEqual([
      ...HOST_ROLES,
    ]);
    expect(schema.$defs.host.properties.providers.items.enum).toEqual(
      Object.keys(STANDALONE_ADAPTERS),
    );
  });

  test('a write keeps the hosts the file lists, writes none when there are none, and is refused over a file it cannot read', () => {
    const home = testTempDir('remote-hosts-write-');
    const path = installationSettingsPath(home);
    writeInstallationSettings(home, { runtime: 'standalone' });
    // An installation without hosts keeps the file it had.
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      version: 1,
      runtime: 'standalone',
    });
    expect(
      writeInstallationSettings(home, {
        runtime: 'standalone',
        hosts: [build],
      }),
    ).toEqual({ version: 1, runtime: 'standalone', hosts: [build] });
    // Writing the runtime again keeps them.
    writeInstallationSettings(home, { runtime: 'standalone' });
    expect(readInstallationSettings(home).hosts).toEqual([build]);
    // Paseo cannot be written beside them, and the file stays.
    expect(() => writeInstallationSettings(home, { runtime: 'paseo' })).toThrow(
      'hosts are listed, so runtime must be standalone',
    );
    expect(readInstallationSettings(home).hosts).toEqual([build]);
    // Removing them takes an explicit empty list.
    writeInstallationSettings(home, { runtime: 'paseo', hosts: [] });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      version: 1,
      runtime: 'paseo',
    });
    // A damaged file's hosts are not dropped by a write that keeps them.
    writeFileSync(path, standalone([{ ...build, maxTurns: 0 }]));
    expect(() =>
      writeInstallationSettings(home, { runtime: 'standalone' }),
    ).toThrow(InstallationSettingsError);
    expect(readFileSync(path, 'utf8')).toBe(
      standalone([{ ...build, maxTurns: 0 }]),
    );
  });
});

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });

describe('specs and listings carry a host, local when omitted', () => {
  test('hostOf reads an omitted host as local', () => {
    expect(LOCAL_HOST).toBe('local');
    expect(hostOf({})).toBe('local');
    expect(hostOf({ host: 'build-1' })).toBe('build-1');
  });

  test('the Paseo runtime refuses a session or workspace on any host but local, and runs nothing', () => {
    const calls: string[][] = [];
    const run: Runner = (command, args) => {
      calls.push([command, ...args]);
      return args[0] === 'workspace'
        ? ok(JSON.stringify({ workspaceId: 'wks_1', cwd: '/work' }))
        : ok('{"agentId":"0f8f1a3e-1111-4222-8333-944455556666"}\n');
    };
    const runtime = createPaseoRuntime(run);
    const spec: SessionSpec = {
      role: 'reviewer',
      entry: { provider: 'claude' },
      workspace: 'wks_1',
      prompt: 'review',
    };
    const workspace: WorkspaceSpec = {
      isolation: 'local',
      path: '/work',
      project: 'project-1',
      title: 'review',
    };
    const notImplemented = (act: () => unknown, what: string, host: string) => {
      try {
        act();
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeError);
        expect((error as RuntimeError).reason).toBe('not-implemented');
        expect((error as Error).message).toBe(
          `the paseo runtime runs ${what} only on this installation's host (local), not on ${JSON.stringify(host)}`,
        );
        return;
      }
      throw new Error('not refused');
    };
    for (const host of ['build-1', '']) {
      notImplemented(() => runtime.start({ ...spec, host }), 'sessions', host);
      notImplemented(
        () => runtime.describe({ kind: 'start', spec: { ...spec, host } }),
        'sessions',
        host,
      );
      notImplemented(
        () => runtime.workspace.create({ ...workspace, host }),
        'workspaces',
        host,
      );
      notImplemented(
        () =>
          runtime.describe({
            kind: 'workspace.create',
            spec: { ...workspace, host },
          }),
        'workspaces',
        host,
      );
    }
    expect(calls).toEqual([]);
    // `local`, named or not, runs the same command as before.
    expect(paseoRunArgs({ ...spec, host: 'local' })).toEqual(
      paseoRunArgs(spec),
    );
    expect(runtime.start({ ...spec, host: 'local' }).id).toBe(
      '0f8f1a3e-1111-4222-8333-944455556666',
    );
    expect(runtime.workspace.create({ ...workspace, host: 'local' }).id).toBe(
      'wks_1',
    );
    expect(calls).toHaveLength(2);
  });
});

describe('crewmill hosts', () => {
  const runHosts = (home: string, args: string[] = []) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = hostsCommand(args, {
      env: { FACTORY_INSTALLATION_HOME: home, VITEST: '1' },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err };
  };

  test('an installation with no hosts lists only local, as before', () => {
    const home = testTempDir('remote-hosts-none-');
    expect(runHosts(home)).toEqual({
      code: 0,
      out: [
        "local: this installation's host; Paseo runs every session here",
        'no remote hosts: installation-settings.json lists none, so every session runs on local',
      ],
      err: [],
    });
    writeInstallationSettings(home, { runtime: 'standalone' });
    writeFileSync(join(home, ROLES_FILE), '{"version":1,"maxTurns":3}');
    expect(runHosts(home, ['list']).out).toEqual([
      "local: this installation's host; 3 turns at once (runtime-roles.json); every role",
      'no remote hosts: installation-settings.json lists none, so every session runs on local',
    ]);
  });

  test('lists each configured host with its cap, roles, providers and limits, and --json the same', () => {
    const home = testTempDir('remote-hosts-list-');
    writeInstallationSettings(home, {
      runtime: 'standalone',
      hosts: [build, small],
    });
    expect(runHosts(home)).toEqual({
      code: 0,
      out: [
        "local: this installation's host; 4 turns at once (runtime-roles.json); every role",
        'build-1: ssh crewmill-runner@build-1.example; 6 turns at once; roles builder, review; providers claude, codex; runner home under 15 GB, no new turn above 88% disk use, CPU quota 800%, nice 10, memory under 32 GB',
        'build-2: ssh build-2; 1 turn at once; roles review; providers codex',
      ],
      err: [],
    });
    const json = runHosts(home, ['list', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out.join('\n'))).toEqual({
      runtime: 'standalone',
      local: { name: 'local', maxTurns: 4 },
      hosts: [build, small],
    });
    // A roles file that does not parse is named, not a failed listing.
    writeFileSync(join(home, ROLES_FILE), '{');
    expect(runHosts(home).out[0]).toMatch(
      /^local: this installation's host; turn cap unreadable \(runtime-roles\.json: .+\); every role$/,
    );
  });

  test('a settings file it cannot read fails with the reason, and unknown arguments with the usage', () => {
    const home = testTempDir('remote-hosts-bad-');
    writeFileSync(
      installationSettingsPath(home),
      settings({ version: 1, runtime: 'paseo', hosts: [small] }),
    );
    expect(runHosts(home)).toEqual({
      code: 1,
      out: [],
      err: [
        'crewmill hosts: installation-settings.json: hosts are listed, so runtime must be standalone (the paseo runtime runs every session on this host)',
      ],
    });
    for (const args of [['trust'], ['--json', 'x'], ['list', 'list']])
      expect(runHosts(home, args)).toEqual({
        code: 2,
        out: [],
        err: ['usage: crewmill hosts [list] [--json]'],
      });
  });
});

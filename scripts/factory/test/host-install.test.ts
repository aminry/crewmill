import { existsSync } from 'node:fs';
import { permitsHead } from '../relay/git-probe.ts';
import { spawnSync } from 'node:child_process';
import {
  installHost,
  receipt,
  recordInstall,
  releaseId,
} from '../host-install.ts';
import {
  updateDue,
  updateRunner,
  upgradeMessage,
  updateExitCode,
} from '../relay/upgrade.ts';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi, afterEach } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { RemoteHost } from '../runtime/settings.ts';
import { buildId, checkHost, scan, trust, limitsOf } from '../host-install.ts';
import { approvalReason } from '../setup/approval.ts';
import { hostsStep } from '../setup/steps/hosts.ts';
import type { SetupStep } from '../setup/step.ts';

const host: RemoteHost = {
  ssh: 'runner@build',
  name: 'build',
  providers: ['codex', 'claude'],
  roles: ['builder'],
  maxTurns: 2,
  cpuQuotaPct: 200,
  memoryMaxGb: 3,
  nice: 8,
  diskBudgetGb: 8,
  diskStopPct: 90,
};
const ssh = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawnSync: (cmd: string, args: string[], options: unknown) =>
      cmd === 'ssh' || cmd === 'ssh-keyscan'
        ? ssh(cmd, args, options)
        : original.spawnSync(cmd, args, options as never),
  };
});
afterEach(() => {
  ssh.mockReset();
});

function machine() {
  const home = testTempDir('hosts-');
  let key = 'A'.repeat(68);
  const facts = {
    forced: 'default',
    user: 'runner',
    platform: 'linux',
    node: '24.0.0',
    scheduler: true,
    git: true,
    lsof: true,
    pnpm: true,
    installed: true,
  };
  const reply = {
    daemon: true,
    clients: true,
    protocol: 1,
    build: buildId(host),
    checks: [true, true],
    gb: 3.75,
    usedPct: 88,
    relay: true,
    gitProbe: true,
  };
  ssh.mockImplementation((cmd: string, args: string[]) => {
    if (cmd === 'ssh-keyscan')
      return {
        status: 0,
        stdout: '# OpenSSH server\nbuild ssh-ed25519 ' + key + '\n',
      };
    if (args[0] === '-G')
      return { status: 0, stdout: 'hostname build\nport 22\nuser runner\n' };
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('GlobalKnownHostsFile=none');
    expect(args).toContain('none');
    if (!readFileSync(join(home, 'hosts/known_hosts'), 'utf8').includes(key))
      return {
        status: 255,
        stderr: Buffer.from('REMOTE HOST IDENTIFICATION HAS CHANGED'),
      };
    return {
      status: 0,
      stdout: Buffer.from(
        JSON.stringify(args.at(-1) === 'false' ? facts : reply),
      ),
    };
  });
  return {
    home,
    facts,
    reply,
    rotate: () => {
      key = 'B'.repeat(68);
    },
    check: () => checkHost(home, host, {}),
  };
}

test('a scan proposes a fingerprint, only a confirmed fingerprint pins, changed keys stop every install', () => {
  const { home, check, rotate } = machine();
  expect(installHost(home, host, {}).ok).toBe(false);
  expect(
    ssh.mock.calls.some(
      ([cmd, args]) =>
        cmd === 'ssh' &&
        args.some((word: string) => word.startsWith('crewmill-runner ')),
    ),
  ).toBe(false);
  const initial = scan(host);
  expect(check().lines.join(' ')).toContain(initial.fingerprint);
  expect(() => trust(home, host, 'SHA256:mismatch')).toThrow(/mismatch/);
  trust(home, host, initial.fingerprint);
  expect(check().ok).toBe(true);
  rotate();
  // The successful health check above used the runner. Count only
  // connections made after the rotation for the changed-key refusal.
  ssh.mockClear();
  expect(installHost(home, host, {}).ok).toBe(false);
  expect(
    ssh.mock.calls
      .flatMap(([, args]) => args)
      .some((arg: string) => arg.startsWith('crewmill-runner ')),
  ).toBe(false);
  expect(check()).toMatchObject({
    ok: false,
    install: false,
    lines: [expect.stringMatching(/key changed/)],
  });
  expect(() => trust(home, host, initial.fingerprint)).toThrow();
  const next = scan(host);
  trust(home, host, next.fingerprint);
  expect(readFileSync(join(home, 'hosts', 'known_hosts'), 'utf8')).toBe(
    next.line + '\n',
  );
  expect(check().ok).toBe(true);
});

test('doctor names each missing manual step, reports the disk thresholds and never prints host output', () => {
  const { home, check, reply, facts } = machine();
  trust(home, host, scan(host).fingerprint);
  facts.forced = 'wrong';
  expect(check().install).toBe(false);
  facts.forced = 'default';
  facts.lsof = false;
  const missing = check();
  expect(missing).toMatchObject({ ok: false, install: false });
  expect(missing.lines.join(' ')).toContain('lsof');
  facts.lsof = true;
  facts.installed = false;
  expect(check()).toMatchObject({ install: true, ok: false });
  facts.installed = true;
  Object.assign(reply, {
    checks: [true, false],
    gb: 9,
    usedPct: 90,
    gitProbe: false,
    secret: 'do-not-display',
  });
  const result = check();
  expect(result).toMatchObject({ ok: false, install: false });
  const text = result.lines.join('\n');
  expect(text).toContain('codex: signed in');
  expect(text).toContain('claude auth login');
  expect(text).toContain('git ls-remote');
  expect(text).toContain('9.00 GB / 8 GB');
  expect(text).toContain('90%');
  expect(text).not.toContain('do-not-display');
  reply.relay = false;
  expect(check().lines.join(' ')).toContain('relay round trip failed');
  reply.protocol = 2;
  expect(check().install).toBe(true);
  reply.protocol = 1;
  reply.build = 'old';
  expect(check().install).toBe(true);
});

test('only scheduler and disk limits accompany the release, and setup previews the two approved jobs', async () => {
  expect(JSON.parse(limitsOf(host))).toEqual({
    diskBudgetGb: 8,
    diskStopPct: 90,
    cpuQuotaPct: 200,
    nice: 8,
    memoryMaxGb: 3,
  });
  expect(buildId({ ...host, nice: 9 })).not.toBe(buildId(host));
  const { home, facts } = machine();
  facts.installed = false;
  trust(home, host, scan(host).fingerprint);
  writeFileSync(
    join(home, 'installation-settings.json'),
    JSON.stringify({ version: 1, runtime: 'standalone', hosts: [host] }),
  );
  const folder = join(home, 'app/scripts/factory/relay');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'install.sh'), '');
  const detected = await hostsStep.detect({ home, env: {} } as Parameters<
    typeof hostsStep.detect
  >[0]);
  const changes = hostsStep.plan(detected, {});
  expect(changes).toMatchObject([
    { command: 'bash', args: [join(folder, 'install.sh'), 'on'] },
    { command: 'crewmill', args: ['hosts', 'install', 'build'] },
  ]);
  expect(approvalReason(hostsStep as SetupStep, changes)).toContain(
    'runner jobs',
  );
});

test('the first deferred transfer uses a tracked archive only and leaves the destination ineligible', () => {
  const { home, facts } = machine();
  facts.installed = false;
  trust(home, host, scan(host).fingerprint);
  const simulate = ssh.getMockImplementation()!;
  let archive: Buffer | undefined;
  let status = 75;
  let reason = 'deferred';
  ssh.mockImplementation(
    (command: string, args: string[], options: { input: Buffer }) => {
      if (args.at(-1)?.startsWith('crewmill-runner repair ')) {
        archive = options.input;
        return { status, stdout: Buffer.from(reason) };
      }
      return simulate(command, args, options);
    },
  );
  expect(() => installHost(home, host, {})).toThrow(/deferred/);
  status = 69;
  expect(() => installHost(home, host, {})).toThrow(/runner unavailable/);
  reason = 'pid 9812';
  expect(() => installHost(home, host, {})).toThrow(/pid 9812.*reused/);
  reason = 'scheduler';
  expect(() => installHost(home, host, {})).toThrow(
    /confirm all turns.*systemctl --user stop crewmill.runner.default.service.*hosts install build/,
  );
  reason = 'records';
  expect(() => installHost(home, host, {})).toThrow(/pending, last and pid/);
  expect(archive?.length).toBeGreaterThan(500);
  const packed = spawnSync('tar', ['-tzf', '-'], {
    input: archive!,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  expect(packed.status).toBe(0);
  const files = packed.stdout.split('\n');
  expect(files).toContain('scripts/factory/crewmill-runner.ts');
  expect(files).toContain('pnpm-lock.yaml');
  expect(
    files.some(
      (path) =>
        path.startsWith('.git/') ||
        path.includes('node_modules/') ||
        path === 'installation-settings.json',
    ),
  ).toBe(false);
  expect(existsSync(receipt(home, host))).toBe(false);
  expect(updateDue(home, host, releaseId())).toBe(false);
});

test('background updates require a receipt for both this host name and this exact SSH endpoint', () => {
  const { home } = machine();
  trust(home, host, scan(host).fingerprint);
  const sha = releaseId();
  recordInstall(home, host, 'old');
  expect(updateDue(home, host, sha)).toBe(true);
  expect(updateDue(home, { ...host, ssh: 'other' }, sha)).toBe(false);
  expect(updateDue(home, { ...host, name: 'renamed' }, sha)).toBe(false);
  recordInstall(home, host, buildId(host, sha));
  expect(updateDue(home, host, sha)).toBe(false);
  expect(updateDue(home, { ...host, nice: 9 }, sha)).toBe(true);
});

test('a replaced destination, incomplete symlink handoff or busy runner never advances the receipt', () => {
  const { home } = machine();
  trust(home, host, scan(host).fingerprint);
  recordInstall(home, host, 'prior');
  const call = vi.fn();
  expect(updateRunner(home, { ...host, ssh: 'replacement' }, call)).toBe(false);
  expect(call).not.toHaveBeenCalled();
  const build = buildId(host);
  call
    .mockReturnValueOnce({ build, published: false })
    .mockReturnValueOnce(false);
  expect(updateRunner(home, host, call)).toBe(false);
  expect(readFileSync(receipt(home, host), 'utf8')).toBe('prior');
  expect(call).toHaveBeenLastCalledWith({ version: 1, op: 'upgrade-ready' });
  call.mockReturnValueOnce({ build, published: true });
  expect(updateRunner(home, host, call)).toBe(true);
  expect(readFileSync(receipt(home, host), 'utf8')).toBe(build);
});

test('the relay sends a rejected release once per host and build, and doctor explains how to reset it', () => {
  const { home, check } = machine();
  trust(home, host, scan(host).fingerprint);
  const sha = releaseId();
  recordInstall(home, host, 'previous');
  const simulate = ssh.getMockImplementation()!;
  let sent = 0,
    status = 71;
  ssh.mockImplementation(
    (command: string, args: string[], options: unknown) => {
      const op = args.at(-1);
      if (
        op?.startsWith('crewmill-runner install ') ||
        op?.startsWith('crewmill-runner repair ')
      ) {
        sent++;
        return {
          status,
          stdout: Buffer.from(status === 0 ? 'installed' : 'untrusted message'),
        };
      }
      return simulate(command, args, options);
    },
  );
  const call = vi.fn((req: { op: string }) =>
    req.op === 'hello' ? { build: 'previous', published: true } : true,
  );
  const upgrade = (one = host) => updateRunner(home, one, call);
  expect(() => upgrade()).toThrow(/failed/);
  expect(sent).toBe(1);
  for (let tick = 0; tick < 4; tick++) {
    expect(updateDue(home, host, sha)).toBe(false);
    expect(upgrade()).toBe(false);
  }
  expect(sent).toBe(1);
  const report = check();
  expect(report.ok).toBe(false);
  const text = report.lines.join(' ');
  expect(text).toContain('update failed');
  expect(text).toContain(buildId(host, sha));
  expect(text).toContain('new daemon did not answer');
  expect(text).not.toMatch(/deferred|untrusted message/);
  // A different release and a change to the operator's limits each age out
  // the rejected build without granting a different SSH destination.
  expect(
    updateDue(home, host, sha.replace(/^./, sha[0] === '0' ? '1' : '0')),
  ).toBe(true);
  expect(() => upgrade({ ...host, nice: 9 })).toThrow(/failed/);
  expect(sent).toBe(2);
  expect(updateDue(home, { ...host, nice: 9 }, sha)).toBe(false);
  expect(() => upgrade()).toThrow(/failed/);
  expect(sent).toBe(3);

  // An explicit install retries the very same build and clears the failure.
  status = 0;
  expect(installHost(home, host, {}).ok).toBe(true);
  expect(sent).toBe(4);
  expect(readFileSync(receipt(home, host), 'utf8')).toBe(buildId(host, sha));
  expect(check().lines.join(' ')).not.toContain('update failed');
  expect(updateDue(home, host, sha)).toBe(false);
});

test('neither SSH loss nor a busy upgrade counts as a rejected build', () => {
  const { home } = machine();
  trust(home, host, scan(host).fingerprint);
  const sha = releaseId();
  recordInstall(home, host, 'previous');
  const offline = () => {
    throw Error('unreachable');
  };
  expect(() => updateRunner(home, host, offline)).toThrow('unreachable');
  expect(updateDue(home, host, sha)).toBe(true);
  const busy = vi.fn((request: { op: string }) =>
    request.op === 'hello' ? { build: 'previous' } : false,
  );
  expect(updateRunner(home, host, busy)).toBe(false);
  expect(updateDue(home, host, sha)).toBe(true);
  expect(readFileSync(receipt(home, host), 'utf8')).toBe('previous');
});

test('a failed job receipt never bypasses the pin on a later operator repair', () => {
  const { home } = machine();
  mkdirSync(join(home, 'hosts'), { recursive: true });
  recordInstall(home, host, 'failed ' + buildId(host) + ' 70');
  expect(installHost(home, host, {})).toMatchObject({
    ok: false,
    install: false,
  });
  expect(
    ssh.mock.calls
      .flatMap(([, args]) => args)
      .some((value: string) => value.startsWith('crewmill-runner ')),
  ).toBe(false);
});

test('the update child maps a post-transfer idle race to busy status, even after a successful preflight', () => {
  const { home } = machine();
  trust(home, host, scan(host).fingerprint);
  recordInstall(home, host, 'prior');
  const simulate = ssh.getMockImplementation()!;
  let transfers = 0;
  ssh.mockImplementation((cmd: string, args: string[], options: unknown) => {
    if (cmd === 'ssh' && args.at(-1)?.startsWith('crewmill-runner install ')) {
      transfers++;
      return { status: 75, stdout: Buffer.from('deferred') };
    }
    return simulate(cmd, args, options);
  });
  const call = vi
    .fn()
    .mockReturnValueOnce({ build: 'prior', published: true })
    .mockReturnValueOnce(true);
  const code = updateExitCode(home, host, call);
  expect(transfers).toBe(1);
  expect(code).toBe(75);
  expect(upgradeMessage(host.name, code)).toContain('deferred');
  expect(readFileSync(receipt(home, host), 'utf8')).toBe('prior');
  expect(updateDue(home, host, releaseId())).toBe(true);
});

test('without an enabled project the operator can still repair an outdated runner', () => {
  const { home, check, reply } = machine();
  trust(home, host, scan(host).fingerprint);
  writeFileSync(
    join(home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'disabled', repo: 'owner/disabled', home: '.', enabled: false },
      ],
    }),
  );
  reply.build = 'old';
  reply.checks[1] = false;
  reply.usedPct = 95;
  reply.relay = false;
  const state = check();
  expect(state).toMatchObject({
    ok: false,
    install: true,
    relayMissing: false,
  });
  const lines = state.lines.join('\n');
  expect(lines).toContain('claude auth login');
  expect(lines).toContain('free space');
  expect(lines).toContain('enable a project');
  expect(lines).not.toContain('relay round trip failed');
  reply.build = buildId(host);
  expect(check().install).toBe(false);
});

test('SSH carries the host and project grant only on stdin, with the first enabled destination or the single-checkout fallback', () => {
  const { home, check } = machine();
  trust(home, host, scan(host).fingerprint);
  const inspect = (id: string) => {
    ssh.mockClear();
    const result = check();
    expect(result.ok).toBe(true);
    const call = ssh.mock.calls.find(
      ([program, args]) =>
        program === 'ssh' && args.at(-1)?.startsWith('crewmill-runner check '),
    );
    expect(call).toBeDefined();
    const [, args, options] = call!;
    const grant = JSON.parse(options.input.toString());
    expect(Object.keys(grant).sort()).toEqual(['project', 'token']);
    expect(grant.project).toBe(id);
    expect(permitsHead(home, host.name, id, grant.token)).toBe(true);
    expect(permitsHead(home, 'other', id, grant.token)).toBe(false);
    expect(args.join(' ').includes(grant.token)).toBe(false);
    expect(JSON.stringify(result).includes(grant.token)).toBe(false);
  };
  inspect('factory');
  writeFileSync(
    join(home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: 'disabled',
          repo: 'owner/disabled',
          home: 'projects/disabled',
          enabled: false,
        },
        { id: 'enabled', repo: 'owner/enabled', home: '.', enabled: true },
      ],
    }),
  );
  inspect('enabled');
});

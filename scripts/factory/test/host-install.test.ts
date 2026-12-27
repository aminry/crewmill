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
        ? ssh(cmd, args)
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
  const initial = scan(host);
  expect(check().lines.join(' ')).toContain(initial.fingerprint);
  expect(() => trust(home, host, 'SHA256:mismatch')).toThrow(/mismatch/);
  trust(home, host, initial.fingerprint);
  expect(check().ok).toBe(true);
  rotate();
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

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { fileTempDir, testTempDir } from '../../testing/temp-dir.ts';
import {
  AUTO_REPAIR_INTERVAL_MS,
  REPAIR_LOG,
  autoRepairPass,
  type AutoRepairDeps,
} from '../auto-repairs.ts';
import type { Escalation } from '../escalate.ts';
import { withAsyncLock } from '../lock.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import { current, record } from '../state.ts';
import type { Runner } from '../runner.ts';
import { recoveryStep } from '../setup/steps/recovery.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

// The worktree checks, standing in for a finished worktree's owner-only repair.
vi.mock('../workspace-sweep.ts', async (original) => ({
  ...(await original<typeof import('../workspace-sweep.ts')>()),
  workspaceChecks: () => [
    {
      name: 'worktree w1',
      ok: false,
      lines: [],
      repair: {
        access: 'owner-only',
        preview: 'archive worktree w1',
        apply: async () => {},
      },
    },
  ],
}));
import type { AutoRepair, AutoRepairReport } from '../setup/engine.ts';

const start = Date.parse('2026-12-27T01:00:00Z');

const repair = (
  outcome: AutoRepair['outcome'],
  check = 'builder-a session s1',
  error?: string,
): AutoRepair => ({
  step: 'recovery',
  check,
  preview: `nudge ${check}`,
  outcome,
  ...(error ? { error } : {}),
});

function world(mode: AutoRepairDeps['mode']) {
  const root = testTempDir('auto-repairs-');
  let at = start;
  const reports: AutoRepairReport[] = [];
  const passes: string[] = [];
  const told: string[] = [];
  const escalated: [string, Escalation][] = [];
  const out: string[] = [];
  let refuse: string | undefined;
  const deps: AutoRepairDeps = {
    root,
    mode,
    now: () => new Date(at),
    async pass(passMode) {
      passes.push(passMode);
      const report = reports.shift();
      if (!report) throw new Error('runtime unreachable');
      return report;
    },
    async tellLead(message) {
      told.push(message);
      return refuse;
    },
    async escalate(key, escalation) {
      escalated.push([key, escalation]);
    },
    out: (line) => out.push(line),
  };
  const log = () =>
    existsSync(join(root, REPAIR_LOG))
      ? readFileSync(join(root, REPAIR_LOG), 'utf8').trim().split('\n')
      : [];
  return {
    deps,
    root,
    passes,
    told,
    escalated,
    out,
    log,
    queue: (...more: AutoRepairReport[]) => reports.push(...more),
    later: (ms = AUTO_REPAIR_INTERVAL_MS) => (at += ms),
    refuseWith: (why: string) => (refuse = why),
  };
}

const report = (
  repairs: AutoRepair[],
  extra: Partial<AutoRepairReport> = {},
): AutoRepairReport => ({ repairs, unchecked: [], ownerOnly: [], ...extra });

test('off runs no pass and writes nothing', async () => {
  const w = world('off');
  expect(await autoRepairPass(w.deps)).toBe(0);
  expect(w.passes).toEqual([]);
  expect(readdirSync(w.root)).toEqual([]);
});

test('a pass runs at most once in its interval', async () => {
  const w = world('dry');
  w.queue(report([]), report([]));
  expect(await autoRepairPass(w.deps)).toBe(0);
  w.later(AUTO_REPAIR_INTERVAL_MS - 1);
  expect(await autoRepairPass(w.deps)).toBe(0);
  expect(w.passes).toEqual(['dry']);
  w.later(1);
  expect(await autoRepairPass(w.deps)).toBe(0);
  expect(w.passes).toEqual(['dry', 'dry']);
});

test('dry logs each repair it would make once while it lasts and tells nobody', async () => {
  const w = world('dry');
  const nudge = repair('would');
  const other = repair('would', 'g5 session s2');
  w.queue(
    report([nudge], {
      unchecked: ['recovery/sessions: runtime supervisor down'],
      ownerOnly: [{ ...repair('would', 'worktree w1'), step: 'recovery' }],
    }),
    report([nudge, other], {
      unchecked: ['recovery/sessions: runtime supervisor down'],
    }),
    report([]),
    report([nudge]),
  );
  for (let pass = 0; pass < 4; pass++) {
    await autoRepairPass(w.deps);
    w.later();
  }
  expect(w.passes).toEqual(['dry', 'dry', 'dry', 'dry']);
  expect(w.log()).toEqual([
    '2026-12-27T01:00:00.000Z dry could not check recovery/sessions: runtime supervisor down',
    '2026-12-27T01:00:00.000Z dry left for the owner (owner-only): recovery/worktree w1: nudge worktree w1',
    '2026-12-27T01:00:00.000Z dry would repair recovery/builder-a session s1: nudge builder-a session s1',
    '2026-12-27T01:10:00.000Z dry would repair recovery/g5 session s2: nudge g5 session s2',
    // Gone for a pass, so found again.
    '2026-12-27T01:30:00.000Z dry would repair recovery/builder-a session s1: nudge builder-a session s1',
  ]);
  expect(w.out).toEqual(w.log());
  expect(w.told).toEqual([]);
  expect(w.escalated).toEqual([]);
});

test('on logs each repair, tells the lead once a pass and logs a refused notice', async () => {
  const w = world('on');
  w.queue(
    report([repair('applied'), repair('applied', 'g6 session s3')]),
    report([repair('applied')]),
  );
  await autoRepairPass(w.deps);
  expect(w.passes).toEqual(['on']);
  expect(w.told).toEqual([
    `WATCH: the doctor repaired 2 by itself (watch repairs on): recovery/builder-a session s1: nudge builder-a session s1; recovery/g6 session s3: nudge g6 session s3. Log: ${join(w.root, REPAIR_LOG)}`,
  ]);
  w.later();
  w.refuseWith('the factory roster has no lead in its roster');
  await autoRepairPass(w.deps);
  expect(w.told).toHaveLength(2);
  expect(w.log()).toEqual([
    '2026-12-27T01:00:00.000Z on repaired recovery/builder-a session s1: nudge builder-a session s1',
    '2026-12-27T01:00:00.000Z on repaired recovery/g6 session s3: nudge g6 session s3',
    '2026-12-27T01:10:00.000Z on repaired recovery/builder-a session s1: nudge builder-a session s1',
    '2026-12-27T01:10:00.000Z on could not tell the lead: the factory roster has no lead in its roster',
  ]);
});

test('a repair that fails on two passes in a row is escalated, and a success resets it', async () => {
  const w = world('on');
  const failed = repair('failed', 'builder-a session s1', 'Error: refused');
  w.queue(
    report([failed]),
    report([failed]),
    report([repair('applied')]),
    report([failed]),
  );
  await autoRepairPass(w.deps);
  expect(w.escalated).toEqual([]);
  w.later();
  await autoRepairPass(w.deps);
  expect(w.escalated).toHaveLength(1);
  const [key, escalation] = w.escalated[0]!;
  expect(key).toMatch(/^doctor-repair:[0-9a-f]{16}$/);
  expect(escalation).toEqual({
    what: "the watch job's doctor repair recovery/builder-a session s1 failed on 2 passes in a row",
    evidence: 'Error: refused',
    tried: 'nudge builder-a session s1',
    decide:
      'repair it by hand (crewmill doctor --fix) or switch the pass off with crewmill config apply {"watchRepairs":"off"}',
  });
  w.later();
  await autoRepairPass(w.deps);
  w.later();
  await autoRepairPass(w.deps);
  expect(w.escalated).toHaveLength(1);
  expect(w.log()).toContain(
    '2026-12-27T01:30:00.000Z on repair failed (1 in a row) recovery/builder-a session s1: nudge builder-a session s1: Error: refused',
  );
});

test('a pass that cannot run is logged, fails the step and waits out its interval', async () => {
  const w = world('on');
  expect(await autoRepairPass(w.deps)).toBe(1);
  expect(w.log()).toEqual([
    '2026-12-27T01:00:00.000Z on pass failed: Error: runtime unreachable',
  ]);
  w.later(60_000);
  expect(await autoRepairPass(w.deps)).toBe(0);
  expect(w.passes).toEqual(['on']);
});

test('a pass that found the setup lock held keeps its failure counts', async () => {
  const w = world('on');
  const failed = repair('failed', 'builder-a session s1', 'Error: refused');
  w.queue(report([failed]), report([], { busy: true }), report([failed]));
  await autoRepairPass(w.deps);
  w.later();
  await autoRepairPass(w.deps);
  // The held lock brings the next pass forward to the next tick.
  w.later(2 * 60_000);
  await autoRepairPass(w.deps);
  expect(w.passes).toEqual(['on', 'on', 'on']);
  expect(w.log()).toContain(
    '2026-12-27T01:10:00.000Z on skipped: another setup or doctor repair is running',
  );
  expect(w.escalated).toHaveLength(1);
});

test('a repair deferred by a held lock runs again on the next tick and is no failure', async () => {
  const w = world('on');
  const failed = repair('failed', 'builder-a session s1', 'Error: refused');
  const deferred = repair(
    'deferred',
    'builder-a session s1',
    'Error: recycle.lock is busy',
  );
  w.queue(report([failed]), report([deferred]), report([failed]));
  await autoRepairPass(w.deps);
  w.later();
  await autoRepairPass(w.deps);
  // Two minutes later, inside the interval: the deferred repair runs again.
  w.later(2 * 60_000);
  await autoRepairPass(w.deps);
  expect(w.passes).toEqual(['on', 'on', 'on']);
  expect(w.log()).toContain(
    '2026-12-27T01:10:00.000Z on deferred, a lock was held: recovery/builder-a session s1: nudge builder-a session s1',
  );
  // The deferral kept the count of one, and the next failure made it two.
  expect(w.escalated).toHaveLength(1);
  // That pass met no held lock, so the interval holds again.
  w.later(2 * 60_000);
  await autoRepairPass(w.deps);
  expect(w.passes).toHaveLength(3);
});

test('a repair whose preview carries the time of each pass keeps one finding and one failure count', async () => {
  const w = world('dry');
  const stamped = (at: string, outcome: AutoRepair['outcome']) => ({
    ...repair(outcome, 'pr:7 archived owner', 'Error: refused'),
    preview: `task-costs.json hardStops[s1] absent -> {"checkedAt":"${at}"}`,
  });
  w.queue(
    report([stamped('2026-12-27T01:00:00.000Z', 'would')]),
    report([stamped('2026-12-27T01:10:00.000Z', 'would')]),
  );
  await autoRepairPass(w.deps);
  w.later();
  await autoRepairPass(w.deps);
  expect(w.log()).toHaveLength(1);
  w.deps.mode = 'on';
  w.queue(
    report([stamped('2026-12-27T01:20:00.000Z', 'failed')]),
    report([stamped('2026-12-27T01:30:00.000Z', 'failed')]),
  );
  w.later();
  await autoRepairPass(w.deps);
  w.later();
  await autoRepairPass(w.deps);
  expect(w.escalated).toHaveLength(1);
  expect(w.log().at(-1)).toContain('repair failed (2 in a row)');
});

test('one pass of a project runs at a time', async () => {
  const w = world('on');
  w.queue(report([repair('applied')]));
  await withAsyncLock(join(w.root, 'auto-repairs.lock'), async () => {
    expect(await autoRepairPass(w.deps)).toBe(0);
  });
  expect(w.passes).toEqual([]);
  expect(w.out).toEqual([
    '2026-12-27T01:00:00.000Z on skipped: another repair pass of this project is running',
  ]);
  // Not recorded as a pass, so the next tick runs it.
  expect(existsSync(join(w.root, 'auto-repairs.json'))).toBe(false);
  expect(await autoRepairPass(w.deps)).toBe(0);
  expect(w.passes).toEqual(['on']);
});

test('a lead notice or escalation that throws still leaves the log and the record', async () => {
  const w = world('on');
  const failed = repair('failed', 'g5 session s2', 'Error: refused');
  w.queue(
    report([failed]),
    report([repair('applied'), failed]),
    report([failed]),
  );
  w.deps.tellLead = async () => {
    throw new Error('paseo send hung');
  };
  w.deps.escalate = async () => {
    throw new Error('escalations.lock is busy');
  };
  for (let pass = 0; pass < 3; pass++) {
    expect(await autoRepairPass(w.deps)).toBe(0);
    w.later();
  }
  expect(w.log()).toEqual([
    '2026-12-27T01:00:00.000Z on repair failed (1 in a row) recovery/g5 session s2: nudge g5 session s2: Error: refused',
    '2026-12-27T01:10:00.000Z on repaired recovery/builder-a session s1: nudge builder-a session s1',
    '2026-12-27T01:10:00.000Z on repair failed (2 in a row) recovery/g5 session s2: nudge g5 session s2: Error: refused',
    '2026-12-27T01:10:00.000Z on could not escalate recovery/g5 session s2: nudge g5 session s2: Error: escalations.lock is busy',
    '2026-12-27T01:10:00.000Z on could not tell the lead: Error: paseo send hung',
    // The record of the second pass was kept: the count goes on.
    '2026-12-27T01:20:00.000Z on repair failed (3 in a row) recovery/g5 session s2: nudge g5 session s2: Error: refused',
    '2026-12-27T01:20:00.000Z on could not escalate recovery/g5 session s2: nudge g5 session s2: Error: escalations.lock is busy',
  ]);
});

test('the log withholds secret-shaped text and keeps its last lines past its limit', async () => {
  const w = world('dry');
  const token = 'ghp_' + 'a'.repeat(36);
  w.queue(report([], { unchecked: [`recovery/sessions: token ${token}`] }));
  writeFileSync(
    join(w.root, REPAIR_LOG),
    Array.from({ length: 4_000 }, (_, n) => `old ${n} ${'x'.repeat(300)}`).join(
      '\n',
    ) + '\n',
  );
  await autoRepairPass(w.deps);
  const lines = w.log();
  expect(lines).toHaveLength(2_000);
  expect(lines.at(-1)).toBe(
    '2026-12-27T01:00:00.000Z dry could not check (withheld: it looked like a secret)',
  );
  expect(lines.join('\n')).not.toContain(token);
  expect(lines[0]).toMatch(/^old 2001 /);
});

test('the pass leaves the worktree checks, all owner-only, out of the recovery step', async () => {
  const home = testTempDir('auto-repairs-recovery-');
  const run: Runner = () => ({ code: 1, stdout: '', stderr: 'no runtime' });
  const context = {
    home,
    userHome: home,
    env: {
      ...process.env,
      FACTORY_HOME: home,
      FACTORY_PROGRAM_DIR: home,
      FACTORY_PASEO_WORKTREES: join(home, 'worktrees'),
      FACTORY_SCRATCH: join(home, 'scratch'),
    },
    run,
    checking: true,
    perform: async () => {
      throw new Error('doctor changes nothing');
    },
  };
  const names = async (step: ReturnType<typeof recoveryStep>) =>
    (await step.verify(context)).map((check) => check.name);
  expect(await names(recoveryStep(run))).toContain('worktree w1');
  expect(
    await names(recoveryStep(run, undefined, { worktrees: false })),
  ).not.toContain('worktree w1');
});

test('the watch tick runs the pass after its sends', () => {
  const tick = readFileSync(
    new URL('../watch/tick.sh', import.meta.url),
    'utf8',
  );
  expect(tick.indexOf('doctor --auto')).toBeGreaterThan(
    tick.indexOf('dependency-notices'),
  );
});

let copied: string | undefined;

/**
 * The factory's scripts in a Git repository of their own, whose origin/main
 * holds the owner keys: the event log replay reads them from the factory's
 * own checkout, and a CI checkout has no origin/main.
 */
function factoryCopy() {
  if (copied) return copied;
  const root = fileTempDir('auto-repairs-factory-');
  const source = resolve(import.meta.dirname, '../../..');
  cpSync(join(source, 'scripts'), join(root, 'scripts'), { recursive: true });
  cpSync(join(source, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(source, 'node_modules'), join(root, 'node_modules'));
  fixtureGit(root, 'init', '--quiet', '--initial-branch=main');
  fixtureGit(root, 'add', 'scripts/factory/owner-keys.json');
  fixtureGit(root, 'commit', '--quiet', '-m', 'Owner keys');
  fixtureGit(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return (copied = root);
}

test('crewmill doctor --auto rewrites a dependency line dry, then on, from the watch job', () => {
  const home = testTempDir('auto-repairs-cli-');
  const checkout = projectFixture(fileTempDir('auto-repairs-product-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const ghLog = join(home, 'gh-writes');
  const issue = JSON.stringify({
    number: 9,
    title: 'Work',
    body: 'Depends on: 8',
    state: 'open',
    labels: [{ name: PRODUCT.labels.task }],
  });
  standIn(
    join(bin, 'gh'),
    `#!/bin/sh
case "$*" in
  *PATCH*) printf '%s\\n' "$*" >>"${ghLog}"; echo '{}' ;;
  *issues/1[0-3]*) printf '%s\\n' '{"number":'"\${2##*/}"',"title":"Held","state":"open","body":"","labels":[{"name":"blocked"}]}' ;;
  *issues/9*) printf '%s\\n' '${issue}' ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`,
  );
  // No runtime answers: the session checks report that they could not run.
  standIn(
    join(bin, 'paseo'),
    '#!/bin/sh\necho "daemon not running" >&2\nexit 1\n',
  );
  const paths = factoryPaths({ FACTORY_HOME: home });
  record(paths, () => ({
    by: 'collector:backlog',
    op: 'set',
    subject: 'issue:9',
    state: 'open',
    fields: { backlog: true, depends_on_unread: ['Depends on: 8'] },
  }));
  const holds = {
    'issue:10': 'First part landed in PR #8, waiting for rollout',
    'issue:11': 'Blocked on tracker #7',
    'issue:12': 'Waiting for release PRs #5 and #6',
    'issue:13': 'waiting on issue:8',
  };
  for (const [subject, reason] of Object.entries(holds)) {
    record(paths, () => ({
      by: 'collector:backlog',
      op: 'set',
      subject,
      state: 'open',
      fields: { backlog: true, blocked_label: true },
    }));
    record(paths, () => ({
      by: 'collector:desk-issues',
      op: 'set',
      subject,
      fields: { desk_handoff: reason, desk_label_owned: true },
    }));
  }
  const expectHolds = () => {
    const { subjects } = current(paths);
    for (const [subject, reason] of Object.entries(holds))
      expect(subjects[subject]?.fields.desk_handoff).toBe(reason);
  };
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    FACTORY_HOME: home,
    FACTORY_DATA: home,
    FACTORY_PRODUCT_DIR: checkout,
    FACTORY_SCRATCH: join(home, 'scratch'),
  };
  const cli = (...args: string[]) => cliWith({}, ...args);
  const cliWith = (extra: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        join(factoryCopy(), 'scripts/factory/factory.ts'),
        ...args,
      ],
      { encoding: 'utf8', env: { ...env, ...extra }, timeout: 30_000 },
    );
  const setMode = (mode: string) => {
    const patch = join(home, 'patch.json');
    writeFileSync(patch, JSON.stringify({ watchRepairs: mode }));
    const applied = cli(
      'config',
      'apply',
      '--file',
      patch,
      '--reason',
      'Rehearse repairs',
    );
    expect(applied.status, applied.stderr).toBe(0);
  };
  const events = () =>
    readFileSync(paths.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { note?: string; fields?: object });

  // A builder's run is refused before the pass's record or log is touched.
  const builder = cliWith(
    {
      PASEO_AGENT_ID: '12345678-1234-4234-8234-123456789012',
      FACTORY_AGENT_ROLE: 'builder-a',
    },
    'doctor',
    '--auto',
  );
  expect(builder.status).toBe(1);
  expect(builder.stderr).toContain('for the watch job or the lead');
  expect(existsSync(join(home, 'auto-repairs.json'))).toBe(false);
  expect(existsSync(join(home, REPAIR_LOG))).toBe(false);

  // Absent from the project file and the settings: dry.
  const dry = cli('doctor', '--auto');
  expect(dry.status, dry.stderr).toBe(0);
  expectHolds();
  const log = () => readFileSync(join(home, REPAIR_LOG), 'utf8');
  expect(log()).toMatch(
    /^\S+ dry could not check recovery\/sessions: .*\n\S+ dry would repair state\/issue:9 dependency syntax: issue:9 "Depends on: 8" -> "Depends on: #8"\n$/,
  );
  expect(existsSync(ghLog)).toBe(false);
  expect(events().some((event) => event.note === 'Applied doctor repair')).toBe(
    false,
  );
  // Not due again for ten minutes.
  const early = cli('doctor', '--auto');
  expect(early.status, early.stderr).toBe(0);
  expect(early.stdout).toBe('');

  setMode('on');
  rmSync(join(home, 'auto-repairs.json'));
  const on = cli('doctor', '--auto');
  expect(on.status, on.stderr).toBe(0);
  expectHolds();
  expect(log()).not.toContain('desk_handoff');
  expect(readFileSync(ghLog, 'utf8')).toContain('body=Depends on: #8');
  expect(
    events().filter((event) => event.note === 'Applied doctor repair'),
  ).toEqual([
    expect.objectContaining({
      fields: {
        step: 'state',
        check: 'issue:9 dependency syntax',
        access: 'lead-safe',
        caller: 'watch',
      },
    }),
  ]);
  expect(log()).toContain(
    ' on repaired state/issue:9 dependency syntax: issue:9 "Depends on: 8" -> "Depends on: #8"\n',
  );
  // No roster in this home, so the lead could not be told: that is logged.
  expect(log()).toMatch(/ on could not tell the lead: .*roster/);
});

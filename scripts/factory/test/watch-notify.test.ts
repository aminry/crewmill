import { sweepLines, sweepReport } from '../sweep-report.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { diskWarning } from '../host-pressure.ts';
import type { Roster } from '../product.ts';
import type { Runner } from '../runner.ts';
import {
  isJobFresh,
  JOB_STALE_MIN,
  lineKey,
  notifyRoutes,
  onlyKinds,
  ownerRolesOf,
  readJob,
  ROUTES,
  sendBehavior,
  withoutRouted,
} from '../watch-notify.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { contractTimeAlerts, recordTestTimes } from '../contract-times.ts';
import { PRODUCT, PROJECT, RUNNER_CONFIG } from '../project.ts';
import { statusLines } from '../status.ts';
import { input } from './status-fixture.ts';
import {
  cpuPressureStatus,
  pressureWatchLines,
  recordPressureNotes,
} from '../cpu-pressure.ts';
import { hardwareOutput } from '../hardware-hook.ts';
import { emptyState, foldLines } from '../fold.ts';
import { watchLines } from '../resets/watch.ts';
import {
  DEFAULT_FACTORY_ROUTES,
  effectiveWatchRoutes,
  watchRoutesDisplay,
} from '../watch-routes.ts';

const NOTIFY_EVERY_MIN = ROUTES['train-green-unmerged']!.everyMin;

const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
const OWNER = 'a1b2c3d4-0000-4000-8000-00000000f00d';
const PLATFORM = 'b2c3d4e5-0000-4000-8000-00000000cafe';
const G6 = 'e5f6a7b8-0000-4000-8000-00000000dead';
const G5 = 'c3d4e5f6-0000-4000-8000-00000000beef';
const roster = {
  lead: LEAD,
  frontendA: OWNER,
  platform: PLATFORM,
  qualityReviewer: G5,
  securityReviewer: G6,
} as Roster;
const GREEN = 'ACTION train-green-unmerged train:252 green 22';
const LANDING = 'check the pull request and its queue state';
const RECYCLE =
  'at your next safe boundary, write RECYCLE-OK <item> <UTC time> as the first line of your handover and stop';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 0, minute));

const listing = (...agents: { id: string; role?: string; team?: string }[]) =>
  JSON.stringify(
    agents.map((agent) => ({
      id: agent.id,
      labels: { team: agent.team ?? PROJECT.team, role: agent.role },
    })),
  );
const EVERYONE = [
  { id: LEAD },
  { id: OWNER, role: 'frontend-a' },
  { id: PLATFORM, role: 'platform' },
  { id: G5, role: 'reviewer' },
  { id: G6, role: 'security' },
];
const LISTED = listing(...EVERYONE);
/** Everyone listed but the sessions named. */
const without = (...gone: string[]) => ({
  code: 0,
  stdout: listing(...EVERYONE.filter((agent) => !gone.includes(agent.id))),
});

const BLOCKED = 'ACTION pr-blocked pr:1585 blocked 2';

function setup(
  code = 0,
  ls: { code: number; stdout: string; stderr?: string } = {
    code: 0,
    stdout: LISTED,
  },
  behavior: 'queue' | 'steer' = 'queue',
  ownerArchived: boolean | undefined | null = true,
  env?: NodeJS.ProcessEnv,
) {
  const dir = testTempDir('shop-notify-');
  const stateFile = join(dir, 'sent.json');
  const jobFile = join(dir, 'job.json');
  const sends: string[][] = [];
  const out: string[] = [];
  const run: Runner = (command, args) => {
    expect(command).toBe('paseo');
    if (args[0] === 'ls') return { stderr: '', ...ls };
    if (args[0] === 'inspect')
      return {
        code: 0,
        stdout: JSON.stringify({
          Id: args[1],
          Archived: ownerArchived ?? undefined,
        }),
        stderr: '',
      };
    sends.push(args);
    return {
      code,
      stdout: '',
      stderr: code ? 'Error: Failed to send message: no\nmore' : '',
    };
  };
  const owners: Record<string, (keyof Roster)[]> = {
    'pr:1585': ['frontendA'],
    'pr:7': ['releaseManager'],
    'pr:8': ['lead'],
    'pr:10': ['qualityReviewer'],
    'train:252': ['frontendA'],
    'train:253': ['frontendA'],
    'train:q3134': ['platform'],
    'train:260': ['frontendA', 'platform'],
  };
  const send = (
    lines: string[],
    minute: number,
    who: Roster | null = roster,
    stopped?: ReadonlySet<string>,
    labels?: (subject: string) => readonly string[],
    escalations?: ReadonlyMap<string, string>,
    preserveKinds?: ReadonlySet<string>,
  ) =>
    notifyRoutes(lines, {
      preserveKinds,
      labels,
      escalations,
      ownerRoles: (subject) =>
        owners[subject] ?? (/^train:3\d\d$/.test(subject) ? ['frontendA'] : []),
      run,
      now: at(minute),
      stateFile,
      jobFile,
      behavior,
      ...(env ? { env } : {}),
      roster: who,
      stopped,
      out: (line) => out.push(line),
    });
  return { send, sends, out, stateFile, jobFile };
}

test("a train line goes to the member's owner, queued (never an interrupt), without waiting", () => {
  const t = setup();
  expect(t.send([GREEN], 0)).toEqual([GREEN]);
  expect(t.sends).toEqual([
    [
      'send',
      OWNER,
      `WATCH: ${GREEN} | ${LANDING}`,
      '--behavior',
      'queue',
      '--no-wait',
    ],
  ]);
});

test('the same train is sent at most once per 10 minutes, then again', () => {
  const t = setup();
  t.send([GREEN], 0);
  t.send([GREEN], 2);
  t.send([GREEN], NOTIFY_EVERY_MIN - 1);
  expect(t.sends).toHaveLength(1);
  t.send([GREEN], NOTIFY_EVERY_MIN);
  expect(t.sends).toHaveLength(2);
});

test('another train is its own subject, and two due lines go in one message', () => {
  const t = setup();
  t.send([GREEN], 0);
  const second = 'ACTION train-green-unmerged train:253 green 6';
  t.send([GREEN, second], 3);
  expect(t.sends).toHaveLength(2);
  expect(t.sends[1]![2]).toBe(`WATCH: ${second} | ${LANDING}`);
  const both = setup();
  both.send([GREEN, second], 0);
  expect(both.sends).toHaveLength(1);
  expect(both.sends[0]![2]).toBe(
    `WATCH: ${GREEN} | ${LANDING} | ${second} | ${LANDING}`,
  );
});

test('a line that is gone is forgotten, so it is sent at once if it comes back', () => {
  const t = setup();
  t.send([GREEN], 0);
  t.send([], 1);
  expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
  t.send([GREEN], 2);
  expect(t.sends).toHaveLength(2);
});

test('an idle builder is no line any more: the task runner keeps every slot busy (issue 3501)', () => {
  expect(Object.hasOwn(ROUTES, 'builder-starved')).toBe(false);
});

test('a refused scratch root is raised once an hour at most', () => {
  expect(ROUTES['scratch-root-refused']!.everyMin).toBe(60);
});

test('queue-draft-no-ci goes to the lead with dequeue/requeue guidance every 30 minutes', () => {
  expect(ROUTES['queue-draft-no-ci']).toEqual({ to: 'lead', everyMin: 30 });
  const t = setup();
  const line = 'ACTION queue-draft-no-ci #2666 pr:2528 run:47890001';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]).toContain(LEAD);
  const text = t.sends[0]!.join(' ');
  expect(text).toContain(line);
  expect(text).toContain('@mergifyio dequeue');
  expect(t.send([line], 29)).toEqual([]);
  expect(t.send([line], 30)).toEqual([line]);
});

test('a notice from a project of an installation with several goes to the desk with its id, and to a builder without', () => {
  const env = { FACTORY_PROJECT_ID: 'blog' };
  const lead = setup(0, undefined, 'queue', true, env);
  const line = 'ACTION queue-draft-no-ci #2666 pr:2528 run:47890001';
  expect(lead.send([line], 0)).toEqual([line]);
  expect(lead.sends[0]![0]).toBe('send');
  expect(lead.sends[0]![1]).toBe(LEAD);
  expect(lead.sends[0]![2]).toMatch(
    /^\[blog\] WATCH: ACTION queue-draft-no-ci/,
  );
  const builder = setup(0, undefined, 'queue', true, env);
  expect(builder.send([GREEN], 0)).toEqual([GREEN]);
  expect(builder.sends[0]![1]).toBe(OWNER);
  expect(builder.sends[0]![2]).toBe(`WATCH: ${GREEN} | ${LANDING}`);
  const single = setup();
  single.send([line], 0);
  expect(single.sends[0]![2]).toMatch(/^WATCH: /);
});

test('agent-closed goes to the lead every 30 minutes and re-alerts if its reasons change', () => {
  expect(ROUTES['agent-closed']).toEqual({ to: 'lead', everyMin: 30 });
  const t = setup();
  const line = 'ACTION agent-closed agent:platform claim,heartbeat 5';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]).toContain(LEAD);
  expect(
    t.send(['ACTION agent-closed agent:platform claim,heartbeat 25'], 29),
  ).toEqual([]);
  expect(
    t.send(['ACTION agent-closed agent:platform claim,heartbeat 35'], 30),
  ).toEqual(['ACTION agent-closed agent:platform claim,heartbeat 35']);
  expect(
    t.send(['ACTION agent-closed agent:platform claim,pr,heartbeat 36'], 31),
  ).toEqual(['ACTION agent-closed agent:platform claim,pr,heartbeat 36']);
});

test('factory release CI goes to the lead once per failed head and conclusion', () => {
  const t = setup();
  const block = (head: string) =>
    `INCIDENT factory-release-ci factory:${head.repeat(40)} failure-from-123456789 0`;
  expect(t.send([block('a')], 0)).toEqual([block('a')]);
  expect(t.send([block('a')], 2)).toEqual([]);
  expect(t.send([], 4)).toEqual([]);
  expect(t.send([block('a')], 6)).toEqual([]);
  expect(t.send([block('b')], 8)).toEqual([block('b')]);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD]);
});

test('a contract test over 80% of its limit goes to the lead once per test, however its numbers move', () => {
  const t = setup();
  const home = testTempDir('contract-times-');
  const file = 'scripts/factory/contract/hooks.test.ts';
  const keep = (name: string, ms: number) =>
    recordTestTimes(
      home,
      { repo: 'owner/example', context: 'Contract: project 1' },
      { at: '2026-12-25T10:00:00Z', head: 'a'.repeat(40), log: 'x.log' },
      new Map([[`${file} > ${name}`, { ms, timeoutMs: 30_000 }]]),
    );
  keep('runs the hook', 25_000);
  const first = contractTimeAlerts(home);
  expect(first).toHaveLength(1);
  expect(t.send(first, 0)).toEqual(first);
  expect(t.sends[0]![1]).toBe(LEAD);
  // Slower still, and gone for a pass and back: not again.
  keep('runs the hook', 29_000);
  expect(contractTimeAlerts(home)[0]).not.toBe(first[0]);
  expect(t.send(contractTimeAlerts(home), 2)).toEqual([]);
  expect(t.send([], 4)).toEqual([]);
  expect(t.send(contractTimeAlerts(home), 6)).toEqual([]);
  // Another test is told of in its own right.
  keep('another', 27_000);
  const other = contractTimeAlerts(home).filter(
    (line) => !first.some((one) => one.split(' ')[2] === line.split(' ')[2]),
  );
  expect(other).toHaveLength(1);
  expect(t.send(contractTimeAlerts(home), 8)).toEqual(other);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD]);
  // The message names the test's file, never its name.
  expect(t.sends.flat().join('\n')).not.toContain('runs the hook');
});

test('a persistent roster refusal goes to the lead once until it clears', () => {
  const t = setup();
  const line = 'ACTION roster-refused roster:factory stale 3';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends[0]![1]).toBe(LEAD);
  expect(t.send(['ACTION roster-refused roster:factory stale 5'], 2)).toEqual(
    [],
  );
  expect(t.send([], 4)).toEqual([]);
  expect(t.send([line], 8)).toEqual([line]);
});

test('disk warnings reach the lead once until measured space recovers', () => {
  const t = setup();
  const warning = diskWarning(9.5);
  expect(warning).toHaveLength(1);
  expect(t.send(warning, 0)).toEqual(warning);
  t.send(
    diskWarning(null),
    2,
    undefined,
    undefined,
    undefined,
    undefined,
    new Set(['disk-low']),
  );
  expect(t.send(diskWarning(4), 1500)).toEqual([]);
  t.send(diskWarning(12), 1502);
  expect(t.send(warning, 1504)).toEqual(warning);
});

test('only the kinds in the table are ever sent', () => {
  expect(
    Object.fromEntries(
      Object.entries(ROUTES).map(([kind, route]) => [kind, route.to]),
    ),
  ).toEqual({
    'smoke-red': 'lead',
    'landing-health-red': 'lead',
    'health-not-ok': 'lead',
    'release-freeze-stale': 'lead',
    'release-runner-wait': 'lead',
    'queued-no-runner': 'lead',
    'nightly-overdue': 'lead',
    'merge-bypass': 'lead',
    'merge-bypass-unreadable': 'lead',
    'app-product-checkout': 'lead',
    'factory-release-ci': 'lead',
    'collector-failing': 'lead',
    'collector-stale': 'lead',
    'agent-error': 'lead',
    'ci-host-unreachable': 'lead',
    'fleet-readiness-stale': 'lead',
    'factory-idle': 'log',
    'pr-waiting': 'owner',
    'pr-conflict': 'owner',
    'approved-waiting': 'owner',
    'checks-not-requested': 'owner',
    'checks-missing': 'owner',
    'runner-pool-wait': 'owner',
    'gate-budget': 'log',
    'reset-over-cap': 'log',
    'train-red-unclassified': 'log',
    'rm-recycle-due': 'log',
    'ask-open': 'lead',
    'issue-never-starts': 'lead',
    'issue-depends-unread': 'lead',
    'contract-test-slow': 'lead',
    'issue-no-seat': 'lead',
    'job-failing': 'lead',
    'runtime-down': 'lead',
    'host-unanswered': 'lead',
    'review-waiting': 'reviewer',
    'review-queued': 'lead',
    escalate: 'lead',
    'review-self-check': 'owner',
    'pr-stalled': 'lead',
    'pr-deadline': 'owner',
    'pr-unrouted': 'lead',
    'merge-base': 'owner',
    'train-green-unmerged': 'owner',
    'train-red': 'owner',
    'train-stalled': 'owner',
    'pr-blocked': 'owner',
    'recycle-due': 'agent',
    'main-push-red': 'lead',
    'quarantine-pressure': 'lead',
    'quarantine-streak': 'lead',
    'main-green-overdue': 'lead',
    'main-health-pause-lifted': 'lead',
    'main-revert': 'lead',
    'main-safety-replay-failed': 'lead',
    'review-gates-red': 'lead',
    'review-gates-rate-limit': 'lead',
    'actions-budget': 'lead',
    'queue-draft-no-ci': 'lead',
    'staging-push-red': 'lead',
    'quota-low': 'lead',
    'duplicate-seat': 'lead',
    'duplicate-session': 'lead',
    'roster-refused': 'lead',
    'agent-closed': 'lead',
    'gate-recycle-ready': 'lead',
    'host-memory': 'lead',
    'disk-low': 'lead',
    'schedule-missing': 'lead',
    'watch-history-unreadable': 'lead',
    'disk-falling': 'lead',
    'sweep-week': 'lead',
    'scratch-root-refused': 'lead',
    'backup-checkout-skipped': 'lead',
    'failure-class-new': 'lead',
    'hw-psu-ac': 'lead',
    'hw-psu-state': 'lead',
    'hw-psu-redundancy': 'lead',
    'hw-sel-ac-lost': 'lead',
    'hw-battery': 'lead',
    'hw-battery-acked': 'lead',
    'hw-sensors-stale': 'lead',
    'hw-collector-stale': 'lead',
    'hw-collector-failed': 'lead',
    'hw-exporter-down': 'lead',
    'hw-cpu-pressure': 'lead',
    'nightly-red': 'platform',
    'nightly-new-failure': 'platform',
    'nightly-missing': 'platform',
    'nightly-unreadable': 'platform',
    // The example project's declared alerts (declared-alerts.ts).
    'stock-low': 'lead',
    'stock-gone': 'platform',
  });
  const t = setup();
  const lines = [
    'ACTION unknown pr:1449 ready 300',
    'a free text line, train-green-unmerged train:1 green 9',
  ];
  expect(t.send(lines, 0)).toEqual([]);
  expect(t.sends).toEqual([]);
});

test('quarantine reminders wait a day even when counts rise', () => {
  for (const kind of ['quarantine-pressure', 'quarantine-streak']) {
    const t = setup();
    const line = (count: number) => [
      `ACTION ${kind} ref:main-health high ${count} quarantine warning`,
    ];
    t.send(line(3), 0);
    t.send(line(4), 60);
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]).toContain(LEAD);
    t.send(line(4), 1440);
    expect(t.sends).toHaveLength(2);
  }
});

test("the job's --only routed is every kind in ROUTES, so a new route cannot be left out of the job", () => {
  expect([...onlyKinds('routed')].sort()).toEqual(Object.keys(ROUTES).sort());
  expect([...onlyKinds('train-red,x')]).toEqual(['train-red', 'x']);
  const tick = readFileSync(
    new URL('../watch/tick.sh', import.meta.url),
    'utf8',
  );
  expect(tick).toContain('--only routed --notify');
});

test('from a launchd job (no agent sender) the send steers: queue is refused outside an agent', () => {
  expect(sendBehavior({})).toBe('steer');
  expect(sendBehavior({ PASEO_AGENT_ID: '' })).toBe('steer');
  expect(sendBehavior({ PASEO_AGENT_ID: LEAD })).toBe('queue');
  const t = setup(0, undefined, 'steer');
  t.send([GREEN], 0);
  expect(t.sends[0]).toEqual([
    'send',
    OWNER,
    `WATCH: ${GREEN} | ${LANDING}`,
    '--behavior',
    'steer',
    '--no-wait',
  ]);
});

test('a failed send is not recorded, so the next run tries again', () => {
  const t = setup(1);
  expect(t.send([GREEN], 0)).toEqual([]);
  expect(t.out.join('\n')).toContain(
    'paseo send failed: Error: Failed to send message: no',
  );
  // Only the first line of the CLI's error reaches the log.
  expect(t.out.join('\n')).not.toContain('more');
  expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
  t.send([GREEN], 1);
  expect(t.sends).toHaveLength(2);
});

test('with no owner and no lead in the roster nothing is sent, and it says so', () => {
  const t = setup();
  expect(t.send([GREEN], 0, {} as Roster)).toEqual([]);
  expect(t.send([GREEN], 1, null)).toEqual([]);
  expect(t.sends).toEqual([]);
  expect(t.out.join('\n')).toContain('the roster has no lead');
});

test('at most 8 lines in one message', () => {
  const t = setup();
  const many = Array.from(
    { length: 11 },
    (_, index) => `ACTION train-green-unmerged train:${300 + index} green 9`,
  );
  t.send(many, 0);
  expect(t.sends[0]![2]!.match(/ACTION /g)).toHaveLength(8);
  // The other three go on the next run, not lost.
  t.send(many, 1);
  expect(t.sends[1]![2]!.match(/ACTION /g)).toHaveLength(3);
});

const unloadedLead = {
  id: LEAD,
  labels: { team: PROJECT.team, role: 'lead' },
  status: 'closed',
};
const deskLines = [
  'ACTION agent-closed agent:platform claim,heartbeat 5',
  'ACTION agent-closed agent:frontend-a claim,heartbeat 5',
];

test('one watch message wakes the unloaded lead with both due notices', () => {
  const t = setup(
    0,
    { code: 0, stdout: JSON.stringify([unloadedLead]) },
    'queue',
    false,
  );
  expect(t.send(deskLines, 0)).toEqual(deskLines);
  expect(t.send(deskLines, 1)).toEqual([]);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]?.[1]).toBe(LEAD);
  expect(t.sends[0]?.[2]).toContain(deskLines.join(' | '));
  expect(t.sends[0]?.[2]).toContain('unloaded');
  expect(t.out.join('\n')).toContain('unloaded');
});

test.each([
  [true, 'is archived'],
  [null, 'inspect could not show'],
] as const)(
  'a refusal (%s) keeps the lead notice due until delivery',
  (archived, reason) => {
    const ls = { code: 0, stdout: JSON.stringify([unloadedLead]) };
    const t = setup(0, ls, 'queue', archived);
    expect(t.send(deskLines, 0)).toEqual([]);
    expect(t.sends).toEqual([]);
    expect(t.out.join('\n')).toContain(reason);
    expect(readJob(t.jobFile)?.refused).toEqual(deskLines.map(lineKey));
    ls.stdout = LISTED;
    expect(t.send(deskLines, 1)).toEqual(deskLines);
    expect(t.send(deskLines, 2)).toEqual([]);
    expect(t.sends).toHaveLength(1);
  },
);

test('a closed desk from another team stays due and the log identifies the team mismatch', () => {
  const other = { ...unloadedLead, labels: { team: 'sibling', role: 'lead' } };
  const t = setup(
    0,
    { code: 0, stdout: JSON.stringify([other]) },
    'queue',
    false,
  );
  expect(t.send(deskLines, 0)).toEqual([]);
  expect(t.sends).toEqual([]);
  expect(t.out.join('\n')).toContain(
    `not a lead session of the ${PROJECT.team} team`,
  );
  expect(readJob(t.jobFile)?.refused).toEqual(deskLines.map(lineKey));
});

test('an awake successor prevents a wake until the roster catches up', () => {
  const successor = { ...unloadedLead, id: OWNER, status: 'idle' };
  const t = setup(
    0,
    { code: 0, stdout: JSON.stringify([unloadedLead, successor]) },
    'queue',
    false,
  );
  expect(t.send(deskLines, 0)).toEqual([]);
  expect(t.out.join('\n')).toContain('is awake');
  expect(t.send(deskLines, 1, { ...roster, lead: OWNER })).toEqual(deskLines);
  expect(t.sends.map((args) => args[1])).toEqual([OWNER]);
});

test.each([
  ['an archived lead (not listed by paseo ls)', without(LEAD, OWNER)],
  [
    'a closed lead and an owner confirmed archived by inspect',
    {
      code: 0,
      stdout: JSON.stringify(
        [LEAD, OWNER].map((id) => ({
          id,
          status: 'closed',
          labels: { team: PROJECT.team, role: 'frontend-a' },
        })),
      ),
    },
  ],
])('nothing is sent to %s, and it is logged, not recorded', (_, ls) => {
  const t = setup(0, ls);
  expect(t.send([GREEN], 0)).toEqual([]);
  expect(t.sends).toEqual([]);
  expect(t.out.join('\n')).toContain(
    `not a listed ${PROJECT.team} lead session`,
  );
  expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
});

/** A Paseo daemon that is still starting (paseo 0.22.4's error on standard error). */
const DAEMON_STARTING = {
  code: 1,
  stdout: '',
  stderr:
    '{"error":{"code":"DAEMON_NOT_RUNNING","message":"The Paseo daemon is not running"}}',
};

test.each([
  ['a paseo ls that fails', DAEMON_STARTING, 'The Paseo daemon is not running'],
  [
    'a paseo ls that is not JSON',
    { code: 0, stdout: 'nope' },
    'did not return valid JSON',
  ],
])(
  'with %s nothing is sent or marked sent, and the next readable tick delivers each line once',
  (_, unreadable, reason) => {
    // A host restart left the daemon starting: notices to live sessions were
    // logged as "not a listed session" and spent (issue 274).
    const ls = { ...unreadable };
    const t = setup(0, ls);
    const waiting = 'ACTION pr-waiting pr:1585 ready 121';
    const incident = 'INCIDENT fleet-readiness-stale fleet:ci stale 0';
    const lines = [GREEN, waiting, incident];
    expect(t.send(lines, 0)).toEqual([]);
    expect(t.sends).toEqual([]);
    expect(t.out[0]).toMatch(/^not sent: session list unreadable: paseo ls /);
    expect(t.out[0]).toContain(reason);
    expect(t.out.slice(1)).toEqual(
      lines.map((line) => `kept for the next tick: ${line}`),
    );
    expect(t.out.join('\n')).not.toContain('not a listed');
    expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
    // The lead's watcher keeps what the job could not deliver.
    expect(readJob(t.jobFile)?.refused.sort()).toEqual(
      lines.map((line) => lineKey(line)!).sort(),
    );
    // Still unreadable a minute later: still nothing spent.
    expect(t.send(lines, 1)).toEqual([]);
    expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
    Object.assign(ls, { code: 0, stdout: LISTED, stderr: '' });
    expect(t.send(lines, 2).sort()).toEqual([...lines].sort());
    expect(t.sends.map((send) => send[1]).sort()).toEqual([OWNER, LEAD].sort());
    expect(readJob(t.jobFile)?.refused).toEqual([]);
    // Delivered once: the next tick repeats none of them.
    expect(t.send(lines, 3)).toEqual([]);
    expect(t.sends).toHaveLength(2);
  },
);

test('an unreadable session list keeps the last send of a line that is not due yet', () => {
  const ls: { code: number; stdout: string; stderr?: string } = {
    code: 0,
    stdout: LISTED,
  };
  const t = setup(0, ls);
  expect(t.send([GREEN], 0)).toEqual([GREEN]);
  const marks = JSON.parse(readFileSync(t.stateFile, 'utf8')) as unknown;
  Object.assign(ls, DAEMON_STARTING);
  expect(t.send([GREEN], NOTIFY_EVERY_MIN)).toEqual([]);
  expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual(marks);
  Object.assign(ls, { code: 0, stdout: LISTED, stderr: '' });
  expect(t.send([GREEN], NOTIFY_EVERY_MIN + 1)).toEqual([GREEN]);
  expect(t.sends).toHaveLength(2);
});

test('the unreadable reason is one bounded printable line', () => {
  const t = setup(0, {
    code: 1,
    stdout: '',
    stderr: `daemon \u001b[31mstarting\u0007 ${'x'.repeat(300)}\nsecond line`,
  });
  t.send([GREEN], 0);
  const [first] = t.out;
  expect(first).toMatch(/^not sent: session list unreadable: paseo ls /);
  expect(first).not.toContain('second line');
  expect(first).not.toMatch(/[^\x20-\x7e]/);
  expect(first!.length).toBeLessThanOrEqual(
    'not sent: session list unreadable: '.length + 120,
  );
});

test('a line that needs no session is logged as before while the session list is unreadable', () => {
  const t = setup(0, DAEMON_STARTING);
  const idle = 'ACTION factory-idle factory:slots idle 30';
  expect(t.send([idle], 0)).toEqual([]);
  expect(t.out).toEqual([`logged: ${idle}`]);
  expect(Object.keys(JSON.parse(readFileSync(t.stateFile, 'utf8')))).toEqual([
    lineKey(idle),
  ]);
});

test.each([
  ['an archived session (not listed by paseo ls)', without(OWNER)],
  [
    'a listed session with another role',
    { code: 0, stdout: listing({ id: LEAD }, { id: OWNER, role: 'platform' }) },
  ],
  [
    'a listed session of another team',
    {
      code: 0,
      stdout: listing(
        { id: LEAD },
        { id: OWNER, role: 'frontend-a', team: 'other' },
      ),
    },
  ],
  [
    'a closed session confirmed archived by inspect',
    {
      code: 0,
      stdout: JSON.stringify([
        { id: LEAD, labels: { team: PROJECT.team } },
        {
          id: OWNER,
          status: 'closed',
          labels: { team: PROJECT.team, role: 'frontend-a' },
        },
      ]),
    },
  ],
])(
  "a line whose owner's role has %s goes to the lead instead, and says so",
  (_, ls) => {
    for (const line of [GREEN, BLOCKED]) {
      const t = setup(0, ls);
      expect(t.send([line], 0)).toEqual([line]);
      expect(t.sends.map((call) => call[1])).toEqual([LEAD]);
      expect(t.sends[0]![2]).toBe(
        `WATCH: ${line} | no live owner session: ${line.split(' ')[2]}`,
      );
    }
  },
);

test('defers an unloaded builder notice, retains it through a quiet pass, and excludes untrusted line text', () => {
  const ls = {
    code: 0,
    stdout: JSON.stringify([
      { id: LEAD, labels: { team: PROJECT.team } },
      {
        id: OWNER,
        status: 'closed',
        labels: { team: PROJECT.team, role: 'frontend-a' },
      },
    ]),
  };
  const t = setup(0, ls, 'queue', false);
  t.send([`${GREEN} custom text outside the route identifier`], 0);
  t.send([], 1);
  expect(t.sends).toEqual([]);
  expect(readJob(t.jobFile)?.deferred).toEqual([
    {
      agent: OWNER,
      role: 'frontendA',
      kind: 'train-green-unmerged',
      subject: 'train:252',
      at: at(0).toISOString(),
    },
  ]);
});

test.each([
  ['still listed', roster],
  ['removed from the roster', { ...roster, frontendA: undefined }],
])(
  'a stopped builder sends its retained and new notices to the lead when %s',
  (_, stoppedRoster) => {
    const ls = {
      code: 0,
      stdout: JSON.stringify([
        { id: LEAD, labels: { team: PROJECT.team } },
        {
          id: OWNER,
          status: 'closed',
          labels: { team: PROJECT.team, role: 'frontend-a' },
        },
      ]),
    };
    const t = setup(0, ls, 'queue', false);
    t.send([BLOCKED], 0);
    expect(readJob(t.jobFile)?.deferred).toHaveLength(1);
    const stopped = new Set(['frontend-a']);
    t.send([BLOCKED, GREEN], 1, stoppedRoster, stopped);
    t.send([BLOCKED, GREEN], 2, stoppedRoster, stopped);
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]?.slice(0, 2)).toEqual(['send', LEAD]);
    expect(t.sends[0]?.[2]).toContain('pr-blocked pr:1585');
    expect(t.sends[0]?.[2]).toContain('train-green-unmerged train:252');
    expect(readJob(t.jobFile)?.deferred).toBeUndefined();
  },
);

test('routes a stopped builder slot’s notice to the lead even if it is listed', () => {
  const t = setup();
  const line = 'ACTION train-green-unmerged train:q3134 green 22';
  expect(t.send([line], 0, roster, new Set(['platform']))).toEqual([line]);
  expect(t.sends.map((call) => call[1])).toEqual([LEAD]);
});

test('delivers a retained notice once when the same builder wakes on a separate message', () => {
  const ls = {
    code: 0,
    stdout: JSON.stringify([
      {
        id: OWNER,
        status: 'closed',
        labels: { team: PROJECT.team, role: 'frontend-a' },
      },
    ]),
  };
  const t = setup(0, ls, 'queue', false);
  expect(t.send([BLOCKED], 0)).toEqual([]);
  ls.stdout = LISTED;
  t.send([], 1);
  t.send([], 2);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]?.slice(0, 2)).toEqual(['send', OWNER]);
  expect(t.sends[0]?.[2]).toContain('pr-blocked pr:1585');
  expect(readJob(t.jobFile)?.deferred).toBeUndefined();
});

test('a retained notice survives a tick whose session list is unreadable', () => {
  const ls: { code: number; stdout: string; stderr?: string } = {
    code: 0,
    stdout: JSON.stringify([
      {
        id: OWNER,
        status: 'closed',
        labels: { team: PROJECT.team, role: 'frontend-a' },
      },
    ]),
  };
  const t = setup(0, ls, 'queue', false);
  expect(t.send([BLOCKED], 0)).toEqual([]);
  const retained = readJob(t.jobFile)?.deferred;
  expect(retained).toHaveLength(1);
  Object.assign(ls, DAEMON_STARTING);
  t.send([], 1);
  expect(t.sends).toEqual([]);
  expect(readJob(t.jobFile)?.deferred).toEqual(retained);
  Object.assign(ls, { code: 0, stdout: LISTED, stderr: '' });
  t.send([], 2);
  t.send([], 3);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]?.slice(0, 2)).toEqual(['send', OWNER]);
  expect(t.sends[0]?.[2]).toContain('pr-blocked pr:1585');
  expect(readJob(t.jobFile)?.deferred).toBeUndefined();
});

test('a line with no builder role as its owner goes to the lead', () => {
  // The retired release manager, the lead's own pull request, a reviewer's
  // pull request, a train with no known member, and a pull request with no
  // known role: each to the lead as ownerless, never to that session.
  for (const line of [
    'ACTION pr-blocked pr:7 blocked 2',
    'ACTION pr-blocked pr:8 blocked 2',
    'ACTION pr-blocked pr:10 blocked 2',
    'ACTION train-red train:261 run:1 3 jobs:checks',
    'ACTION pr-blocked pr:9 blocked 2',
  ]) {
    const t = setup();
    expect(t.send([line], 0)).toEqual([line]);
    expect(t.sends.map((call) => call[1])).toEqual([LEAD]);
    // Not "no live owner session", which sent the lead looking for a dead one.
    expect(t.sends.map((call) => call[2])).toEqual([
      `WATCH: ${line} | no owner role named for ${line.split(' ')[2]}`,
    ]);
  }
});

test('Platform hears of its own queue draft', () => {
  const line = 'ACTION train-red train:q3134 run:48157257384 1 jobs:x';
  const t = setup();
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends.map((call) => call[1])).toEqual([PLATFORM]);
});

test("a train with members of two roles reaches each owner's session", () => {
  const t = setup();
  const line = 'ACTION train-stalled train:260 pending 50';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends.map((call) => call[1])).toEqual([OWNER, PLATFORM]);
  // One of them is gone: its copy goes to the lead.
  const half = setup(0, without(PLATFORM));
  expect(half.send([line], 0)).toEqual([line]);
  expect(half.sends.map((call) => call[1])).toEqual([OWNER, LEAD]);
});

test('a push run, a duplicate session and a declared alert go to the lead', () => {
  for (const line of [
    'ACTION stock-low item:widget-blue left 3: shelf-a, shelf-b',
    'ACTION main-push-red run:1 failed 0',
    'ACTION staging-push-red run:2 failed 0',
    'ACTION duplicate-session agent:frontend-a sessions 2',
  ]) {
    const t = setup();
    expect(t.send([line], 0)).toEqual([line]);
    expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
      [LEAD, `WATCH: ${line}`],
    ]);
  }
});

test('a recycle notice goes to the agent over the notice, asking for its RECYCLE-OK line', () => {
  for (const [line, id] of [
    ['ACTION recycle-due agent:frontend-a tokens 310 id:a1b2c3d4', OWNER],
    ['ACTION recycle-due agent:g5 tokens 160 id:c3d4e5f6', G5],
    ['ACTION recycle-due agent:platform tokens 260 id:unknown', PLATFORM],
  ] as const) {
    const t = setup();
    expect(t.send([line], 0)).toEqual([line]);
    expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
      [id, `WATCH: ${line} | ${RECYCLE}`],
    ]);
  }
});

test('a recycle notice that cannot reach that very session goes to the lead', () => {
  const line = 'ACTION recycle-due agent:frontend-a tokens 310 id:a1b2c3d4';
  for (const [text, ls] of [
    // The roster names another session than the one over the notice.
    [line.replace('a1b2c3d4', '0badcafe'), undefined],
    // Its session is gone.
    [line, without(OWNER)],
    // No such role.
    ['ACTION recycle-due agent:nobody tokens 310 id:a1b2c3d4', undefined],
  ] as const) {
    const t = setup(0, ls);
    expect(t.send([text], 0)).toEqual([text]);
    expect(t.sends.map((call) => call[1])).toEqual([LEAD]);
  }
});

test('the owners of a subject: its pull request, or every member of its train', () => {
  const pr = (role?: string) => ({ role, fields: {} });
  const state = {
    subjects: {
      'pr:1': pr('frontend-a'),
      'pr:2': pr('platform'),
      'pr:3': pr('frontend-a'),
      'pr:4': pr(),
      'pr:5': pr('constructor'),
      'train:9': { fields: { members: [1, 2, 3, 4, 5, 6] } },
      'train:10': { fields: {} },
      // A queue draft names the pull requests it checks; the rest are ahead.
      'train:q12': { fields: { members: [1, 2], checking: [2] } },
    },
  };
  expect(ownerRolesOf(state, 'train:9')).toEqual(['frontendA', 'platform']);
  expect(ownerRolesOf(state, 'train:q12')).toEqual(['platform']);
  expect(ownerRolesOf(state, 'pr:2')).toEqual(['platform']);
  for (const subject of ['pr:4', 'pr:5', 'train:10', 'train:11', 'run:1'])
    expect(ownerRolesOf(state, subject)).toEqual([]);
});

const RED =
  'ACTION train-red train:253 run:46781108542 3 jobs:Unit_tests,Browser';

test('a red train is sent at once and again every 30 minutes, not every 10', () => {
  const t = setup();
  expect(t.send([RED], 0)).toEqual([RED]);
  t.send([RED], 10);
  t.send([RED], 29);
  expect(t.sends).toHaveLength(1);
  t.send([RED], 30);
  expect(t.sends).toHaveLength(2);
});

test('a new run of the same red train is a new message at once', () => {
  const t = setup();
  t.send([RED], 0);
  const rerun = RED.replace('46781108542', '46781999999');
  t.send([rerun], 2);
  expect(t.sends).toHaveLength(2);
  expect(t.sends[1]![2]).toBe(`WATCH: ${rerun} | ${LANDING}`);
});

test('stalled with pending checks, then with no checks at all, are two messages', () => {
  const t = setup();
  t.send(['ACTION train-stalled train:253 pending 50'], 0);
  t.send(['ACTION train-stalled train:253 no-ci 12'], 1);
  expect(t.sends).toHaveLength(2);
});

test('a low quota reaches the lead once for its limit window', () => {
  const t = setup();
  const line = (window: string, left: number) =>
    `ACTION quota-low quota:github-rest resets-${window} ${left}`;
  t.send([line('1842Z', 29)], 0);
  t.send([line('1842Z', 3)], 2);
  // Gone after the reset check failed once, and back: still the same window.
  t.send([], 4);
  t.send([line('1842Z', 3)], 90);
  expect(t.sends).toHaveLength(1);
  t.send([line('1942Z', 29)], 92);
  expect(t.sends).toHaveLength(2);
});

test('a push run that is red is sent once per 60 minutes', () => {
  const t = setup();
  const line = 'ACTION main-push-red run:46781108542 failed 0';
  t.send([line], 0);
  t.send([line], 59);
  expect(t.sends).toHaveLength(1);
  t.send([line], 60);
  expect(t.sends).toHaveLength(2);
});

const lead = ['ACTION constructor x y 0', 'OK'];
const routedLines = [
  GREEN,
  RED,
  'ACTION train-stalled train:253 pending 50',
  'ACTION main-push-red run:1 failed 0',
  'ACTION staging-push-red run:2 failed 0',
  'ACTION recycle-due agent:backend-a tokens 310',
  'ACTION duplicate-session agent:backend-a sessions 2',
  'ACTION failure-class-new train:253 class:18 3',
  'ACTION train-red-unclassified train:253 red 20',
  'ACTION ask-open for:lead old 300',
  'INCIDENT health-not-ok env:production not-ok 0',
  'ACTION rm-recycle-due agent:rm tokens 305',
];
const alive = (refused: string[] = []) => ({
  at: at(0).toISOString(),
  refused,
});

test("while the job is alive, the lead's watcher keeps its own escalations and loses every routed kind", () => {
  expect(withoutRouted([...routedLines, ...lead], alive(), at(2))).toEqual(
    lead,
  );
  // Every kind in the table is dropped, so a new route cannot reach the lead twice.
  expect(
    withoutRouted(
      Object.keys(ROUTES).map((kind) => `ACTION ${kind} x y 0`),
      alive(),
      at(2),
    ),
  ).toEqual([]);
});

test('a routed line the job could not deliver stays for the lead (G6)', () => {
  const t = setup(0, { code: 0, stdout: listing() });
  t.send([GREEN], 0);
  expect(t.sends).toEqual([]);
  const job = readJob(t.jobFile)!;
  expect(job.refused).toEqual(['train-green-unmerged train:252 green']);
  expect(withoutRouted([GREEN, RED], job, at(1))).toEqual([GREEN]);
  // A failed paseo send and an empty roster are refusals too.
  const failed = setup(1);
  failed.send([RED], 0);
  expect(readJob(failed.jobFile)!.refused).toEqual([
    'train-red train:253 run:46781108542',
  ]);
  const none = setup();
  none.send([RED], 0, {} as Roster);
  expect(readJob(none.jobFile)!.refused).toEqual([
    'train-red train:253 run:46781108542',
  ]);
  // A delivered line is not refused.
  const ok = setup();
  ok.send([GREEN], 0);
  expect(readJob(ok.jobFile)!.refused).toEqual([]);
});

test('a refused line stays for the lead although its minutes have changed since the tick', () => {
  const t = setup(0, { code: 0, stdout: listing() });
  t.send([RED], 0);
  const later = RED.replace(' 3 jobs:', ' 9 jobs:');
  expect(later).not.toBe(RED);
  expect(withoutRouted([later, GREEN], readJob(t.jobFile), at(1))).toEqual([
    later,
  ]);
  // A different run of the same train is a different line: the job delivered or never saw it.
  const rerun = later.replace('46781108542', '46781999999');
  expect(withoutRouted([rerun], readJob(t.jobFile), at(1))).toEqual([]);
});

test('a dead or never-run job hands every routed line back, and a dead one is reported (G5)', () => {
  const lines = [...routedLines, ...lead];
  // Never ran: nothing is dropped, and nothing is claimed about a job.
  expect(withoutRouted(lines, null, at(0))).toEqual(lines);
  // Ran, then stopped: the lead sees the lines and that the job is stale.
  expect(withoutRouted(lines, alive(), at(JOB_STALE_MIN))).not.toContain(
    'ACTION collector-stale collector:watch-job stale 10',
  );
  expect(withoutRouted(lines, alive(), at(JOB_STALE_MIN + 1))).toEqual([
    ...lines,
    'ACTION collector-stale collector:watch-job stale 11',
  ]);
  // Nothing routed to hand back: no noise about a quiet, dead job.
  expect(withoutRouted(lead, alive(), at(60))).toEqual(lead);
});

test('the job records a tick even when no line is due, and an unreadable record counts as none', () => {
  const t = setup();
  t.send([], 5);
  expect(readJob(t.jobFile)).toEqual({ at: at(5).toISOString(), refused: [] });
  writeFileSync(t.jobFile, 'not json');
  expect(readJob(t.jobFile)).toBeNull();
  expect(readJob(`${t.jobFile}.missing`)).toBeNull();
});

test('a pull request the scheduler blocked goes to its owner, and says where the reason is', () => {
  const t = setup();
  expect(t.send([BLOCKED], 0)).toEqual([BLOCKED]);
  expect(t.sends).toEqual([
    [
      'send',
      OWNER,
      `WATCH: ${BLOCKED} | your pull request: crewmill-task show pr:1585 says why`,
      '--behavior',
      'queue',
      '--no-wait',
    ],
  ]);
  // Once per block: not again 2 minutes later, only after its interval.
  t.send([BLOCKED], 2);
  expect(t.sends).toHaveLength(1);
  t.send([BLOCKED], ROUTES['pr-blocked']!.everyMin);
  expect(t.sends).toHaveLength(2);
});

// The state word is the session, so a replaced gate is a new line (G5 on #1876).
test('a gate that handed over reaches the lead at most hourly, and a new session at once', () => {
  const t = setup();
  const first = 'ACTION gate-recycle-ready agent:g5 id:c3d4e5f6 ready';
  const next = 'ACTION gate-recycle-ready agent:g5 id:0a1b2c3d ready';
  expect(t.send([first], 0)).toEqual([first]);
  expect(t.send([first], 59)).toEqual([]);
  expect(t.send([first], 60)).toEqual([first]);
  expect(t.send([next], 61)).toEqual([next]);
  expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
    [LEAD, `WATCH: ${first}`],
    [LEAD, `WATCH: ${first}`],
    [LEAD, `WATCH: ${next}`],
  ]);
});

// The recycle job only reports a duplicate lead or reviewer: the lead is told
// once for each older session, however long it stays (the lead, 2026-12-09).
test('a duplicate seat reaches the lead once for each older session', () => {
  const t = setup();
  const first = 'ACTION duplicate-seat agent:lead id:c1111111 older';
  const other = 'ACTION duplicate-seat agent:g5 id:c2222222 older';
  expect(t.send([first], 0)).toEqual([first]);
  expect(t.send([first], 60)).toEqual([]);
  expect(t.send([first], 30 * 24 * 60)).toEqual([]);
  // Gone and back (a restart of the job) is still the same duplicate.
  t.send([], 31 * 24 * 60);
  expect(t.send([first], 32 * 24 * 60)).toEqual([]);
  expect(t.send([first, other], 32 * 24 * 60 + 1)).toEqual([other]);
  expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
    [LEAD, `WATCH: ${first}`],
    [LEAD, `WATCH: ${other}`],
  ]);
});

const NIGHT = 'ACTION nightly-red run:47264090289 failed 0';
const DUTY =
  'your nightly duty (docs/OPERATIONS.md): file one flaky or bug issue, naming the spec file, for each failing test that has none';
const DAY = 24 * 60;

test('a red nightly goes to the Platform session, once for its run', () => {
  const t = setup();
  expect(t.send([NIGHT], 0)).toEqual([NIGHT]);
  expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
    [PLATFORM, `WATCH: ${NIGHT} | ${DUTY}`],
  ]);
  t.send([NIGHT], 60);
  t.send([NIGHT], 30 * DAY);
  expect(t.sends).toHaveLength(1);
  const newer = 'ACTION nightly-red run:48000000000 failed 0';
  expect(t.send([newer], 30 * DAY + 2)).toEqual([newer]);
  expect(t.sends).toHaveLength(2);
});

test('a red nightly that went and came back (a re-run) is not sent again, after any restart', () => {
  const t = setup();
  t.send([NIGHT], 0);
  // The re-run is going, or GitHub could not be read: the line is gone for a
  // while. Each tick is its own process, so only the file remembers.
  t.send([], 2);
  t.send([], 4);
  expect(Object.keys(JSON.parse(readFileSync(t.stateFile, 'utf8')))).toEqual([
    'nightly-red run:47264090289 failed',
  ]);
  expect(t.send([NIGHT], 90)).toEqual([]);
  expect(t.sends).toHaveLength(1);
});

test('a new failure class reaches the lead once for each train it is news on', () => {
  const t = setup();
  const first = 'ACTION failure-class-new train:377 class:1920 3';
  const second = 'ACTION failure-class-new train:379 class:1920 1';
  t.send([first], 0);
  t.send([first.replace(/3$/, '7')], 4);
  // The line goes and comes back when the train closes and its age restarts.
  t.send([], 30);
  t.send([first.replace(/3$/, '0')], 31);
  t.send([first], 26 * 60);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]![2]).toBe(`WATCH: ${first}`);
  t.send([first, second], 26 * 60 + 1);
  t.send([first, second], 26 * 60 + 2);
  expect(t.sends).toHaveLength(2);
  expect(t.sends[1]![2]).toBe(`WATCH: ${second}`);
});

test('a once-only send is forgotten after 90 days, so the record stays small', () => {
  const t = setup();
  t.send([NIGHT], 0);
  t.send([], 90 * DAY);
  expect(readFileSync(t.stateFile, 'utf8')).toContain('nightly-red');
  t.send([], 90 * DAY + 1);
  expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
});

test.each([
  'ACTION nightly-missing run:47264090289 stale 2161',
  'ACTION nightly-unreadable workflow:ci stale 2161',
])('%s reminds Platform once a day while it stands', (line) => {
  const t = setup();
  t.send([line], 0);
  t.send([line], DAY - 1);
  expect(t.sends).toHaveLength(1);
  t.send([line], DAY);
  expect(t.sends.map((call) => call[1])).toEqual([PLATFORM, PLATFORM]);
});

test('with no live Platform session the lead gets it as an INCIDENT line, IDs and numbers only', () => {
  const t = setup(0, without(PLATFORM));
  expect(t.send([NIGHT], 0)).toHaveLength(1);
  expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
    [
      LEAD,
      'WATCH: INCIDENT nightly-red run:47264090289 failed 0 | no live Platform session',
    ],
  ]);
  t.send([NIGHT], 60);
  expect(t.sends).toHaveLength(1);
});

test("a project's platform alert reaches Platform without the nightly duty, or the lead as an INCIDENT", () => {
  const gone = 'ACTION stock-gone item:widget left 0';
  const t = setup();
  expect(t.send([gone], 0)).toEqual([gone]);
  expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
    [PLATFORM, `WATCH: ${gone}`],
  ]);
  const away = setup(0, without(PLATFORM));
  away.send([gone], 0);
  expect(away.sends.map((call) => call.slice(1, 3))).toEqual([
    [
      LEAD,
      'WATCH: INCIDENT stock-gone item:widget left 0 | no live Platform session',
    ],
  ]);
});

test("a Mergify queue draft's line points at the pull request's queue state", () => {
  const t = setup();
  const line = 'ACTION train-red train:q3134 run:47700000001 5 jobs:checks';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends.map((call) => call[1])).toEqual([PLATFORM]);
  const sent = t.sends.map((call) => call[2]!);
  expect(sent).toEqual([
    `WATCH: ${line} | your pull request is in Mergify's queue (draft #3134): its page shows the queue state, and a dequeue after a failed draft is reported there`,
  ]);
  expect(sent.join('')).not.toContain('retired-merge');
});

test('a blocked pull request still goes to its live owner', () => {
  const t = setup();
  t.send([BLOCKED], 0);
  expect(t.sends.map((call) => call[1])).toEqual([OWNER]);
});

test('a train whose owner session is gone leaves the line to the lead', () => {
  const t = setup(0, without(OWNER));
  t.send([GREEN], 0);
  expect(t.sends.map((call) => call.slice(1, 3))).toEqual([
    [LEAD, `WATCH: ${GREEN} | no live owner session: train:252`],
  ]);
});

test('hardware incidents deduplicate across ticks/restarts, re-alert on count change, and repeat daily (issue 2582)', () => {
  const t = setup();
  const ac1 = 'INCIDENT hw-sel-ac-lost host:shop-ci-1 events 1';
  const ac2 = 'INCIDENT hw-sel-ac-lost host:shop-ci-1 events 2';
  const bat2 = 'INCIDENT hw-battery host:shop-ci-1 faults 2';
  const bat3 = 'INCIDENT hw-battery host:shop-ci-1 faults 3';
  const psu1 = 'INCIDENT hw-psu-ac host:shop-ci-1 fed 1';
  const psu0 = 'INCIDENT hw-psu-ac host:shop-ci-1 fed 0';

  // First sighting sends once to lead and persists in watch-notified.json.
  expect(t.send([ac1, bat2, psu1], 0)).toEqual([ac1, bat2, psu1]);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]![1]).toBe(LEAD);
  const saved = JSON.parse(readFileSync(t.stateFile, 'utf8')) as Record<
    string,
    string
  >;
  expect(Object.keys(saved).sort()).toEqual([
    'hw-battery host:shop-ci-1 faults 2',
    'hw-psu-ac host:shop-ci-1 fed 1',
    'hw-sel-ac-lost host:shop-ci-1 events 1',
  ]);

  // Same host, kind, and count: suppressed until 24 h (across restarts).
  expect(t.send([ac1, bat2, psu1], 60)).toEqual([]);
  expect(t.send([ac1, bat2, psu1], 24 * 60 - 1)).toEqual([]);

  // Count changes (new AC loss, new battery fault, second PSU lost) alert immediately.
  expect(t.send([ac2, bat2, psu1], 24 * 60 - 1)).toEqual([ac2]);
  expect(t.send([ac2, bat3, psu0], 24 * 60 - 1)).toEqual([bat3, psu0]);

  // Unchanged open incident repeats after 24 h.
  expect(t.send([ac2, bat3, psu0], 48 * 60 - 2)).toEqual([]);
  expect(t.send([ac2, bat3, psu0], 48 * 60 - 1)).toEqual([ac2, bat3, psu0]);
});

test('hardware staleness incidents ignore elapsed seconds but alert on state change (issue 2582)', () => {
  const t = setup();
  const s1 = 'INCIDENT hw-sensors-stale host:shop-ci-1 stale 960';
  const s2 = 'INCIDENT hw-sensors-stale host:shop-ci-1 stale 1080';
  const missing = 'INCIDENT hw-sensors-stale host:shop-ci-1 missing 0';
  const c1 = 'INCIDENT hw-collector-stale host:shop-ci-1 stale 905';
  const c2 = 'INCIDENT hw-collector-stale host:shop-ci-1 stale 1200';

  expect(lineKey(s1)).toBe('hw-sensors-stale host:shop-ci-1 stale');
  expect(lineKey(c1)).toBe('hw-collector-stale host:shop-ci-1 stale');

  expect(t.send([s1, c1], 0)).toEqual([s1, c1]);
  // Elapsed seconds ticking up must NOT re-alert.
  expect(t.send([s2, c2], 2)).toEqual([]);
  expect(t.send([s2, c2], 60)).toEqual([]);
  // State transition (stale -> missing) alerts immediately.
  expect(t.send([missing, c2], 62)).toEqual([missing]);
});

test('a CPU pressure alert repeats hourly while it lasts and ignores its percent (issue 5692)', () => {
  const t = setup();
  const busy74 = 'ACTION hw-cpu-pressure host:shop-ci-1 busy 74';
  const busy80 = 'ACTION hw-cpu-pressure host:shop-ci-1 busy 80';

  // The key has no percent, so a moving reading is the same alert.
  expect(lineKey(busy74)).toBe('hw-cpu-pressure host:shop-ci-1 busy');
  expect(lineKey(busy80)).toBe(lineKey(busy74));

  // First sighting goes to the lead, as an ACTION line.
  expect(t.send([busy74], 0)).toEqual([busy74]);
  expect(t.sends.map((call) => call[1])).toEqual([LEAD]);
  // A changing percent inside the hour is not sent again.
  expect(t.send([busy80], 30)).toEqual([]);
  expect(t.send([busy80], 59)).toEqual([]);
  // After the hour it repeats while the alert lasts.
  expect(t.send([busy80], 60)).toEqual([busy80]);
  // A tick without the line ends it, so the next sighting is sent at once.
  expect(t.send([], 61)).toEqual([]);
  expect(t.send([busy74], 62)).toEqual([busy74]);
});

test('the hardware hook accepts the CPU pressure line only because it is routed (issue 5692)', () => {
  const host = RUNNER_CONFIG.hosts[0]!.name;
  const line = `ACTION hw-cpu-pressure host:${host} busy 74`;
  expect(hardwareOutput({ code: 0, stdout: `${line}\n` })).toEqual([line]);
  // A code no route knows rejects the whole output, whatever else is in it.
  expect(
    hardwareOutput({
      code: 0,
      stdout: `${line}\nACTION hw-cpu-other host:${host} busy 74\n`,
    }),
  ).toBeNull();
  expect(Object.hasOwn(ROUTES, 'hw-cpu-pressure')).toBe(true);
});

test('a hook can flag unreadable load without changing the hourly route', () => {
  const line = `ACTION hw-cpu-pressure host:${RUNNER_CONFIG.hosts[0]!.name} busy 51`;
  const fallback = line + ' load-unreadable';
  expect(hardwareOutput({ code: 0, stdout: fallback })).toEqual([fallback]);
  const t = setup();
  expect(t.send([fallback], 0)).toEqual([fallback]);
  expect(t.send([line], 30)).toEqual([]);
  const reverse = setup();
  expect(reverse.send([line], 0)).toEqual([line]);
  expect(reverse.send([fallback], 30)).toEqual([]);
  expect(reverse.send([fallback], 60)).toEqual([fallback]);
  for (const invalid of [
    fallback.replace('host:', 'host:unknown-'),
    fallback.replace('busy 51', 'busy 101'),
    fallback.replace('ACTION', 'INCIDENT'),
  ])
    expect(hardwareOutput({ code: 0, stdout: invalid })).toBeNull();
});

test('idle host pressure stays local, with at most one named note per host in 24 hours', () => {
  const root = testTempDir('pressure-');
  const now = new Date('2026-12-01T00:00:00Z');
  const later = (hours: number) => new Date(now.getTime() + hours * 3600000);
  const note = `NOTE hw-cpu-pressure host:${RUNNER_CONFIG.hosts[0]!.name} busy 51 load 21 threads 72`;
  const named = note + ' containers build-1,worker_2';
  expect(hardwareOutput({ code: 0, stdout: note + '\n' })).toEqual([note]);
  expect(hardwareOutput({ code: 0, stdout: named })).toEqual([named]);
  expect(lineKey(named)).toBeNull();
  expect(setup().send([named], 0)).toEqual([]);
  expect(recordPressureNotes(root, [note], now)).toEqual([]);
  expect(cpuPressureStatus(root, now).join(' ')).toContain(note);
  const action = note.split(' load')[0]!.replace('NOTE', 'ACTION');
  const log = vi.fn();
  expect(pressureWatchLines(root, [named, action], now, false, log)).toEqual([
    action,
  ]);
  expect(log).not.toHaveBeenCalled();
  expect(cpuPressureStatus(root, now).join(' ')).not.toContain('containers');
  expect(
    statusLines(input({ now, cpuPressure: cpuPressureStatus(root, now) })).join(
      '\n',
    ),
  ).toContain(note);
  expect(recordPressureNotes(root, [named, named], now)).toEqual([named]);
  const changed = named.replace('busy 51', 'busy 55');
  expect(recordPressureNotes(root, [changed], later(23))).toEqual([]);
  expect(cpuPressureStatus(root, later(23)).join(' ')).toContain(changed);
  expect(recordPressureNotes(root, [named], later(24))).toEqual([named]);
  expect(cpuPressureStatus(root, later(48))).toEqual([]);
  const sixteen =
    note +
    ' containers ' +
    Array.from({ length: 16 }, (_, i) => 'job' + i).join(',');
  expect(hardwareOutput({ code: 0, stdout: sixteen })).toEqual([sixteen]);
  for (const invalid of [
    sixteen + ',extra',
    note.replace('load 21', 'load -1'),
    note.replace('load 21', 'load NaN'),
    note + ' containers ../bad',
    note + ' containers ' + 'x'.repeat(65),
    note + ' extra',
    note.replace('72', '0'),
    note.replace('51', '101'),
    note.replace('host:', 'host:unknown-'),
    named.replace('NOTE', 'ACTION'),
    note.replace('NOTE', 'INCIDENT'),
    note.split(' load')[0]!.replace('NOTE', 'ACTION') + ' unknown',
  ]) {
    expect(
      hardwareOutput({ code: 0, stdout: named + '\n' + invalid }),
    ).toBeNull();
  }
});

test('only scheduled notification writes pressure state and storage failures preserve alerts', () => {
  const root = testTempDir('pressure-watch-');
  const path = join(root, 'cpu-pressure.json');
  const now = new Date();
  const alert = `ACTION hw-cpu-pressure host:${RUNNER_CONFIG.hosts[0]!.name} busy 51`;
  const note =
    alert.replace('ACTION', 'NOTE') + ' load 21 threads 72 containers build';
  const log = vi.fn();
  expect(pressureWatchLines(root, [note, alert], now, false, log)).toEqual([
    alert,
  ]);
  expect(existsSync(path)).toBe(false);
  expect(pressureWatchLines(root, [note, alert], now, true, log)).toEqual([
    alert,
  ]);
  expect(log.mock.calls).toEqual([[note]]);
  const bad = join(root, 'missing');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const remaining = pressureWatchLines(bad, [note, alert], now, true, log);
    expect(remaining).toEqual([alert]);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(setup().send(remaining, 0)).toEqual([alert]);
  } finally {
    stderr.mockRestore();
  }
  const future = now.getTime() + 3600000;
  const host = alert.split(' ')[2]!;
  const reading = { line: note, at: future, lastNote: future };
  writeFileSync(
    path,
    JSON.stringify({
      [host]: reading,
      'host:other': { line: note, at: now.getTime() },
      bad: null,
    }),
  );
  expect(cpuPressureStatus(root, now)).toEqual([]);
  expect(recordPressureNotes(root, [note], now)).toEqual([note]);
  writeFileSync(path, '{');
  expect(cpuPressureStatus(root, now)).toEqual([]);
});

test('withoutRouted strips delivered hw INCIDENT lines, keeps refused or non-ACTION/INCIDENT lines, and rejects future job timestamps', () => {
  const ac1 = 'INCIDENT hw-sel-ac-lost host:shop-ci-1 events 1';
  const health = 'INCIDENT health-not-ok env:production not-ok 0';
  const note = 'NOTE hw-battery host:shop-ci-1 faults 2';

  // Delivered hw INCIDENT is stripped from watch --all while watch-job is fresh.
  expect(withoutRouted([ac1, health, note], alive(), at(2))).toEqual([note]);
  // Refused hw INCIDENT stays for the lead's watcher.
  const refused = alive(['hw-sel-ac-lost host:shop-ci-1 events 1']);
  expect(withoutRouted([ac1, health], refused, at(2))).toEqual([ac1]);
  // Future job timestamp is treated as not fresh (fail closed).
  expect(isJobFresh({ at: at(10).toISOString(), refused: [] }, at(2))).toBe(
    false,
  );
  expect(
    withoutRouted([ac1], { at: at(10).toISOString(), refused: [] }, at(2)),
  ).toEqual([ac1, 'ACTION collector-stale collector:watch-job stale 0']);

  // Prototype keys never match ROUTES in lineKey or notifyRoutes (G6 N1).
  const t = setup();
  writeFileSync(
    t.stateFile,
    JSON.stringify({ 'constructor x y': at(0).toISOString() }),
  );
  expect(lineKey('ACTION constructor x y 0')).toBe('constructor x y');
  expect(
    t.send(
      [
        'ACTION constructor x y 0',
        'INCIDENT toString x y 0',
        'ACTION hasOwnProperty x y 0',
      ],
      1,
    ),
  ).toEqual([]);
  expect(t.sends).toEqual([]);
});

test('backup-checkout-skipped routes to lead daily and re-alerts on a new backup day (issue 2455)', () => {
  const t = setup();
  const day1 = 'ACTION backup-checkout-skipped backup:2026-12-07 skipped 1';
  const day2 = 'ACTION backup-checkout-skipped backup:2026-12-08 skipped 1';
  expect(ROUTES['backup-checkout-skipped']).toEqual({
    to: 'lead',
    everyMin: 24 * 60,
  });
  expect(t.send([day1], 0)).toEqual([day1]);
  expect(t.send([day1], 60)).toEqual([]);
  expect(t.send([day1], 24 * 60)).toEqual([day1]);
  expect(t.send([day2], 24 * 60 + 5)).toEqual([day2]);
});

test('the lead hears once per falling trend, schedule lapse and reporting week', () => {
  const t = setup();
  const pass = (age: number, week: number) => [
    `ACTION disk-falling factory:disk falling ${age} days`,
    `INCIDENT schedule-missing schedule:hourly stale ${age} last run: never observed`,
    `ACTION sweep-week factory:sweeps week ${week} removed 0 folders`,
  ];
  t.send(pass(2, 1), 0);
  t.send(pass(3, 1), 1440);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  for (const line of pass(2, 1)) expect(t.sends[0]![2]).toContain(line);
  t.send([], 1441);
  t.send([pass(3, 1)[2]!], 1442);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  t.send(pass(3, 1), 1443);
  expect(t.sends[1]![2]).not.toContain('sweep-week');
  t.send(pass(4, 2), 10080);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD, LEAD]);
  expect(t.sends[2]![2]).toContain(pass(4, 2)[2]);
  expect(t.sends[2]![2]).not.toMatch(/disk-falling|schedule-missing/);
});

test('hourly measurements in an uneven decline reach the lead once after midnight', () => {
  const root = testTempDir('notification-trend-');
  const t = setup();
  const values = [
    [0, 100],
    [24, 98],
    [48, 97.9],
    [49, 98.1],
    [50, 97.8],
    [51, 98.2],
    [52, 96],
    [72, 96],
    [73, 98],
    [74, 95],
    [96, 94],
  ] as const;
  for (const [hour, gib] of values) {
    const now = at(hour * 60);
    sweepReport('workspace', () => {}).finish(
      root,
      root,
      now,
      Math.round(gib * 2 ** 30),
      100 * 2 ** 30,
    );
    t.send(
      sweepLines(root, now).filter((line) => line.includes('disk-falling')),
      hour * 60,
    );
    expect(t.sends).toHaveLength(hour < 72 ? 0 : 1);
  }
  expect(t.sends[0]![1]).toBe(LEAD);
  expect(t.sends[0]![2]).toContain('100.00 GiB to 96.00 GiB');
});

test('elapsed time changes leave a single lead notice until a run recovers', () => {
  const t = setup();
  const incident = (minutes: number) =>
    `INCIDENT job-failing job:hourly stale ${minutes} last run observed: 2026-12-10T12:00:00.000Z`;
  t.send([incident(121)], 0);
  t.send([incident(123)], 2);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  t.send([], 3);
  t.send([incident(121)], 125);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD]);
});

test.each([
  'ACTION smoke-red smoke:production failed 30',
  'INCIDENT health-not-ok env:production not-ok 0',
  'INCIDENT app-product-checkout app:product present 0',
  'ACTION merge-bypass-unreadable variable stale 30',
  'ACTION collector-failing collector:github failing 30',
  'ACTION collector-stale collector:actions stale 20',
  'ACTION agent-error agent:platform error 0',
  'INCIDENT ci-host-unreachable host:ci down 0',
  'INCIDENT job-failing job:com.acme.old-factory-cost stale 190',
])('routes an incident once until recovery: %s', (line) => {
  const t = setup();
  t.send([line], 0);
  t.send([line], 300);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  expect(t.sends[0]![2]).toContain('INCIDENT');
  t.send([], 301);
  t.send([line], 302);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD]);
});

test('a stale collector held by a live collect tick keeps its send mark, so the lead hears once per episode', () => {
  const t = setup();
  const beat = (minute: number) =>
    JSON.stringify({
      v: 1,
      ts: at(minute)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z'),
      by: 'collector:actions',
      op: 'collect',
      subject: 'collector:actions',
      fields: { ok: true },
    });
  const state = emptyState();
  foldLines(state, [beat(0)]);
  // A pass of the routed watch at a minute, with the collect tick live
  // (below its 30-minute ceiling) or absent between runs.
  const pass = (minute: number, live: boolean) =>
    t.send(
      watchLines(state, at(minute), new Set(), new Set(), false, null, () =>
        live ? 30 * 60_000 : undefined,
      ),
      minute,
    );
  const incidents = () =>
    t.sends.filter((send) =>
      send[2]?.includes('INCIDENT collector-stale collector:actions stale'),
    ).length;
  // Held by a live tick from the first stale sample: nothing is sent yet.
  expect(pass(11, true)).toEqual([]);
  expect(incidents()).toBe(0);
  // The first eligible sample sends; the ticks then drift for the same
  // stale heartbeat, and the lead is not woken again.
  for (let minute = 12; minute < 30; minute++) pass(minute, minute % 2 === 1);
  expect(incidents()).toBe(1);
  // Past the ceiling a live tick no longer holds it: still the same episode.
  expect(pass(31, true)).toEqual([]);
  expect(pass(32, false)).toEqual([]);
  expect(incidents()).toBe(1);
  // The heartbeat recovers: the mark clears, so a later episode sends again.
  foldLines(state, [beat(33)]);
  pass(34, false);
  pass(45, true);
  expect(incidents()).toBe(1);
  expect(pass(46, false)).toEqual([
    'INCIDENT collector-stale collector:actions stale 13',
  ]);
  expect(incidents()).toBe(2);
  for (let minute = 47; minute < 60; minute++) pass(minute, minute % 2 === 1);
  expect(incidents()).toBe(2);
  expect(t.sends.every((send) => send[1] === LEAD)).toBe(true);
});

test('a held line keeps the send mark of its own kind and subject only', () => {
  const t = setup();
  const actions = 'ACTION collector-stale collector:actions stale 20';
  const history = 'ACTION collector-stale collector:history stale 20';
  expect(t.send([actions, history], 0)).toHaveLength(2);
  // Held: actions keeps its mark; history, absent and not held, loses it,
  // and a held line of a kind no route knows keeps nothing.
  t.send(
    [
      'NOTE collector-stale collector:actions held 21',
      'NOTE constructor collector:history held 21',
    ],
    1,
  );
  expect(Object.keys(JSON.parse(readFileSync(t.stateFile, 'utf8')))).toEqual([
    'collector-stale collector:actions stale',
  ]);
  expect(t.send([actions, history], 2)).toEqual([
    'INCIDENT collector-stale collector:history stale 20',
  ]);
});

test('landing-health-red goes to the lead once per reason until the hook reports ok', () => {
  const t = setup();
  const unreadable =
    'ACTION landing-health-red landing:health history-unreadable 195';
  const later =
    'ACTION landing-health-red landing:health history-unreadable 400';
  const noDeploy = 'ACTION landing-health-red landing:health no-deploy-7h 420';
  expect(ROUTES['landing-health-red']).toEqual({
    to: 'lead',
    everyMin: Infinity,
  });
  t.send([unreadable], 0);
  t.send([later], 205);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  expect(t.sends[0]![2]).toContain(unreadable);
  t.send([noDeploy], 225);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD]);
  expect(t.sends[1]![2]).toContain(noDeploy);
  t.send([], 230);
  t.send([noDeploy], 235);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD, LEAD]);
});

test('only the first finding for a merge-bypass commit and reason goes to the desk', () => {
  const t = setup();
  const line = 'INCIDENT merge-bypass commit:123456789abc no-review-gates 0';
  t.send([line], 0);
  t.send([], 120);
  t.send([line], 122);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
});

test.each([
  'ACTION factory-idle factory:all idle 0',
  'ACTION gate-budget gate:555 no-reset-yet 0',
  'ACTION reset-over-cap ask:staging-reset-555-over open 10',
  'ACTION train-red-unclassified train:253 red 20',
  'ACTION rm-recycle-due agent:rm tokens 300',
])('logs %s without waking any session', (line) => {
  const t = setup();
  t.send([line], 0);
  t.send([line], 120);
  expect(t.sends).toEqual([]);
  expect(t.out).toEqual([`logged: ${line}`]);
});

test('sends overdue decisions to the desk', () => {
  const t = setup();
  t.send(['ACTION ask-open for:lead past-due 30'], 0);
  expect(t.sends[0]!.slice(1, 3)).toEqual([
    LEAD,
    'WATCH: DECISION ask-open for:lead past-due 30',
  ]);
});

test('an overdue project ask waits for its own desk if the roster still points at a sibling', () => {
  const sibling = { id: PLATFORM, team: 'sibling', role: 'lead' };
  const local = { id: LEAD, role: 'lead' };
  const t = setup(
    0,
    { code: 0, stdout: listing(sibling, local) },
    'queue',
    true,
    {
      FACTORY_PROJECT_ID: 'shop',
    },
  );
  const line = 'ACTION ask-open for:lead past-due 30';
  expect(t.send([line], 0, { lead: sibling.id })).toEqual([]);
  expect(t.sends).toEqual([]);
  expect(t.send([line], 1, { lead: local.id })).toEqual([
    'DECISION ask-open for:lead past-due 30',
  ]);
  expect(t.sends[0]!.slice(1, 3)).toEqual([
    LEAD,
    '[shop] WATCH: DECISION ask-open for:lead past-due 30',
  ]);
});

test('a waiting PR goes only to its owning seat and is logged if it has none', () => {
  const t = setup();
  const waiting = 'ACTION pr-waiting pr:1585 ready 121';
  t.send([waiting, 'ACTION pr-waiting pr:7 ready 121'], 0);
  expect(t.sends.map((send) => send[1])).toEqual([OWNER]);
  expect(t.out).toContain('logged: ACTION pr-waiting pr:7 ready 121');
});

test.each([
  ['g5', G5],
  ['g6', G6],
])('review wait goes to %s once per head', (role, id) => {
  const t = setup();
  const line = (sha: string, age: number) =>
    `ACTION review-waiting pr:1585 ${role}:${sha} ${age}`;
  t.send([line('a'.repeat(40), 121)], 0);
  t.send([line('a'.repeat(40), 351)], 230);
  t.send([line('b'.repeat(40), 121)], 352);
  expect(t.sends.map((send) => send[1])).toEqual([id, id]);
});

test('an escalation reaches the lead once per cause, and again only after four hours while it stays', () => {
  const t = setup();
  const line = 'ACTION escalate esc:pr-stalled:9827 raised 30';
  const texts = new Map([
    [
      'esc:pr-stalled:9827',
      '#9827 approved but conflicts with main, no seat took it, tried: owner and two seats, decide: who merges main',
    ],
  ]);
  t.send([line], 0, undefined, undefined, undefined, texts);
  t.send(
    ['ACTION escalate esc:pr-stalled:9827 raised 60'],
    30,
    undefined,
    undefined,
    undefined,
    texts,
  );
  t.send([line], 241, undefined, undefined, undefined, texts);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD, LEAD]);
  expect(t.sends[0]![2]).toBe(
    'WATCH: ESCALATE: #9827 approved but conflicts with main, no seat took it, tried: owner and two seats, decide: who merges main',
  );
  // A line without its text sends nothing.
  const bare = setup();
  bare.send([line], 0);
  expect(bare.sends).toEqual([]);
});

test('a green head the factory cannot ask a review for tells its owner, or the lead, what is missing once per head', () => {
  const t = setup();
  const head = 'a'.repeat(40);
  const line = (number: number) =>
    `ACTION review-self-check pr:${number} g6:${head} head-line,g6-tests`;
  t.send([line(1585), line(7)], 0);
  t.send([line(1585), line(7)], 30);
  expect(t.sends.map((send) => send[1])).toEqual([OWNER, LEAD]);
  expect(t.sends[0]![2]).toContain(
    `#1585 is green at aaaaaaaaa, but its G6 review cannot be asked: its Self-check is missing head-line, g6-tests. Run crewmill review '${PRODUCT.repo}#1585' --checklist`,
  );
  expect(t.sends[0]![2]).toContain(`--head ${head}`);
});

test.each(['dequeue', 'draft-red'])(
  'the owner hears the %s deadline and the lead hears when there is no seat',
  (cause) => {
    const t = setup();
    const head = 'a'.repeat(40);
    t.send(
      [`ACTION pr-deadline pr:1585 ${cause}:${head} 2026-12-24T10:30Z`],
      0,
    );
    t.send([`ACTION pr-unrouted pr:1585 ${cause}:${head} no-seat`], 1);
    expect(t.sends.map((send) => send[1])).toEqual([OWNER, LEAD]);
    expect(t.sends[0]![2]).toContain('10:30 UTC');
  },
);

test("a routed fix's deadline goes to its live owner only, once per deadline", () => {
  const t = setup();
  const head = 'a'.repeat(40);
  const line = (number: number, cause: string, due: string) =>
    `ACTION pr-deadline pr:${number} ${cause}:${head} ${due}`;
  t.send(
    [
      line(1585, 'g5', '2026-12-24T10:30Z'),
      // No live owner: nobody is told; the mover routes it on.
      line(7, 'g5', '2026-12-24T10:30Z'),
    ],
    0,
  );
  t.send([line(1585, 'g5', '2026-12-24T10:30Z')], 30);
  expect(t.sends.map((send) => send[1])).toEqual([OWNER]);
  expect(t.sends[0]![2]).toContain(
    'G5 asked for changes on #1585 at aaaaaaaaa and no fix is pushed: push the fix by 10:30 UTC, or the factory hands it to another builder seat.',
  );
  // A new deadline on the same head (a seat that took it over) is told too.
  t.send([line(1585, 'g5', '2026-12-24T11:30Z')], 60);
  expect(t.sends).toHaveLength(2);
  const stale = setup();
  stale.send([line(1585, 'self-check', '2026-12-24T10:30Z')], 0);
  expect(stale.sends[0]![2]).toContain(
    `the Self-check of #1585 names another head than aaaaaaaaa: run crewmill review '${PRODUCT.repo}#1585' --checklist, update the Self-check for its head, then ask with --head ${head} by 10:30 UTC`,
  );
  // Only the exact shape is sent.
  const odd = setup();
  expect(
    odd.send(
      [
        `ACTION pr-deadline pr:1585 g5:${head} 10:30`,
        `ACTION pr-deadline pr:1585 g7:${head} 2026-12-24T10:30Z`,
      ],
      0,
    ),
  ).toEqual([]);
});

test('a routed fix no seat could take goes to the lead once per head, cause and reason', () => {
  const t = setup();
  const head = 'a'.repeat(40);
  const line = `ACTION pr-unrouted pr:1585 g6:${head} no-seat`;
  t.send([line], 0);
  t.send([line], 30);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  expect(t.sends[0]![2]).toContain(
    'G6 asked for changes on #1585 at aaaaaaaaa and no fix is pushed; its owner let the deadline pass and no builder seat is free to take it: fix it, free a seat, or hold it.',
  );
  expect(t.send([`ACTION pr-unrouted pr:1585 g6:${head} other`], 31)).toEqual(
    [],
  );
  // A free seat the task runner cannot start yet: the lead learns the
  // factory still hands the fix over once one can start.
  t.send([`ACTION pr-unrouted pr:1585 g6:${head} no-room`], 32);
  t.send([`ACTION pr-unrouted pr:1585 g6:${head} no-room`], 60);
  expect(t.sends).toHaveLength(2);
  expect(t.sends[1]![2]).toContain(
    'G6 asked for changes on #1585 at aaaaaaaaa and no fix is pushed; its owner let the deadline pass and a builder seat is free, but the task runner cannot start it now (a session cap or a hold on fresh starts): the factory hands the fix over once a seat can start, unless you fix it or hold it first.',
  );
});

test('an approved pull request conflicting past its limit tells its live builder owner once per head to merge the base, with the paths, and nobody else', () => {
  // pr-mover.ts, approved-dirty (issue 3, build step 4). A pull request no
  // live builder owns goes to a seat through the hand-off passes instead.
  const t = setup();
  const head = 'a'.repeat(40);
  const line = (number: number, files: string) =>
    `ACTION merge-base pr:${number} ${head}:${files} 15`;
  const lines = [line(1585, 'src/app.ts,docs/a.md'), line(7, ''), line(8, '')];
  expect(t.send(lines, 0)).toEqual([line(1585, 'src/app.ts,docs/a.md')]);
  expect(t.send(lines, 30)).toEqual([]);
  expect(t.sends.map((send) => send[1])).toEqual([OWNER]);
  expect(t.sends[0]![2]).toContain(
    `#1585 was approved at aaaaaaaaa and has conflicted with ${PRODUCT.base} for 15 min. Merge ${PRODUCT.base} into its branch, resolve the conflicts without other changes, and push: a clean merge keeps the approvals, and otherwise the factory asks the re-review of the merge once its checks pass. Conflicting files include src/app.ts, docs/a.md.`,
  );
  const unlisted = setup();
  unlisted.send([line(1585, '')], 0);
  expect(unlisted.sends[0]![2]).toContain(
    'Could not list the conflicting files.',
  );
});

test('a pull request the mover has no action left on reaches the lead once per head and state, as a decision', () => {
  const t = setup();
  const head = 'a'.repeat(40);
  const line = `ACTION pr-stalled pr:1585 review-owed:${head} 20 ask:error(2),ask:lost`;
  expect(t.send([line], 0)).toEqual([line.replace('ACTION', 'DECISION')]);
  expect(t.sends).toEqual([
    [
      'send',
      LEAD,
      `WATCH: DECISION pr-stalled pr:1585 review-owed:${head} 20 ask:error(2),ask:lost | https://github.com/${PRODUCT.repo}/pull/1585 has been review-owed for 20 min at aaaaaaaaa, and the factory has no action left on it (tried ask:error(2), ask:lost): hand it to a seat, rule on it, or hold it.`,
      '--behavior',
      'queue',
      '--no-wait',
    ],
  ]);
  // Its age grows; it is still the same report.
  t.send([line.replace(' 20 ', ' 80 ')], 60);
  expect(t.sends).toHaveLength(1);
  // Another state of the same head is another report.
  t.send([`ACTION pr-stalled pr:1585 review-blocked:${head} 30 tell:done`], 61);
  expect(t.sends).toHaveLength(2);
  // A line the pattern refuses sends nothing.
  const bad = setup();
  bad.send(
    [
      `ACTION pr-stalled pr:1585 review-owed:${head} 20 ask:refused extra`,
      `ACTION pr-stalled pr:1585 review-owed:${head.slice(1)} 20 ask:refused`,
    ],
    0,
  );
  expect(bad.sends).toEqual([]);
});

test('each message delivered to the lead is counted with its kinds, and no other', () => {
  const counted: string[][] = [];
  const t = setup();
  const head = 'a'.repeat(40);
  const lines = [
    `ACTION pr-stalled pr:1585 review-owed:${head} 20 ask:refused`,
    'INCIDENT fleet-readiness-stale fleet:ci stale 0',
    GREEN,
  ];
  notifyRoutes(lines, {
    ownerRoles: () => ['frontendA'],
    run: (_command, args) =>
      args[0] === 'ls'
        ? { code: 0, stdout: LISTED, stderr: '' }
        : { code: 0, stdout: '', stderr: '' },
    now: at(0),
    stateFile: t.stateFile,
    jobFile: t.jobFile,
    roster,
    leadMessage: (kinds) => counted.push(kinds),
    out: () => {},
  });
  // One message to the lead with its two lines; the owner's is not counted.
  expect(counted).toEqual([['pr-stalled', 'fleet-readiness-stale']]);
  // A send that fails is not counted.
  const failed: string[][] = [];
  const f = setup(1);
  notifyRoutes([lines[1]!], {
    run: (_command, args) =>
      args[0] === 'ls'
        ? { code: 0, stdout: LISTED, stderr: '' }
        : { code: 1, stdout: '', stderr: 'no' },
    now: at(0),
    stateFile: f.stateFile,
    jobFile: f.jobFile,
    roster,
    leadMessage: (kinds) => failed.push(kinds),
    out: () => {},
  });
  expect(failed).toEqual([]);
});

test('a stale fleet readiness incident reaches the lead and is deduplicated', () => {
  const incident = 'INCIDENT fleet-readiness-stale fleet:ci stale 0';
  const t = setup();
  expect(t.send([incident], 0)).toEqual([incident]);
  expect(t.send([incident], 1)).toEqual([]);
  expect(t.sends).toEqual([
    ['send', LEAD, `WATCH: ${incident}`, '--behavior', 'queue', '--no-wait'],
  ]);
});

test('a conflicted approved pull request no builder owns goes to the lead once per head, marked when it is priority', () => {
  // #9827, a priority revert with both approvals, sat conflicted and nobody
  // was told (issue 505, item 3).
  const t = setup();
  const head = '1'.repeat(40);
  const line = `ACTION pr-conflict pr:9827 ${head} 0`;
  const labels = (subject: string) =>
    subject === 'pr:9827' ? ['train-priority'] : [];
  t.send([line], 0, undefined, undefined, labels);
  expect(t.sends.map((send) => send[1])).toEqual([LEAD]);
  expect(t.sends[0]![2]).toContain(
    'priority: no builder owns it. #9827 conflicts with main. Merge main',
  );
  // Once per head: the next tick sends nothing, a new head sends again.
  t.send([line], 2, undefined, undefined, labels);
  expect(t.sends).toHaveLength(1);
  const moved = `ACTION pr-conflict pr:9827 ${'2'.repeat(40)} 0`;
  t.send([moved], 4, undefined, undefined, labels);
  expect(t.sends).toHaveLength(2);
  // The project's queue priority label marks it too.
  const queued = setup();
  queued.send([line], 0, undefined, undefined, (subject) =>
    subject === 'pr:9827' ? [PRODUCT.labels.queuePriority!] : [],
  );
  expect(queued.sends[0]![2]).toContain('priority: no builder owns it.');
  // Without the label there is no priority mark.
  const plain = setup();
  plain.send([line], 0, undefined, undefined, () => []);
  expect(plain.sends[0]![2]).toContain('WATCH: ' + line);
  expect(plain.sends[0]![2]).toContain('| no builder owns it. #9827');
  expect(plain.sends[0]![2]).not.toContain('priority:');
});

test('a conflicted pull request whose owning builder is not live waits for that builder, not the lead', () => {
  const head = '1'.repeat(40);
  const line = `ACTION pr-conflict pr:1585 ${head} 0`;
  const ls = without(OWNER);
  const t = setup(0, ls);
  t.send([line], 0);
  expect(t.sends).toEqual([]);
  // The owner's seat is live again on the same head: it is told then.
  ls.stdout = LISTED;
  t.send([line], 2);
  expect(t.sends.map((send) => send[1])).toEqual([OWNER]);
  // An owned one that is live goes to its owner only.
  const owned = setup();
  owned.send([line], 0);
  expect(owned.sends.map((send) => send[1])).toEqual([OWNER]);
});

test('conflict notices require a bounded PR number and a full head', () => {
  const t = setup();
  const head = '1'.repeat(40);
  expect(
    t.send(
      [
        `ACTION pr-conflict pr:1585 ${head} 0 extra text`,
        'ACTION pr-conflict pr:1585 deadbeef 0',
        `ACTION pr-conflict pr:99999999999 ${head} 0`,
      ],
      0,
    ),
  ).toEqual([]);
  expect(t.sends).toEqual([]);
});

test('an issue no builder can start goes to the lead once for each issue and label', () => {
  const t = setup();
  const line = 'ACTION issue-no-seat issue:4091 retired ci-tests';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends).toEqual([
    [
      'send',
      LEAD,
      expect.stringContaining(
        'WATCH: ACTION issue-no-seat issue:4091 retired ci-tests | no builder can start it',
      ),
      '--behavior',
      'queue',
      '--no-wait',
    ],
  ]);
  // Still there on every later tick, even after a day: not sent again.
  expect(t.send([line], 2)).toEqual([]);
  expect(t.send([line], 24 * 60)).toEqual([]);
  expect(t.send([], 24 * 60 + 2)).toEqual([]);
  expect(t.send([line], 24 * 60 + 4)).toEqual([]);
  // Another label on the same issue, or another issue, is news.
  expect(
    t.send(['ACTION issue-no-seat issue:4091 retired dispatcher'], 24 * 60 + 6),
  ).toEqual(['ACTION issue-no-seat issue:4091 retired dispatcher']);
  expect(
    t.send(['ACTION issue-no-seat issue:4092 no-seat alpha-site'], 24 * 60 + 8),
  ).toEqual(['ACTION issue-no-seat issue:4092 no-seat alpha-site']);
  expect(t.sends).toHaveLength(3);
});

test('an issue dispatch never starts goes to the lead once for each issue and cause, with what to decide', () => {
  const t = setup();
  const line = 'ACTION issue-never-starts issue:4110 no-role 0';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends).toEqual([
    [
      'send',
      LEAD,
      expect.stringContaining(
        'WATCH: ACTION issue-never-starts issue:4110 no-role 0 | dispatch never starts it: add a builder role label or close it',
      ),
      '--behavior',
      'queue',
      '--no-wait',
    ],
  ]);
  // Still there later, or gone and back: not sent again.
  expect(t.send([line], 2)).toEqual([]);
  expect(t.send([], 24 * 60)).toEqual([]);
  expect(t.send([line], 24 * 60 + 2)).toEqual([]);
  // Another cause of the same issue, or another issue, is news.
  expect(
    t.send(['ACTION issue-never-starts issue:4110 done 0'], 24 * 60 + 4),
  ).toEqual(['ACTION issue-never-starts issue:4110 done 0']);
  expect(t.sends[1]![2]).toContain(
    'dispatch never starts it: close it, or file what is still to do as a new issue',
  );
  expect(
    t.send(['ACTION issue-never-starts issue:4111 no-role 0'], 24 * 60 + 6),
  ).toEqual(['ACTION issue-never-starts issue:4111 no-role 0']);
  expect(t.sends).toHaveLength(3);
});

test('an issue with an unread Depends on line goes to the lead once for each issue, with how to write it', () => {
  const t = setup();
  const line = 'ACTION issue-depends-unread issue:4120 unread 0';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends).toEqual([
    [
      'send',
      LEAD,
      expect.stringContaining(
        'WATCH: ACTION issue-depends-unread issue:4120 unread 0 | its Depends on line names nothing dispatch reads, so it starts without waiting: write Depends on: #N or Depends on: issue N',
      ),
      '--behavior',
      'queue',
      '--no-wait',
    ],
  ]);
  // Still there later, or gone and back: not sent again.
  expect(t.send([line], 2)).toEqual([]);
  expect(t.send([], 24 * 60)).toEqual([]);
  expect(t.send([line], 24 * 60 + 2)).toEqual([]);
  // Another issue is news.
  expect(
    t.send(['ACTION issue-depends-unread issue:4121 unread 0'], 24 * 60 + 4),
  ).toEqual(['ACTION issue-depends-unread issue:4121 unread 0']);
  expect(t.sends).toHaveLength(2);
});

test('an issue that needs a capability no slot has is told with its own hint', () => {
  const t = setup();
  const line = 'ACTION issue-no-seat issue:4097 capability needs-host';
  expect(t.send([line], 0)).toEqual([line]);
  expect(t.sends[0]![2]).toContain('no builder slot has a capability it needs');
});

test('an orphaned release freeze goes to the lead once as its age changes', () => {
  const t = setup();
  const finding =
    'ACTION release-freeze-stale freeze:30000000-0000-4000-8000-000000000001 stale';
  expect(t.send([`${finding} 7`], 0)).toEqual([`${finding} 7`]);
  expect(t.send([`${finding} 8`], 1)).toEqual([]);
  expect(t.sends).toHaveLength(1);
  expect(t.sends[0]).toContain(LEAD);
});

test('the manual watch suppresses an already routed release-freeze finding and reports a stale watch job', () => {
  const finding =
    'ACTION release-freeze-stale freeze:30000000-0000-4000-8000-000000000001 stale 12';
  const fresh = { at: '2026-12-12T18:00:00.000Z', refused: [] };
  expect(
    withoutRouted([finding], fresh, new Date('2026-12-12T18:01:00Z')),
  ).toEqual([]);
  expect(
    withoutRouted([finding], fresh, new Date('2026-12-12T18:30:00Z')),
  ).toEqual([finding, 'ACTION collector-stale collector:watch-job stale 30']);
});

test('effectiveWatchRoutes applies per-kind target, interval and once overrides while preserving prefix and includeCount', () => {
  const routes = effectiveWatchRoutes({
    'hw-cpu-pressure': { to: 'platform', everyMin: 120 },
    'main-push-red': { everyMin: null, once: true },
    'smoke-red': { everyMin: 30 },
    'hw-battery': { to: 'log', everyMin: 180 },
    'merge-bypass': { once: false },
  });
  expect(routes['hw-cpu-pressure']).toEqual({ to: 'platform', everyMin: 120 });
  expect(routes['main-push-red']).toEqual({
    to: 'lead',
    everyMin: Infinity,
    once: true,
  });
  expect(routes['smoke-red']).toEqual({
    to: 'lead',
    everyMin: 30,
    prefix: 'INCIDENT',
  });
  expect(routes['hw-battery']).toEqual({
    to: 'log',
    everyMin: 180,
    includeCount: true,
  });
  expect(routes['merge-bypass']).toEqual({ to: 'lead', everyMin: Infinity });
  expect(routes['pr-blocked']).toEqual(DEFAULT_FACTORY_ROUTES['pr-blocked']);

  const displayed = watchRoutesDisplay({
    'hw-cpu-pressure': { to: 'platform', everyMin: 120 },
    'main-push-red': { everyMin: null, once: true },
  });
  expect(displayed['hw-cpu-pressure']).toEqual({
    to: 'platform',
    everyMin: 120,
  });
  expect(displayed['main-push-red']).toEqual({
    to: 'lead',
    everyMin: null,
    once: true,
  });
});

test('an approved-waiting stall goes once per head and condition to the live owner, else the lead', () => {
  const head = '1'.repeat(40);
  const line = (number: number, conditions: string, minutes = 20) =>
    `ACTION approved-waiting pr:${number} ${head}:${conditions} ${minutes}`;
  const owned = setup();
  owned.send([line(1585, 'Pre-queue_checks=cancelled')], 0);
  expect(owned.sends.map((send) => send[1])).toEqual([OWNER]);
  expect(owned.sends[0]![2]).toContain(
    'approved-waiting stall: #1585 has waited 20 min in Mergify at 111111111 on check-success=Pre-queue checks (cancelled).',
  );
  // Once: the next tick and a longer wait send nothing; a new condition does.
  owned.send([line(1585, 'Pre-queue_checks=cancelled', 40)], 2);
  expect(owned.sends).toHaveLength(1);
  owned.send([line(1585, 'Pre-queue_checks=failure', 60)], 4);
  expect(owned.sends).toHaveLength(2);
  // No live builder owner: the lead, saying so.
  const orphan = setup(0, without(OWNER));
  orphan.send([line(1585, 'Pre-queue_checks=missing')], 0);
  expect(orphan.sends.map((send) => send[1])).toEqual([LEAD]);
  expect(orphan.sends[0]![2]).toContain(
    'no live builder owns it. approved-waiting stall: #1585',
  );
  const unowned = setup();
  unowned.send([line(9827, 'Pre-queue_checks=cancelled')], 0);
  expect(unowned.sends.map((send) => send[1])).toEqual([LEAD]);
  // A malformed line sends nothing.
  const bad = setup();
  bad.send([`ACTION approved-waiting pr:1585 deadbeef:x=y 20`], 0);
  expect(bad.sends).toEqual([]);
});

test('a check request nudge and stall go once per head to the live owner or the desk', () => {
  const head = '1'.repeat(40);
  const nudge = `ACTION checks-not-requested pr:1585 ${head} 30`;
  const stall = `ACTION checks-missing pr:1585 ${head} 20`;
  const owned = setup();
  owned.send([nudge], 0);
  expect(owned.sends.map((send) => send[1])).toEqual([OWNER]);
  expect(owned.sends[0]![2]).toContain(
    'run crewmill-task request-checks pr:1585 (once per review round)',
  );
  owned.send([`ACTION checks-not-requested pr:1585 ${head} 60`], 2);
  expect(owned.sends).toHaveLength(1);
  owned.send([stall], 4);
  expect(owned.sends).toHaveLength(2);
  expect(owned.sends[1]![2]).toContain(
    'required checks missing on head 111111111 of #1585',
  );
  expect(owned.sends[1]![2]).toContain(
    'for a requested check that was skipped or never created, run crewmill-task request-checks pr:1585 again',
  );
  const orphan = setup(0, without(OWNER));
  orphan.send([nudge, stall], 0);
  expect(orphan.sends.map((send) => send[1])).toEqual([LEAD]);
  expect(existsSync(orphan.stateFile)).toBe(true);
  expect(
    Object.keys(JSON.parse(readFileSync(orphan.stateFile, 'utf8'))),
  ).toEqual([
    `checks-not-requested pr:1585 ${head} desk`,
    `checks-missing pr:1585 ${head} desk`,
  ]);
  for (const send of owned.sends)
    expect(orphan.sends[0]![2]).toContain(send[2]!.split(' | ')[1]!);
  const unowned = setup();
  unowned.send([`ACTION checks-missing pr:9827 ${head} 20`], 0);
  expect(unowned.sends.map((send) => send[1])).toEqual([LEAD]);
});

test('a log-only check notice spends one receipt without reading sessions', () => {
  const kind = 'checks-missing';
  const original = ROUTES[kind]!;
  try {
    Object.assign(ROUTES, { [kind]: { ...original, to: 'log' } });
    const ls = Object.defineProperty({ code: 0, stdout: '' }, 'stdout', {
      enumerable: true,
      get() {
        throw new Error('unexpected session listing');
      },
    });
    const t = setup(0, ls);
    const line = `ACTION checks-missing pr:1585 ${'1'.repeat(40)} 20`;
    t.send([line], 0);
    t.send([line], 2);
    expect(
      t.out.filter((message) => message === `logged: ${line}`),
    ).toHaveLength(1);
    expect(t.sends).toEqual([]);
  } finally {
    Object.assign(ROUTES, { [kind]: original });
  }
});

test('an unreadable session list keeps the desk receipt and leaves the watcher quiet', () => {
  const ls = without(OWNER);
  const t = setup(0, ls);
  const line = `ACTION checks-missing pr:1585 ${'1'.repeat(40)} 20`;
  expect(t.send([line], 0)).toEqual([line]);
  const receipt = readFileSync(t.stateFile, 'utf8');
  Object.assign(ls, DAEMON_STARTING);
  expect(t.send([line], 2)).toEqual([]);
  expect(readJob(t.jobFile)?.refused).toEqual([]);
  expect(readFileSync(t.stateFile, 'utf8')).toEqual(receipt);
});

test('a closed owner leaves the desk its own once-per-head checks notice', () => {
  const ls = without();
  const t = setup(0, ls);
  const stall = `ACTION checks-missing pr:1585 ${'1'.repeat(40)} 20`;
  t.send([stall], 0);
  t.send([stall], 2);
  ls.stdout = without(OWNER, LEAD).stdout;
  t.send([stall], 4);
  ls.stdout = without(OWNER).stdout;
  t.send([stall], 6);
  t.send([stall], 8);
  expect(t.sends.map((send) => send[1])).toEqual([OWNER, LEAD]);
});

test('host memory reaches the lead daily even as the size and PID change', () => {
  const t = setup();
  const line = 'ACTION host-memory factory:memory high service (42) 2000 MiB';
  t.send([line], 0);
  t.send([], 30);
  t.send([line.replace('42', '43').replace('2000', '2500')], 1439);
  expect(t.sends).toHaveLength(1);
  t.send([line], 1440);
  expect(t.sends).toHaveLength(2);
});

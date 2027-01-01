import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { fileTempDir, testTempDir } from '../../testing/temp-dir.ts';
import { buildModel } from '../dashboard/src/model.ts';
import { emptyState, foldLines } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import { loadProjectFile } from '../project-file.ts';
import {
  operatingSettings,
  operationsPath,
  mergeOperations,
  readOperations,
  stageOperations,
} from '../project-operations.ts';
import { QUEUE_GATE_OFF } from '../queue-gate.ts';
import { recordQueueWait } from '../queue-wait.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

test('config apply changes a limit locally and leaves the committed review controls intact', () => {
  const source = readFileSync(
    join(import.meta.dirname, '../../../.factory/project.yml'),
    'utf8',
  );
  const f = fixture(process.env, source);
  const path = join(f.checkout, '.factory/project.yml');
  const before = readFileSync(path, 'utf8');
  expect(before).toBe(source);
  const applied = f.apply({ routingPolicy: { secondSessionMarginPct: 7 } });
  expect(applied.status, applied.stderr).toBe(0);
  const shown = JSON.parse(f.run(['config', 'show']).stdout);
  expect(shown.routingPolicy.secondSessionMarginPct).toBe(7);
  expect(shown.reviewPolicy).toMatchObject(parse(source).review.policy);
  expect(readFileSync(path, 'utf8')).toBe(before);
});

const cli = resolve(import.meta.dirname, '../factory.ts');
const checkouts = new Map<string, string>();
let cachedDefaultYaml: string | undefined;

function baseProjectYaml() {
  cachedDefaultYaml ??= defaultProjectYaml();
  return cachedDefaultYaml;
}

// Tests never mutate the product checkout; reusing one committed fixture per
// project.yml avoids repeating five Git subprocesses on every test case.
function checkoutFor(projectYaml: string) {
  let checkout = checkouts.get(projectYaml);
  if (!checkout) {
    checkout = projectFixture(
      fileTempDir('factory-config-product-'),
      projectYaml,
    );
    checkouts.set(projectYaml, checkout);
  }
  return checkout;
}

function fixture(callerEnv = process.env, projectYaml = baseProjectYaml()) {
  const home = testTempDir('factory-config-');
  mkdirSync(join(home, 'agents'));
  const checkout = checkoutFor(projectYaml);
  const env: NodeJS.ProcessEnv = {
    PATH: callerEnv.PATH,
    HOME: callerEnv.HOME,
    PASEO_HOME: home,
    TMPDIR: callerEnv.TMPDIR,
    VITEST: '1',
    FACTORY_HOME: home,
    FACTORY_DATA: home,
    FACTORY_PRODUCT_DIR: checkout,
  };
  const file = join(home, 'patch.json');
  const runNode = (args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['--experimental-strip-types', ...args], {
      encoding: 'utf8',
      env: { ...env, ...overrides },
      timeout: 10_000,
    });
  const run = (args: string[], overrides?: NodeJS.ProcessEnv) =>
    runNode([cli, ...args], overrides);
  return {
    home,
    checkout,
    run,
    runNode,
    log: join(home, 'events.jsonl'),
    apply(patch: unknown, overrides?: NodeJS.ProcessEnv) {
      writeFileSync(file, JSON.stringify(patch));
      return run(
        [
          'config',
          'apply',
          '--file',
          file,
          '--reason',
          'Rehearse builder capacity',
        ],
        overrides,
      );
    },
  };
}

test('commit identity is local to operating settings and clears with null', () => {
  const f = fixture();
  const identity = {
    name: 'Example Seat',
    email: 'seat@users.noreply.github.com',
  };
  const show = () =>
    JSON.parse(f.run(['config', 'show']).stdout).commitIdentity;
  expect(show()).toBeNull();
  for (const bad of [
    1,
    false,
    [],
    'seat',
    { ...identity, extra: true },
    { email: identity.email },
    ...['', ' seat', 'seat ', '<seat>', 'seat\nname', 'seat\x00'].map(
      (name) => ({ ...identity, name }),
    ),
  ])
    expect(() => mergeOperations({}, { commitIdentity: bad })).toThrow(
      /commitIdentity/,
    );
  expect(
    f.apply({
      commitIdentity: { ...identity, email: 'private@example.invalid' },
    }).status,
  ).toBe(2);
  expect(f.apply({ commitIdentity: identity }).status).toBe(0);
  expect(show()).toEqual(identity);
  expect(f.apply({ commitIdentity: null }).status).toBe(0);
  expect(show()).toBeNull();
});

function writeOperations(home: string, current: Record<string, unknown>) {
  writeFileSync(
    operationsPath(home, 'acme/shop'),
    JSON.stringify({ version: 1, current }),
  );
}

function writeLeadRoster(home: string, lead: string) {
  writeFileSync(
    join(home, 'roster.md'),
    [
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      '| Lead | ' + lead + ' | Claude |',
    ].join('\n'),
  );
}

function writePreferredUsage(home: string) {
  const observedAt = new Date().toISOString();
  const reading = (account: string, usedPct: number, hours: number) => ({
    account,
    window: 'weekly',
    observedAt,
    resetsAt: new Date(
      Date.parse(observedAt) + hours * 3_600_000,
    ).toISOString(),
    usedPct,
  });
  writeFileSync(
    join(home, 'subscription-usage.json'),
    JSON.stringify({
      checkedAt: observedAt,
      readings: [
        reading('claude', 20, 84),
        reading('codex', 20, 84),
        reading('antigravity-gemini', 3, 36),
      ],
      notified: {},
    }),
  );
}

function writeMidWeekUsage(home: string) {
  const observedAt = new Date().toISOString();
  const resetsAt = new Date(
    Date.parse(observedAt) + 84 * 3_600_000,
  ).toISOString();
  writeFileSync(
    join(home, 'subscription-usage.json'),
    JSON.stringify({
      checkedAt: observedAt,
      readings: [
        {
          account: 'claude',
          window: 'weekly',
          observedAt,
          resetsAt,
          usedPct: 47,
        },
        {
          account: 'codex',
          window: 'weekly',
          observedAt,
          resetsAt,
          usedPct: 60,
        },
        {
          account: 'antigravity-gemini',
          window: 'weekly',
          observedAt,
          resetsAt,
          usedPct: 60,
        },
      ],
      notified: {},
    }),
  );
}

function seedQueueGateWait(home: string) {
  const paths = factoryPaths({ FACTORY_HOME: home });
  const end = Date.parse('2026-12-17T17:00:00Z');
  const start = end - 100 * 60_000;
  for (let number = 1; number <= 10; number += 1) {
    recordQueueWait(paths, {
      number,
      head: 'a'.repeat(40),
      at: new Date(end).toISOString(),
      minutes: 100,
      approvedAt: start,
      capacity: [{ start, end }],
    });
  }
  writeFileSync(
    join(paths.root, 'auto-queue.json'),
    JSON.stringify({
      42: {
        gateWait: {
          head: 'a'.repeat(40),
          kind: 'capacity',
          since: end - 80 * 60_000,
          observedAt: end,
          excluded: [],
          capacity: [{ start: end - 80 * 60_000, end }],
        },
      },
    }),
  );
  return join(paths.root, QUEUE_GATE_OFF);
}

function judgeAndStatus(f: ReturnType<typeof fixture>) {
  const log = pathToFileURL(resolve(import.meta.dirname, '../log.ts'));
  const queueWait = pathToFileURL(
    resolve(import.meta.dirname, '../queue-wait.ts'),
  );
  const autoQueue = pathToFileURL(
    resolve(import.meta.dirname, '../auto-queue.ts'),
  );
  const child = f.runNode([
    '--input-type=module',
    '--eval',
    `
      import { factoryPaths } from ${JSON.stringify(log.href)};
      import { judgeQueueWait } from ${JSON.stringify(queueWait.href)};
      import { queueGateStatusLine } from ${JSON.stringify(autoQueue.href)};
      const paths = factoryPaths();
      const now = new Date('2026-12-17T17:01:00Z');
      console.log(queueGateStatusLine(paths.root, now));
      judgeQueueWait(paths, [], now);
    `,
  ]);
  expect(child.status, child.stderr).toBe(0);
  return child.stdout.trim();
}

const extraSeats = [
  { role: 'builder-c', key: 'builderC', row: 'Builder C', label: 'web' },
  { role: 'builder-d', key: 'builderD', row: 'Builder D', label: 'platform' },
];

const customRoutingPolicy = {
  outcomes: {
    mode: 'dry',
    explorationPct: 15,
    providers: { codex: { floorPct: 15, ceilingPct: 75 } },
  },
  targetPct: 80,
  secondSessionMarginPct: 5,
  preferred: ['codex'],
  bandPct: 5,
  dwellMinutes: 15,
  boostHours: 24,
  reserved: { claude: ['reviewer', 'security'] },
  builderLastResort: ['claude'],
};

const customRoutingPolicyYaml = () =>
  baseProjectYaml().replace(
    '  weeklyPaceMarginPct: 15\n',
    '  weeklyPaceMarginPct: 15\n  secondSessionMarginPct: 5\n  routingPolicy:\n    targetPct: 85\n',
  );

const customReviewSessionsYaml = () =>
  baseProjectYaml().replace(
    '  scriptReadMarkdown:\n    - docs/program/team.md\n',
    '  scriptReadMarkdown:\n    - docs/program/team.md\n  sessions:\n    maxPerRole: 7\n    g5: 9\n',
  );

test('one CLI call applies two seats and a builder cap to the next process and audits the update', () => {
  const f = fixture();
  const before = JSON.parse(
    JSON.stringify(operatingSettings(loadProjectFile(f.checkout))),
  );
  expect(before).toMatchObject({
    maxCpuLoadPct: 150,
    maxMemoryUsedPct: 99,
    minFreeDiskPct: 5,
    sweepFreeDiskPct: 12,
  });
  const patch = {
    addBuilderSeats: extraSeats,
    maxCpuLoadPct: 100000,
    maxMemoryUsedPct: 100,
    minFreeDiskPct: 100,
    sweepFreeDiskPct: 16,
    maxBuilderSessions: before.maxBuilderSessions + 2,
    startsPerTick: 2,
    waveOrder: ['maintenance', 'launch'],
    startWaves: ['maintenance'],
    modelRoutes: { 'builder-c': ['sonnet', 'sol'] },
  };
  const updated = f.apply(patch);
  expect([updated.status, updated.stdout, updated.stderr]).toEqual([
    0,
    'Recorded operating settings for the next tick\n',
    '',
  ]);
  const after = JSON.parse(f.run(['config', 'show']).stdout);
  expect(after.builderSeats).toEqual([...before.builderSeats, ...extraSeats]);
  expect(after).toMatchObject({
    maxCpuLoadPct: 100000,
    maxMemoryUsedPct: 100,
    minFreeDiskPct: 100,
    sweepFreeDiskPct: 16,
    maxBuilderSessions: patch.maxBuilderSessions,
    startsPerTick: patch.startsPerTick,
    waveOrder: patch.waveOrder,
    startWaves: patch.startWaves,
    modelRoutes: patch.modelRoutes,
  });

  const status = f.run(['status']);
  expect(status.status).toBe(0);
  expect(status.stdout).toContain(
    `Builder sessions: at most ${patch.maxBuilderSessions}`,
  );
  expect(status.stdout).toContain('early sweep below 100%');
  expect(status.stdout).toContain('Additional builder starts wait: free disk');
  expect(status.stdout).toContain('builder-c, builder-d');
  expect(status.stdout).toContain('Rehearse builder capacity');

  const raw = readFileSync(f.log, 'utf8');
  const audit = JSON.parse(raw.trim());
  expect(audit.fields).toMatchObject({
    old: before,
    new: after,
    reason: 'Rehearse builder capacity',
  });
  expect(audit.fields.operator).toMatch(/^shell:.+/);
  const state = emptyState();
  foldLines(state, [raw.trim()]);
  expect(
    buildModel(JSON.parse(JSON.stringify(state)), Date.now()).operatingSettings,
  ).toMatchObject({
    operator: audit.fields.operator,
    reason: 'Rehearse builder capacity',
    changes: JSON.stringify(after, null, 2),
  });
});

test('reapplying matching operating settings is a no-op without writing a second audit event', () => {
  const f = fixture();
  const defaults = loadProjectFile(f.checkout);
  const patch = {
    addBuilderSeats: extraSeats,
    maxBuilderSessions: defaults.task.maxBuilderSessions + 2,
    startsPerTick: 2,
    waveOrder: ['maintenance', 'launch'],
    startWaves: ['maintenance'],
    modelRoutes: { 'builder-c': ['sonnet', 'sol'] },
  };
  expect(f.apply(patch).status).toBe(0);
  const raw = readFileSync(f.log, 'utf8');
  expect(f.apply(patch).stdout).toContain('already match');
  expect(readFileSync(f.log, 'utf8')).toBe(raw);
});

test('raising maxBuilderSessions above the registry caps warns in config apply, config show and status (issue 266)', () => {
  const f = fixture();
  // As projectEnv gives a command of a project in an installation registry.
  const capped = {
    FACTORY_PROJECT_ID: 'shop',
    FACTORY_PROJECT_MAX_SESSIONS: '4',
    FACTORY_INSTALLATION_MAX_SESSIONS: '9',
  };
  const applied = f.apply({ maxBuilderSessions: 8 }, capped);
  const { reviewSessions } = JSON.parse(f.run(['config', 'show']).stdout);
  const sessions = 8 + reviewSessions.g5 + reviewSessions.g6;
  const project =
    "this project's cap in the installation registry is 4 builder sessions, below its maxBuilderSessions 8, so at most 4 builders run at once; raise it with `crewmill project cap shop 8`";
  const installation = `the installation's cap is 9 builder and review sessions across all projects, below this project's maxBuilderSessions 8 plus its review session limits (G5 ${reviewSessions.g5}, G6 ${reviewSessions.g6}), ${sessions} in all; raise it with \`crewmill project cap ${sessions}\``;
  expect([applied.status, applied.stdout, applied.stderr]).toEqual([
    0,
    `Recorded operating settings for the next tick\nwarning: ${project}\nwarning: ${installation}\n`,
    '',
  ]);
  expect(JSON.parse(f.run(['config', 'show'], capped).stdout).warnings).toEqual(
    [project, installation],
  );
  const status = f.run(['status'], capped);
  expect(status.status).toBe(0);
  expect(status.stdout).toContain(`Session cap: ${project}\n`);
  expect(status.stdout).toContain(`Session cap: ${installation}\n`);

  // Caps that leave room say nothing; reapplying still checks them.
  const room = {
    FACTORY_PROJECT_ID: 'shop',
    FACTORY_PROJECT_MAX_SESSIONS: '8',
    FACTORY_INSTALLATION_MAX_SESSIONS: String(sessions),
  };
  expect(f.apply({ maxBuilderSessions: 8 }, room).stdout).toBe(
    'Operating settings already match\n',
  );
  expect(f.apply({ maxBuilderSessions: 8 }, capped).stdout).toBe(
    `Operating settings already match\nwarning: ${project}\nwarning: ${installation}\n`,
  );
  expect(JSON.parse(f.run(['config', 'show'], room).stdout)).not.toHaveProperty(
    'warnings',
  );
  expect(f.run(['status'], room).stdout).not.toContain('Session cap:');
});

test('the owner turns second sessions down or off by command (issue 4838)', () => {
  const f = fixture();
  expect(f.apply({ maxSecondSessions: 0 }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).maxSecondSessions).toBe(
    0,
  );
  expect(f.run(['status']).stdout).toContain('at most 0 seats');
});

test('accepts neon first in desk modelRoutes and still refuses unreviewed routes for the desk', () => {
  const f = fixture();
  expect(JSON.parse(f.run(['config', 'show']).stdout).modelRoutes.lead).toEqual(
    ['antigravity-opus', 'opus', 'astra', 'neon'],
  );

  const applied = f.apply({
    modelRoutes: { lead: ['neon', 'antigravity-opus', 'opus', 'astra'] },
  });
  expect([applied.status, applied.stdout, applied.stderr]).toEqual([
    0,
    'Recorded operating settings for the next tick\n',
    '',
  ]);
  expect(JSON.parse(f.run(['config', 'show']).stdout).modelRoutes.lead).toEqual(
    ['neon', 'antigravity-opus', 'opus', 'astra'],
  );

  const refused = f.apply({ modelRoutes: { lead: ['sonnet'] } });
  expect(refused.status).toBe(2);
  expect(refused.stdout).toContain('outside the role');
  expect(JSON.parse(f.run(['config', 'show']).stdout).modelRoutes.lead).toEqual(
    ['neon', 'antigravity-opus', 'opus', 'astra'],
  );

  const withNeon = baseProjectYaml().replace(
    '  desk: lead\n',
    '  desk: lead\n  modelRoutes:\n    lead: [neon, opus]\n',
  );
  expect(loadProjectFile(checkoutFor(withNeon)).task.modelRoutes).toEqual({
    lead: ['neon', 'opus'],
  });
  const withSonnet = baseProjectYaml().replace(
    '  desk: lead\n',
    '  desk: lead\n  modelRoutes:\n    lead: [sonnet]\n',
  );
  expect(() => loadProjectFile(checkoutFor(withSonnet))).toThrow(
    'outside the role',
  );
});

test('the CLI fixture stays isolated when its caller is a lead session', () => {
  const f = fixture({
    ...process.env,
    PASEO_AGENT_ID: 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2',
    PASEO_WORKSPACE_ID: 'lead-workspace',
    FACTORY_AGENT_ROLE: 'lead',
  });
  const result = f.apply({ startsPerTick: 2 });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const event = JSON.parse(readFileSync(f.log, 'utf8'));
  expect(event.fields.operator).toMatch(/^shell:/);
  expect(event.fields.new.startsPerTick).toBe(2);
});

test.each([
  [
    { maxBuilderSessions: 20, review: {} },
    'Only installation operating settings',
  ],
  [{ modelRoutes: { security: ['astra'] } }, 'outside the role'],
  ...[
    'maxCpuLoadPct',
    'maxMemoryUsedPct',
    'minFreeDiskPct',
    'sweepFreeDiskPct',
  ].flatMap((key) =>
    [
      0,
      -1,
      1.5,
      key === 'maxCpuLoadPct' ? Number.MAX_SAFE_INTEGER + 1 : 101,
    ].map((value): [Record<string, number>, string] => [{ [key]: value }, key]),
  ),
  [{ maxBuilderSessions: 0 }, 'maxBuilderSessions'],
  [{ maxSecondSessions: -1 }, 'maxSecondSessions'],
])(
  'rejects invalid operating patch %j without changing settings',
  (patch, message) => {
    const f = fixture();
    const result = f.apply(patch);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain(message);
    expect(readOperations(operationsPath(f.home, 'acme/shop'), f.log)).toEqual(
      {},
    );
    expect(existsSync(f.log)).toBe(false);
  },
);

test('rejects a builder caller without changing settings', () => {
  const f = fixture();
  const result = f.apply(
    { addBuilderSeats: extraSeats },
    {
      PASEO_AGENT_ID: 'a9311f5f-example',
      FACTORY_AGENT_ROLE: 'builder-c',
    },
  );
  expect(result.status).toBe(2);
  expect(result.stdout).toContain(
    'Use the owner shell or current lead session',
  );
  expect(readOperations(operationsPath(f.home, 'acme/shop'), f.log)).toEqual(
    {},
  );
  expect(existsSync(f.log)).toBe(false);
});

describe('crewmill capacity --clear', () => {
  const lead = 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2';
  const cleared = (home: string) => join(home, 'capacity-cleared.json');

  test.each([
    [
      'a builder session',
      { PASEO_AGENT_ID: lead, FACTORY_AGENT_ROLE: 'builder-c' },
    ],
    [
      'an unrostered lead session',
      { PASEO_AGENT_ID: 'a9311f5f-example', FACTORY_AGENT_ROLE: 'lead' },
    ],
    ['a role without a session', { FACTORY_AGENT_ROLE: 'lead' }],
  ])('refuses %s and writes nothing', (_who, identity) => {
    const f = fixture();
    writeLeadRoster(f.home, lead);
    writeFileSync(
      join(f.home, 'capacity.json'),
      JSON.stringify({
        claude: {
          until: '2099-01-01T00:00:00.000Z',
          seen: '2026-12-19T16:39:45.340Z',
          session: 'c4007cd6',
        },
      }),
    );
    const before = readFileSync(join(f.home, 'capacity.json'), 'utf8');
    const result = f.run(['capacity', '--clear', 'claude'], identity);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Use the owner shell or current lead session',
    );
    expect(existsSync(cleared(f.home))).toBe(false);
    expect(readFileSync(join(f.home, 'capacity.json'), 'utf8')).toBe(before);
  });

  test.each([
    ['the owner shell', {}],
    [
      'the current lead session',
      { PASEO_AGENT_ID: lead, FACTORY_AGENT_ROLE: 'lead' },
    ],
  ])('lets %s clear an account in the shared root', (_who, identity) => {
    const f = fixture();
    writeLeadRoster(f.home, lead);
    const result = f.run(['capacity', '--clear', 'claude'], identity);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('claude: limit errors seen before');
    expect(
      Object.keys(JSON.parse(readFileSync(cleared(f.home), 'utf8'))),
    ).toEqual(['claude']);
  });

  test('rejects an account the factory does not know, writing nothing', () => {
    const f = fixture();
    const result = f.run(['capacity', '--clear', 'claud']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('not an account: claud');
    expect(existsSync(cleared(f.home))).toBe(false);
  });
});

describe("the lead checks on the standalone runtime's sessions (issue 311)", () => {
  const lead = 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2';
  const refusal = 'Use the owner shell or current lead session';
  const forkRefusal =
    'crewmill fork-link: only the lead or the owner links a fork';
  // A fork-link from the lead or the owner passes the lead check and stops at
  // the next one, which reads nothing from GitHub.
  const forkPassed = 'crewmill fork-link: forks land only in';
  const callers = {
    'a standalone lead': {
      CREWMILL_SESSION_ID: lead,
      FACTORY_AGENT_ROLE: 'lead',
    },
    'a Paseo lead': { PASEO_AGENT_ID: lead, FACTORY_AGENT_ROLE: 'lead' },
    'the owner shell': {},
  };
  const refused = {
    'a standalone session with no role': {
      CREWMILL_SESSION_ID: 'a9311f5f-example',
    },
    "a standalone session with no role and the lead's ID": {
      CREWMILL_SESSION_ID: lead,
    },
    'a standalone builder': {
      CREWMILL_SESSION_ID: 'a9311f5f-example',
      FACTORY_AGENT_ROLE: 'builder-c',
    },
    'an unrostered standalone lead': {
      CREWMILL_SESSION_ID: 'a9311f5f-example',
      FACTORY_AGENT_ROLE: 'lead',
    },
    'a Paseo session with no role': { PASEO_AGENT_ID: 'a9311f5f-example' },
    'a Paseo builder': {
      PASEO_AGENT_ID: lead,
      FACTORY_AGENT_ROLE: 'builder-c',
    },
  };

  test.each(Object.entries(callers))(
    '%s passes config apply, capacity --clear and fork-link',
    (_who, identity) => {
      const f = fixture();
      writeLeadRoster(f.home, lead);
      const applied = f.apply({ startsPerTick: 2 }, identity);
      expect(applied.status, applied.stdout + applied.stderr).toBe(0);
      const audit = JSON.parse(readFileSync(f.log, 'utf8'));
      expect(audit.fields.operator).toEqual(
        'PASEO_AGENT_ID' in identity || 'CREWMILL_SESSION_ID' in identity
          ? 'lead:' + lead
          : expect.stringMatching(/^shell:/),
      );
      const cleared = f.run(['capacity', '--clear', 'claude'], identity);
      expect(cleared.status, cleared.stdout + cleared.stderr).toBe(0);
      const linked = f.run(['fork-link', 'other/repo#80', '12'], identity);
      expect(linked.stderr).toContain(forkPassed);
      expect(linked.status).toBe(1);
    },
  );

  test.each(Object.entries(refused))(
    '%s is refused by config apply, capacity --clear and fork-link',
    (_who, identity) => {
      const f = fixture();
      writeLeadRoster(f.home, lead);
      const applied = f.apply({ startsPerTick: 2 }, identity);
      expect(applied.status).toBe(2);
      expect(applied.stdout).toContain(refusal);
      expect(existsSync(f.log)).toBe(false);
      const cleared = f.run(['capacity', '--clear', 'claude'], identity);
      expect(cleared.status).toBe(1);
      expect(cleared.stderr).toContain(refusal);
      expect(existsSync(join(f.home, 'capacity-cleared.json'))).toBe(false);
      const linked = f.run(['fork-link', 'other/repo#80', '12'], identity);
      expect(linked.status).toBe(2);
      expect(linked.stderr.trim()).toBe(forkRefusal);
    },
  );
});

test('the current lead can apply routing settings and see their defaults and audit', () => {
  const f = fixture();
  const lead = 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2';
  writeLeadRoster(f.home, lead);
  const identity = { PASEO_AGENT_ID: lead, FACTORY_AGENT_ROLE: 'lead' };
  const before = JSON.parse(f.run(['config', 'show']).stdout);
  expect(before.routingPolicy).toMatchObject({
    builderRanking: 'projected',
    builderFallbackOrder: [],
    targetPct: 90,
    secondSessionMarginPct: 10,
    preferred: ['claude', 'antigravity-claude'],
    bandPct: 10,
    dwellMinutes: 60,
    boostHours: 48,
    reserved: { 'antigravity-gemini': ['reviewer', 'security'] },
  });
  const policy = {
    ...customRoutingPolicy,
    builderRanking: 'weeklyRemaining',
    builderFallbackOrder: ['antigravity', 'codex'],
  };
  const applied = f.apply({ routingPolicy: policy }, identity);
  expect(applied.status, applied.stdout + applied.stderr).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).routingPolicy).toEqual(
    policy,
  );
  const audit = JSON.parse(readFileSync(f.log, 'utf8'));
  expect(audit.fields).toMatchObject({
    operator: 'lead:' + lead,
    old: { routingPolicy: before.routingPolicy },
    new: { routingPolicy: policy },
    changed: ['routingPolicy'],
  });
});

test('capacity routes builders on the default preferred account before a routing override', () => {
  const f = fixture();
  writePreferredUsage(f.home);
  const first = f.run(['capacity']);
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain('backend-a would start on claude/');
});

test('capacity follows routing settings applied by the current lead', () => {
  const f = fixture();
  const lead = 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2';
  writeLeadRoster(f.home, lead);
  writePreferredUsage(f.home);
  const applied = f.apply(
    { routingPolicy: customRoutingPolicy },
    { PASEO_AGENT_ID: lead, FACTORY_AGENT_ROLE: 'lead' },
  );
  expect(applied.status, applied.stdout + applied.stderr).toBe(0);
  const capacity = f.run(['capacity']);
  expect(capacity.status, capacity.stderr).toBe(0);
  expect(capacity.stdout).toContain('backend-a would start on codex/');
  expect(capacity.stdout).toContain('reserved for reviewer, security');
});

test('routing policy patches retain fields from earlier applications', () => {
  const f = fixture();
  expect(f.apply({ routingPolicy: { targetPct: 80, bandPct: 5 } }).status).toBe(
    0,
  );
  expect(f.apply({ routingPolicy: { boostHours: 0 } }).status).toBe(0);
  expect(
    JSON.parse(f.run(['config', 'show']).stdout).routingPolicy,
  ).toMatchObject({
    targetPct: 80,
    bandPct: 5,
    boostHours: 0,
  });
});

test('resetting routingPolicy to null restores project defaults', () => {
  const f = fixture();
  writeOperations(f.home, {
    routingPolicy: { targetPct: 80, bandPct: 5, boostHours: 0 },
  });
  expect(f.apply({ routingPolicy: null }).status).toBe(0);
  expect(
    JSON.parse(f.run(['config', 'show']).stdout).routingPolicy,
  ).toMatchObject({
    targetPct: 90,
    bandPct: 10,
    boostHours: 48,
  });
});

test('a missing Paseo home withholds capacity and keeps the rest of status readable', () => {
  const t = fixture();
  const env = { PASEO_HOME: join(t.home, 'absent') };
  const status = t.run(['status'], env);
  expect(status.status, status.stderr).toBe(0);
  expect(status.stdout).toContain(
    'Capacity unavailable: Cannot read Paseo session store',
  );
  expect(status.stdout).not.toContain('would start on');
  const capacity = t.run(['capacity'], env);
  expect(capacity.status).not.toBe(0);
  expect(capacity.stderr).toContain('Paseo session store');
});

test('config show and capacity report the default project weekly target', () => {
  const f = fixture();
  const initial = JSON.parse(f.run(['config', 'show']).stdout);
  expect(initial.routingPolicy.targetPct).toBe(90);
  expect(initial.routingTarget).toEqual({
    targetPct: 90,
    source: 'project.usage.weeklyPct',
  });

  writeMidWeekUsage(f.home);
  // 47% at mid-week projects 94% + 1% start cost = 95%: starts over target at default 90%.
  const beforeCapacity = f.run(['capacity']).stdout;
  expect(beforeCapacity).toContain('backend-a would start on claude/');
  expect(beforeCapacity).toContain(
    'claude projects 95% at reset (over target)',
  );
  expect(beforeCapacity).toContain(
    'every account with room projects over target',
  );
});

test('raising routingPolicy.targetPct updates routingTarget source and clears over-target capacity warnings', () => {
  const f = fixture();
  writeMidWeekUsage(f.home);
  expect(
    f.apply({
      routingPolicy: {
        targetPct: 100,
        secondSessionMarginPct: 0,
        reserved: { codex: ['lead'] },
      },
    }).status,
  ).toBe(0);
  const raised = JSON.parse(f.run(['config', 'show']).stdout);
  expect(raised.routingPolicy).toMatchObject({
    targetPct: 100,
    secondSessionMarginPct: 0,
    reserved: { codex: ['lead'] },
  });
  expect(raised.routingTarget).toEqual({
    targetPct: 100,
    source: 'operating.routingPolicy.targetPct',
  });
  const raisedCapacity = f.run(['capacity']).stdout;
  expect(raisedCapacity).toContain('backend-a would start on claude/');
  expect(raisedCapacity).not.toContain(
    'claude projects 95% at reset (over target)',
  );
});

test('single-field routingPolicy resets restore defaults while keeping other overrides', () => {
  const f = fixture();
  writeOperations(f.home, {
    routingPolicy: {
      targetPct: 100,
      secondSessionMarginPct: 0,
      reserved: { codex: ['lead'] },
    },
  });
  expect(f.apply({ routingPolicy: { targetPct: 75 } }).status).toBe(0);
  expect(
    f.apply({
      routingPolicy: { targetPct: null, secondSessionMarginPct: null },
    }).status,
  ).toBe(0);
  const reset = JSON.parse(f.run(['config', 'show']).stdout);
  expect(reset.routingPolicy).toMatchObject({
    targetPct: 90,
    secondSessionMarginPct: 10,
    reserved: { codex: ['lead'] },
  });
  expect(reset.routingTarget).toEqual({
    targetPct: 90,
    source: 'project.usage.weeklyPct',
  });
});

test('capacity resumes over-target warnings after resetting routingPolicy.targetPct to null', () => {
  const f = fixture();
  writeMidWeekUsage(f.home);
  writeOperations(f.home, {
    routingPolicy: {
      targetPct: 100,
      secondSessionMarginPct: 0,
      reserved: { codex: ['lead'] },
    },
  });
  expect(
    f.apply({
      routingPolicy: { targetPct: null, secondSessionMarginPct: null },
    }).status,
  ).toBe(0);
  expect(f.run(['capacity']).stdout).toContain(
    'every account with room projects over target',
  );
});

test('config show distinguishes project defaults from operating overrides for targetPct, reserved, and secondSessionMarginPct', () => {
  const f = fixture(process.env, customRoutingPolicyYaml());
  const before = JSON.parse(f.run(['config', 'show']).stdout);
  expect(before.routingPolicy).toMatchObject({
    targetPct: 85,
    secondSessionMarginPct: 5,
    reserved: { 'antigravity-gemini': ['reviewer', 'security'] },
  });
  expect(before.routingTarget).toEqual({
    targetPct: 85,
    source: 'project.usage.routingPolicy.targetPct',
  });
  expect(
    f.apply({
      routingPolicy: {
        targetPct: 100,
        secondSessionMarginPct: 0,
        reserved: {},
      },
    }).status,
  ).toBe(0);
  const after = JSON.parse(f.run(['config', 'show']).stdout);
  expect(after.routingPolicy).toMatchObject({
    targetPct: 100,
    secondSessionMarginPct: 0,
    reserved: {},
  });
  expect(after.routingTarget).toEqual({
    targetPct: 100,
    source: 'operating.routingPolicy.targetPct',
  });
});

test('resetting routingPolicy fields to null restores project.yml routingPolicy defaults', () => {
  const f = fixture(process.env, customRoutingPolicyYaml());
  writeOperations(f.home, {
    routingPolicy: {
      targetPct: 100,
      secondSessionMarginPct: 0,
      reserved: {},
    },
  });
  expect(
    f.apply({
      routingPolicy: {
        targetPct: null,
        secondSessionMarginPct: null,
        reserved: null,
      },
    }).status,
  ).toBe(0);
  const restored = JSON.parse(f.run(['config', 'show']).stdout);
  expect(restored.routingPolicy).toMatchObject({
    targetPct: 85,
    secondSessionMarginPct: 5,
    reserved: { 'antigravity-gemini': ['reviewer', 'security'] },
  });
  expect(restored.routingTarget).toEqual({
    targetPct: 85,
    source: 'project.usage.routingPolicy.targetPct',
  });
});

test('promotion retains file and operating bounds, with individual resets', () => {
  const yaml = customRoutingPolicyYaml().replace(
    '  routingPolicy:\n',
    '  routingPolicy:\n    outcomes:\n      mode: dry\n      explorationPct: 12\n      providers:\n        claude:\n          floorPct: 15\n',
  );
  const f = fixture(process.env, yaml);
  const apply = (outcomes: Record<string, unknown>) => {
    const result = f.apply({ routingPolicy: { outcomes } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(f.run(['config', 'show']).stdout).routingPolicy.outcomes;
  };
  apply({ explorationPct: 20 });
  expect(apply({ mode: 'on' })).toEqual({
    mode: 'on',
    explorationPct: 20,
    providers: { claude: { floorPct: 15 } },
  });
  expect(apply({ explorationPct: null })).toEqual({
    mode: 'on',
    explorationPct: 12,
    providers: { claude: { floorPct: 15 } },
  });
});

test.each([
  [{ outcomes: { providers: { typo: {} } } }, 'unknown provider'],
  [
    { outcomes: { providers: { 'antigravity-claude': {} } } },
    'unknown provider',
  ],
  [
    { outcomes: { providers: { codex: { floorPct: 60, ceilingPct: 40 } } } },
    'floorPct exceeds ceilingPct',
  ],
  [
    {
      outcomes: {
        providers: { claude: { floorPct: 60 }, codex: { floorPct: 50 } },
      },
    },
    'floors exceed 100',
  ],
  [{ preferred: ['unknown-account'] }, 'unknown account'],
  [{ reserved: { 'unknown-account': ['reviewer'] } }, 'unknown account'],
  [{ builderLastResort: ['unknown-account'] }, 'unknown account'],
  [{ builderLastResort: 'claude' }, 'routingPolicy.builderLastResort'],
  [{ targetPct: 101 }, 'routingPolicy.targetPct'],
  [{ targetPct: 0 }, 'routingPolicy.targetPct'],
  [{ secondSessionMarginPct: -1 }, 'routingPolicy.secondSessionMarginPct'],
  [{ secondSessionMarginPct: 101 }, 'routingPolicy.secondSessionMarginPct'],
  [{ builderRanking: 'bad' }, 'routingPolicy.builderRanking'],
  [{ builderFallbackOrder: ['bad'] }, 'unknown account or provider'],
  [{ bandPct: -1 }, 'routingPolicy.bandPct'],
  [{ dwellMinutes: -1 }, 'routingPolicy.dwellMinutes'],
  [{ boostHours: -1 }, 'routingPolicy.boostHours'],
  [{ reserved: { claude: ['unknown-role'] } }, 'unknown routing role'],
  [{ reserved: { codex: ['security'] } }, 'cannot assign G6 to Codex'],
])(
  'rejects invalid routing policy %j without writing an audit event',
  (routingPolicy, message) => {
    const f = fixture();
    const result = f.apply({ routingPolicy });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain(message);
    expect(existsSync(f.log)).toBe(false);
  },
);

test('a builder cannot apply routing settings', () => {
  const f = fixture();
  const result = f.apply(
    { routingPolicy: { targetPct: 100 } },
    {
      PASEO_AGENT_ID: 'c94c1fdd-aa71-4ee9-8287-28db14fcf2a2',
      FACTORY_AGENT_ROLE: 'builder-a',
    },
  );
  expect(result.status).toBe(2);
  expect(result.stdout).toContain(
    'Use the owner shell or current lead session',
  );
  expect(existsSync(f.log)).toBe(false);
});

test('old persisted account caps show a deprecation warning and cannot be reapplied', () => {
  const f = fixture();
  const legacy = { account: 'codex', limit: 1 };
  writeOperations(f.home, { maxBuilderSessionsWithoutAccount: legacy });
  const before = JSON.parse(f.run(['config', 'show']).stdout);
  expect(before.warnings).toEqual([
    expect.stringContaining(
      'maxBuilderSessionsWithoutAccount is deprecated and ignored',
    ),
  ]);
  expect(before.maxBuilderSessions).toBeGreaterThan(legacy.limit);
  expect(
    f.apply({ maxBuilderSessionsWithoutAccount: legacy }).stdout,
  ).toContain('deprecated');
});

test('old persisted account caps can be cleared with null', () => {
  const f = fixture();
  writeOperations(f.home, {
    maxBuilderSessionsWithoutAccount: { account: 'codex', limit: 1 },
  });
  expect(f.apply({ maxBuilderSessionsWithoutAccount: null }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout)).not.toHaveProperty(
    'warnings',
  );
});

test('only an entire matching audit record activates the pending settings', () => {
  const home = testTempDir('factory-config-');
  const log = join(home, 'events.jsonl');
  const file = operationsPath(home, 'acme/shop');
  const id = '83548bf8-3e6e-40aa-888e-2f3035bbd716';
  const event = JSON.stringify({
    subject: 'ref:operating-settings',
    by: 'collector:config',
    fields: { operationId: id },
  });
  stageOperations(
    file,
    { maxBuilderSessions: 2 },
    {
      id,
      offset: 5,
      bytes: 300,
      next: { maxBuilderSessions: 4 },
    },
  );
  expect(readOperations(file, log)).toEqual({ maxBuilderSessions: 2 });
  writeFileSync(log, 'old\n\n' + event);
  expect(readOperations(file, log)).toEqual({ maxBuilderSessions: 2 });
  writeFileSync(log, 'old\n\n' + event + '\n');
  expect(readOperations(file, log)).toEqual({ maxBuilderSessions: 4 });
  expect(readOperations(operationsPath(home, 'other/shop'), log)).toEqual({});
});

test('shows the default queue gate limits', () => {
  const f = fixture();
  expect(JSON.parse(f.run(['config', 'show']).stdout).queueGate).toEqual({
    waitLimitMinutes: 15,
    maxCapacityWaitMinutes: 120,
  });
});

test('merges queue gate waitLimitMinutes and maxCapacityWaitMinutes overrides independently', () => {
  const f = fixture();
  expect(f.apply({ queueGate: { waitLimitMinutes: 60 } }).status).toBe(0);
  expect(f.apply({ queueGate: { maxCapacityWaitMinutes: 90 } }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).queueGate).toEqual({
    waitLimitMinutes: 60,
    maxCapacityWaitMinutes: 90,
  });
});

test('resetting queueGate.waitLimitMinutes to null preserves maxCapacityWaitMinutes', () => {
  const f = fixture();
  writeOperations(f.home, {
    queueGate: { waitLimitMinutes: 60, maxCapacityWaitMinutes: 90 },
  });
  expect(f.apply({ queueGate: { waitLimitMinutes: null } }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).queueGate).toEqual({
    waitLimitMinutes: 15,
    maxCapacityWaitMinutes: 90,
  });
});

test('allows queueGate.maxCapacityWaitMinutes of 0', () => {
  const f = fixture();
  expect(
    f.apply({
      queueGate: { waitLimitMinutes: 60, maxCapacityWaitMinutes: 0 },
    }).status,
  ).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).queueGate).toEqual({
    waitLimitMinutes: 60,
    maxCapacityWaitMinutes: 0,
  });
});

test('resets all queue gate defaults on null', () => {
  const f = fixture();
  writeOperations(f.home, {
    queueGate: { waitLimitMinutes: 60, maxCapacityWaitMinutes: 0 },
  });
  expect(f.apply({ queueGate: null }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).queueGate).toEqual({
    waitLimitMinutes: 15,
    maxCapacityWaitMinutes: 120,
  });
});

test.each([
  { waitLimitMinutes: 0 },
  { waitLimitMinutes: 2.5 },
  { maxCapacityWaitMinutes: -1 },
  { maxCapacityWaitMinutes: 2.5 },
  { maxCapacityWaitMinutes: 10081 },
  { waitLimitMinutes: 30, extra: true },
  { extra: null },
])(
  'rejects invalid queueGate patch %j without writing an audit event',
  (queueGate) => {
    const f = fixture();
    expect(f.apply({ queueGate }).status).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  },
);

test('queue gate process uses the default 120 min capacity wait bound', () => {
  const f = fixture();
  const off = seedQueueGateWait(f.home);
  // Default 120 min bound excuses 100 min capacity wait and keeps #42 (81 min) within bound.
  expect(judgeAndStatus(f)).toBe(
    'Queue gate: 1 waiting on capacity (#42 81 min)',
  );
  expect(existsSync(off)).toBe(false);
});

test('the next queue gate process uses the applied wait limit and capacity wait bound', () => {
  const f = fixture();
  const off = seedQueueGateWait(f.home);
  // Lowering maxCapacityWaitMinutes to 60 leaves 40 min counted (<= 60 min limit) and flags #42.
  expect(
    f.apply({
      queueGate: { maxCapacityWaitMinutes: 60, waitLimitMinutes: 60 },
    }).status,
  ).toBe(0);
  expect(judgeAndStatus(f)).toBe(
    'Queue gate: 1 waiting on capacity (#42 81 min past 60 min bound)',
  );
  expect(existsSync(off)).toBe(false);
});

test('the next queue gate process trips when waitLimitMinutes resets to default while maxCapacityWaitMinutes stays lowered', () => {
  const f = fixture();
  const off = seedQueueGateWait(f.home);
  writeOperations(f.home, {
    queueGate: { maxCapacityWaitMinutes: 60, waitLimitMinutes: 60 },
  });
  // Restoring waitLimitMinutes to default 15 while keeping maxCapacityWaitMinutes at 60 trips on 40 min.
  expect(f.apply({ queueGate: { waitLimitMinutes: null } }).status).toBe(0);
  expect(judgeAndStatus(f)).toBe(
    'Queue gate: 1 waiting on capacity (#42 81 min past 60 min bound)',
  );
  expect(readFileSync(off, 'utf8')).toContain(
    '40 min over the last day (10 heads, limit 15)',
  );
});

test('shows the default review session limits and applies a shared maxPerRole override', () => {
  const f = fixture();
  const show = () =>
    JSON.parse(f.run(['config', 'show']).stdout).reviewSessions;
  expect(show()).toEqual({ maxPerRole: 6, g5: 6, g6: 6 });

  expect(f.apply({ reviewSessions: { maxPerRole: 8 } }).status).toBe(0);
  expect(show()).toEqual({ maxPerRole: 8, g5: 8, g6: 8 });
});

test('applies per-role review session overrides over a shared maxPerRole override', () => {
  const f = fixture();
  writeOperations(f.home, { reviewSessions: { maxPerRole: 8 } });
  expect(f.apply({ reviewSessions: { g5: 10, g6: 8 } }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).reviewSessions).toEqual({
    maxPerRole: 8,
    g5: 10,
    g6: 8,
  });
});

test('resetting a single review session role falls back to the shared maxPerRole override', () => {
  const f = fixture();
  writeOperations(f.home, {
    reviewSessions: { maxPerRole: 8, g5: 10, g6: 8 },
  });
  expect(f.apply({ reviewSessions: { g5: null } }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).reviewSessions).toEqual({
    maxPerRole: 8,
    g5: 8,
    g6: 8,
  });
});

test('resetting reviewSessions to null restores default limits', () => {
  const f = fixture();
  writeOperations(f.home, { reviewSessions: { maxPerRole: 8, g6: 8 } });
  expect(f.apply({ reviewSessions: null }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).reviewSessions).toEqual({
    maxPerRole: 6,
    g5: 6,
    g6: 6,
  });
});

test('status reports per-role review session limits and the installation cap', () => {
  const f = fixture();
  expect(f.apply({ reviewSessions: { g5: 10, g6: 8 } }).status).toBe(0);
  writeFileSync(join(f.home, 'review-sessions.on'), '');

  const status = f.run(['status']);
  expect(status.status, status.stderr).toBe(0);
  expect(status.stdout).toContain(
    'Review sessions: G5 0/10 active, 0 queued; G6 0/8 active, 0 queued',
  );
  const cappedStatus = f.run(['status'], {
    FACTORY_INSTALLATION_MAX_SESSIONS: '16',
  });
  expect(cappedStatus.status, cappedStatus.stderr).toBe(0);
  expect(cappedStatus.stdout).toContain(
    'Review sessions: G5 0/10 active, 0 queued; G6 0/8 active, 0 queued (installation cap 16)',
  );
});

test.each([
  [10],
  [[]],
  [{ maxPerRole: 0 }],
  [{ g5: 100 }],
  [{ g6: 2.5 }],
  [{ g7: 8 }],
  [{ g7: null }],
])(
  'rejects invalid reviewSessions patch %j without writing an audit event',
  (bad) => {
    const f = fixture();
    expect(f.apply({ reviewSessions: bad }).status).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  },
);

test('config show reads project.yml review.sessions defaults and preserves per-role precedence over shared maxPerRole', () => {
  const f = fixture(process.env, customReviewSessionsYaml());
  const show = () =>
    JSON.parse(f.run(['config', 'show']).stdout).reviewSessions;
  expect(show()).toEqual({ maxPerRole: 7, g5: 9, g6: 7 });

  // Per-role limits from project.yml keep precedence over a later shared maxPerRole override.
  expect(f.apply({ reviewSessions: { maxPerRole: 12 } }).status).toBe(0);
  expect(show()).toEqual({ maxPerRole: 12, g5: 9, g6: 12 });
});

test('config apply overrides project.yml review.sessions defaults and next process reads them', () => {
  const f = fixture(process.env, customReviewSessionsYaml());
  writeOperations(f.home, { reviewSessions: { maxPerRole: 12 } });
  expect(f.apply({ reviewSessions: { g5: 10, g6: 8 } }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).reviewSessions).toEqual({
    maxPerRole: 12,
    g5: 10,
    g6: 8,
  });

  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const child = f.runNode([
    '--input-type=module',
    '--eval',
    `import { REVIEW_SESSION_LIMITS } from ${JSON.stringify(projectUrl.href)};
console.log(JSON.stringify(REVIEW_SESSION_LIMITS));`,
  ]);
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({ maxPerRole: 12, g5: 10, g6: 8 });
});

test('resetting reviewSessions to null restores project.yml review.sessions defaults', () => {
  const f = fixture(process.env, customReviewSessionsYaml());
  writeOperations(f.home, {
    reviewSessions: { maxPerRole: 12, g5: 10, g6: 8 },
  });
  expect(f.apply({ reviewSessions: null }).status).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).reviewSessions).toEqual({
    maxPerRole: 7,
    g5: 9,
    g6: 7,
  });
});

test('shows the default mainSafety settings, merges overrides independently, and resets them', () => {
  const f = fixture();
  const show = () => JSON.parse(f.run(['config', 'show']).stdout).mainSafety;
  expect(show()).toEqual({ dueMinutes: 30, dueLandings: 5, revert: true });

  expect(f.apply({ mainSafety: { dueMinutes: 45 } }).status).toBe(0);
  expect(
    f.apply({ mainSafety: { dueLandings: 8, revert: false } }).status,
  ).toBe(0);
  expect(show()).toEqual({ dueMinutes: 45, dueLandings: 8, revert: false });

  expect(f.apply({ mainSafety: { dueMinutes: null } }).status).toBe(0);
  expect(show()).toEqual({ dueMinutes: 30, dueLandings: 8, revert: false });

  expect(f.apply({ mainSafety: null }).status).toBe(0);
  expect(show()).toEqual({ dueMinutes: 30, dueLandings: 5, revert: true });
});

test.each([
  [10],
  [[]],
  [{ dueMinutes: 0 }],
  [{ dueMinutes: 10081 }],
  [{ dueMinutes: 2.5 }],
  [{ dueLandings: 0 }],
  [{ dueLandings: 1.5 }],
  [{ revert: 'off' }],
  [{ extra: true }],
  [{ extra: null }],
])(
  'rejects invalid mainSafety patch %j without writing an audit event',
  (bad) => {
    const f = fixture();
    expect(f.apply({ mainSafety: bad }).status).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  },
);

test('shows the default session retention, applies a retentionDays override and resets it', () => {
  const f = fixture();
  const show = () => JSON.parse(f.run(['config', 'show']).stdout).sessions;
  expect(show()).toEqual({ retentionDays: 30 });
  expect(f.apply({ sessions: { retentionDays: 90 } }).status).toBe(0);
  expect(show()).toEqual({ retentionDays: 90 });
  expect(f.apply({ sessions: null }).status).toBe(0);
  expect(show()).toEqual({ retentionDays: 30 });
});

test.each([
  [30],
  [{ retentionDays: 13 }],
  [{ retentionDays: 3651 }],
  [{ retentionDays: 20.5 }],
  [{ extra: true }],
])(
  'rejects invalid sessions patch %j without writing an audit event',
  (bad) => {
    const f = fixture();
    expect(f.apply({ sessions: bad }).status).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  },
);

test('config apply overrides project.yml mainSafety defaults and next process reads them', () => {
  // The example's own mainSafety block is kept, with these defaults added.
  const project = parse(defaultProjectYaml()) as {
    mainSafety?: Record<string, unknown>;
  };
  project.mainSafety = {
    ...project.mainSafety,
    dueMinutes: 20,
    dueLandings: 4,
    revert: false,
  };
  const yaml = stringify(project);
  const f = fixture(process.env, yaml);
  const show = () => JSON.parse(f.run(['config', 'show']).stdout).mainSafety;
  expect(show()).toEqual({ dueMinutes: 20, dueLandings: 4, revert: false });

  expect(f.apply({ mainSafety: { dueMinutes: 60, revert: true } }).status).toBe(
    0,
  );
  expect(show()).toEqual({ dueMinutes: 60, dueLandings: 4, revert: true });

  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const child = f.runNode([
    '--input-type=module',
    '--eval',
    `import { MAIN_SAFETY } from ${JSON.stringify(projectUrl.href)};
console.log(JSON.stringify(MAIN_SAFETY));`,
  ]);
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({
    dueMinutes: 60,
    dueLandings: 4,
    revert: true,
  });

  expect(f.apply({ mainSafety: null }).status).toBe(0);
  expect(show()).toEqual({ dueMinutes: 20, dueLandings: 4, revert: false });
});

test('two config apply calls before a tick both hold, while an aborted uncommitted pending stage is discarded', () => {
  const f = fixture();
  expect(f.apply({ reviewSessions: { g5: 10, g6: 8 } }).status).toBe(0);
  expect(f.apply({ waveOrder: ['maintenance', 'launch'] }).status).toBe(0);
  const shown = JSON.parse(f.run(['config', 'show']).stdout);
  expect(shown.reviewSessions).toEqual({ maxPerRole: 6, g5: 10, g6: 8 });
  expect(shown.waveOrder).toEqual(['maintenance', 'launch']);
  // After a successful apply, current is immediately promoted so operations-*.json
  // holds no dangling pending receipt.
  const persisted = JSON.parse(
    readFileSync(operationsPath(f.home, 'acme/shop'), 'utf8'),
  ) as { current: Record<string, unknown>; pending?: unknown };
  expect(persisted.pending).toBeUndefined();
  expect(persisted.current).toEqual({
    reviewSessions: { g5: 10, g6: 8 },
    waveOrder: ['maintenance', 'launch'],
  });

  // If a prior apply crashed AFTER writing its audit line (before commitOperations),
  // readOperations activates pending.next via hasAudit and the next apply stacks on it.
  const fAudited = fixture();
  const auditedFile = operationsPath(fAudited.home, 'acme/shop');
  const auditedId = '22222222-2222-4222-8222-222222222222';
  const auditLine =
    JSON.stringify({
      v: 1,
      ts: '2026-12-19T06:00:00Z',
      by: 'collector:config',
      op: 'set',
      subject: 'ref:operating-settings',
      title: 'Factory operating settings changed',
      note: 'Prior audited apply',
      fields: { operationId: auditedId },
    }) + '\n';
  writeFileSync(fAudited.log, auditLine);
  stageOperations(
    auditedFile,
    { maxBuilderSessions: 2 },
    {
      id: auditedId,
      offset: 0,
      bytes: Buffer.byteLength(auditLine) + 64,
      next: {
        maxBuilderSessions: 2,
        reviewSessions: { g5: 10, g6: 8 },
      },
    },
  );
  expect(fAudited.apply({ waveOrder: ['maintenance', 'launch'] }).status).toBe(
    0,
  );
  const stacked = JSON.parse(fAudited.run(['config', 'show']).stdout);
  expect(stacked.maxBuilderSessions).toBe(2);
  expect(stacked.reviewSessions).toEqual({ maxPerRole: 6, g5: 10, g6: 8 });
  expect(stacked.waveOrder).toEqual(['maintenance', 'launch']);

  // An aborted pending stage whose audit was never written to events.jsonl must
  // NEVER be resurrected by a subsequent config apply (write-ahead audit invariant).
  const fAborted = fixture();
  const abortedFile = operationsPath(fAborted.home, 'acme/shop');
  stageOperations(
    abortedFile,
    { maxBuilderSessions: 2 },
    {
      id: '11111111-1111-4111-8111-111111111111',
      offset: 0,
      bytes: 512,
      next: {
        maxBuilderSessions: 2,
        reviewSessions: { g5: 10, g6: 8 },
      },
    },
  );
  expect(readOperations(abortedFile, fAborted.log)).toEqual({
    maxBuilderSessions: 2,
  });
  expect(fAborted.apply({ waveOrder: ['maintenance', 'launch'] }).status).toBe(
    0,
  );
  const afterAborted = JSON.parse(fAborted.run(['config', 'show']).stdout);
  expect(afterAborted.maxBuilderSessions).toBe(2);
  expect(afterAborted.reviewSessions).toEqual({ maxPerRole: 6, g5: 6, g6: 6 });
  expect(afterAborted.waveOrder).toEqual(['maintenance', 'launch']);
});

test('urgentFastStart, watchRoutes and reviewPolicy apply, persist to next processes, and reject invalid patches', () => {
  const f = fixture();
  const initial = JSON.parse(f.run(['config', 'show']).stdout);
  expect(initial.urgentFastStart).toBe(true);
  expect(initial.watchRoutes['hw-cpu-pressure']).toEqual({
    to: 'lead',
    everyMin: 60,
  });
  expect(initial.watchRoutes['smoke-red']).toEqual({
    to: 'lead',
    everyMin: null,
  });
  expect(initial.reviewPolicy).toEqual({
    maxRounds: null,
    default: ['g5', 'g6'],
    classes: [
      {
        name: 'exempt',
        paths: expect.any(Array),
        gates: ['g5'],
      },
    ],
  });

  // Delta reviews: off for G5. Unproven settings require a full G6 review.
  const crewmillPolicy = {
    needsG6Delta: true,
    maxRounds: 2,
    default: ['g6'],
    delta: { g5: false },
    defaultRisk: ['g6'],
    declarationPaths: ['budgets/changes/*.json'],
    classes: [
      {
        name: 'review-controls',
        paths: [{ source: '^\\.factory/project\\.yml$', flags: '' }],
        gates: ['g6'],
        risk: ['g6'],
      },
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/', flags: '' }],
        gates: [],
      },
      {
        name: 'docs',
        paths: [
          { source: '^docs/', flags: '' },
          { source: '\\.md$', flags: '' },
        ],
        gates: [],
      },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  };

  expect(
    f.apply({
      urgentFastStart: false,
      watchRoutes: {
        'hw-cpu-pressure': { to: 'platform', everyMin: 120 },
        'main-push-red': { everyMin: null, once: true },
      },
      reviewPolicy: crewmillPolicy,
    }).status,
  ).toBe(0);

  // Subsequent watchRoutes patch merges per-kind; reviewPolicy replaces whole.
  expect(
    f.apply({
      watchRoutes: { 'hw-cpu-pressure': { everyMin: 30 } },
    }).status,
  ).toBe(0);

  const after = JSON.parse(f.run(['config', 'show']).stdout);
  expect(after.urgentFastStart).toBe(false);
  expect(after.watchRoutes['hw-cpu-pressure']).toEqual({
    to: 'platform',
    everyMin: 30,
  });
  expect(after.watchRoutes['main-push-red']).toEqual({
    to: 'lead',
    everyMin: null,
    once: true,
  });
  expect(after.reviewPolicy).toEqual(crewmillPolicy);

  // Verify the next process loads all three overrides into runtime modules.
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const watchUrl = pathToFileURL(
    resolve(import.meta.dirname, '../watch-notify.ts'),
  );
  const child = f.runNode([
    '--input-type=module',
    '--eval',
    `
      import { FACTORY, REVIEW_POLICY, TASK_PROJECT } from ${JSON.stringify(projectUrl.href)};
      import { ROUTES } from ${JSON.stringify(watchUrl.href)};
      console.log(JSON.stringify({
        urgentFastStart: TASK_PROJECT.urgentFastStart,
        hwCpu: { to: ROUTES['hw-cpu-pressure'].to, everyMin: ROUTES['hw-cpu-pressure'].everyMin },
        mainPush: { to: ROUTES['main-push-red'].to, infinite: ROUTES['main-push-red'].everyMin === Infinity, once: ROUTES['main-push-red'].once },
        docsGates: REVIEW_POLICY.gatesForPaths(['docs/a.md', 'README.md']),
        ordinaryGates: REVIEW_POLICY.gatesForPaths(['.factory/routes.yml']),
        settingsGates: REVIEW_POLICY.gatesForPaths(['.factory/project.yml']),
        codeGates: REVIEW_POLICY.gatesForPaths(['scripts/factory/a.ts']),
        floorGates: REVIEW_POLICY.gatesForPaths(['docs/program/team.md']),
        g5Max: REVIEW_POLICY.maxRoundsFor('g5'),
        g6Max: REVIEW_POLICY.maxRoundsFor('g6'),
        g5InDefault: FACTORY.reviewers[0].inDefault,
        g6InDefault: FACTORY.reviewers[1].inDefault,
        g5Delta: REVIEW_POLICY.deltaReviews('g5'),
        g6Delta: REVIEW_POLICY.deltaReviews('g6'),
        settingsRisk: REVIEW_POLICY.riskFor('g6', '.factory/project.yml') !== undefined,
        codeRisk: REVIEW_POLICY.riskFor('g6', 'scripts/factory/a.ts') !== undefined,
        unmatchedRisk: REVIEW_POLICY.riskFor('g6', 'package.json') !== undefined,
        declaration: REVIEW_POLICY.isDeclarationPath('budgets/changes/pr-7.json'),
        undeclared: REVIEW_POLICY.isDeclarationPath('budgets/bundle.json'),
      }));
    `,
  ]);
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({
    urgentFastStart: false,
    hwCpu: { to: 'platform', everyMin: 30 },
    mainPush: { to: 'lead', infinite: true, once: true },
    docsGates: [],
    ordinaryGates: [],
    settingsGates: ['g6'],
    codeGates: ['g6'],
    floorGates: ['g6'],
    g5Max: 2,
    g6Max: 2,
    g5InDefault: false,
    g6InDefault: true,
    g5Delta: false,
    g6Delta: true,
    settingsRisk: true,
    codeRisk: false,
    unmatchedRisk: true,
    declaration: true,
    undeclared: false,
  });

  // Reset single watch route kind, then reset all three overrides via null.
  expect(f.apply({ watchRoutes: { 'hw-cpu-pressure': null } }).status).toBe(0);
  expect(
    JSON.parse(f.run(['config', 'show']).stdout).watchRoutes['hw-cpu-pressure'],
  ).toEqual({ to: 'lead', everyMin: 60 });

  expect(
    f.apply({
      urgentFastStart: null,
      watchRoutes: null,
      reviewPolicy: null,
    }).status,
  ).toBe(0);
  const restored = JSON.parse(f.run(['config', 'show']).stdout);
  expect(restored.urgentFastStart).toBe(true);
  expect(restored.watchRoutes['main-push-red']).toEqual({
    to: 'lead',
    everyMin: 60,
  });
  expect(restored.reviewPolicy).toEqual(initial.reviewPolicy);
});

// One process per rejected patch, each in its own test: the 21 processes of
// one test ran 20 to 32 seconds on CI against the 30-second limit (the
// merge queue run of #504 timed out at 31.8 s).
test.each([
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      classes: [],
      needsG6Delta: 'true',
    },
  },
  { urgentFastStart: 'false' },
  { watchRoutes: { 'unknown-kind': { to: 'log' } } },
  { watchRoutes: { 'hw-cpu-pressure': {} } },
  { watchRoutes: { 'hw-cpu-pressure': { to: 'nobody' } } },
  { watchRoutes: { 'hw-cpu-pressure': { everyMin: 0 } } },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g7'],
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g5'],
      classes: [
        {
          name: 'code',
          paths: [{ source: '^scripts/', flags: '' }],
          gates: ['g5', 'g6'],
        },
      ],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 0,
      default: ['g6'],
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      delta: { g7: false },
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      delta: { g6: 'off' },
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      defaultRisk: ['g7'],
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      declarationPaths: ['**'],
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      declarationPaths: ['../budgets/*.json'],
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      guardedPathsFloor: true,
      classes: [],
    },
  },
  {
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      guardedPathsFloor: false,
      classes: [],
    },
  },
])('an invalid patch is rejected: %j', (bad) => {
  expect(fixture().apply(bad).status, JSON.stringify(bad)).toBe(2);
});

test('review.policy.guardedPathsFloor is preserved from project.yml across reviewPolicy config overrides and rejected in patches', () => {
  const withFloor = baseProjectYaml().replace(
    '  scriptReadMarkdown:\n    - docs/program/team.md\n',
    [
      '  scriptReadMarkdown:',
      '    - docs/program/team.md',
      '  policy:',
      '    maxRounds: 2',
      '    default: [g6]',
      '    guardedPathsFloor: true',
      '    carryPaths: [generated/weights.json]',
      '    classes:',
      '      - name: docs',
      '        paths:',
      '          - source: ^docs/',
      "            flags: ''",
      '        gates: []',
      '',
    ].join('\n'),
  );
  const f = fixture(process.env, withFloor);
  expect(
    JSON.parse(f.run(['config', 'show']).stdout).reviewPolicy.guardedPathsFloor,
  ).toBe(true);

  const badCarry = f.apply({
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      classes: [],
      carryPaths: ['src/code.ts'],
    },
  });
  expect(badCarry.status).toBe(2);
  expect(badCarry.stdout).toContain(
    'review.policy.carryPaths can be set only in .factory/project.yml',
  );

  // Attempting to toggle guardedPathsFloor through config apply is refused.
  const refused = f.apply({
    reviewPolicy: {
      maxRounds: 2,
      default: ['g6'],
      guardedPathsFloor: false,
      classes: [],
    },
  });
  expect(refused.status).toBe(2);
  expect(refused.stdout).toContain('guardedPathsFloor');

  // Applying a valid reviewPolicy override preserves guardedPathsFloor from .factory/project.yml.
  expect(
    f.apply({
      reviewPolicy: {
        maxRounds: 3,
        default: ['g5', 'g6'],
        classes: [
          {
            name: 'docs',
            paths: [{ source: '^docs/', flags: '' }],
            gates: [],
          },
        ],
      },
    }).status,
  ).toBe(0);
  expect(
    JSON.parse(f.run(['config', 'show']).stdout).reviewPolicy.carryPaths,
  ).toEqual(['generated/weights.json']);
  const shown = JSON.parse(f.run(['config', 'show']).stdout);
  expect(shown.reviewPolicy).toMatchObject({
    maxRounds: 3,
    default: ['g5', 'g6'],
    guardedPathsFloor: true,
  });
});

test('crewmill review enforces applied reviewPolicy path gates, empty-gate PRs, and per-gate maxRounds', () => {
  const f = fixture();
  const policy = {
    maxRounds: 2,
    default: ['g6'],
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/', flags: '' }],
        gates: [],
      },
      {
        name: 'docs',
        paths: [
          { source: '^docs/', flags: '' },
          { source: '\\.md$', flags: '' },
        ],
        gates: [],
      },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  };
  expect(f.apply({ reviewPolicy: policy }).status).toBe(0);
  writeFileSync(join(f.home, 'review-sessions.on'), '');

  const reviewRequestUrl = pathToFileURL(
    resolve(import.meta.dirname, '../review-request.ts'),
  );
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const logUrl = pathToFileURL(resolve(import.meta.dirname, '../log.ts'));
  const checklistUrl = pathToFileURL(
    resolve(import.meta.dirname, '../review-checklist.ts'),
  );

  const probe = f.runNode([
    '--input-type=module',
    '--eval',
    `
      import { FACTORY } from ${JSON.stringify(projectUrl.href)};
      import { factoryPaths } from ${JSON.stringify(logUrl.href)};
      import { readReviews, requestReview } from ${JSON.stringify(reviewRequestUrl.href)};
      import { selfCheckTemplate } from ${JSON.stringify(checklistUrl.href)};
      const paths = factoryPaths();
      const HEAD = 'a'.repeat(40);
      const NEXT = 'b'.repeat(40);
      const THIRD = 'c'.repeat(40);
      let currentHead = HEAD;
      let files = [{ filename: 'docs/notes/a.md' }];
      let comments = [];
      let body = '';
      const run = (_cmd, args) => {
        const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
        if (endpoint.endsWith('/pulls/42'))
          return {
            code: 0,
            stdout: JSON.stringify({
              state: 'open',
              mergeable: true,
              labels: [],
              body,
              head: { sha: currentHead, repo: { full_name: FACTORY.repo } },
            }),
            stderr: '',
          };
        if (endpoint.includes('/files?'))
          return { code: 0, stdout: JSON.stringify(files), stderr: '' };
        if (endpoint.includes('/comments'))
          return { code: 0, stdout: JSON.stringify(comments), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ check_runs: [] }), stderr: '' };
      };
      const ask = (args, lead = false) => {
        const out = [];
        const err = [];
        const code = requestReview(args, {
          paths,
          run,
          now: () => new Date('2026-12-19T06:00:00Z'),
          out: (l) => out.push(l),
          err: (l) => err.push(l),
          legacy: () => 99,
          lead,
        });
        return { code, out, err };
      };

      // 1. Docs-only PR: no gates required.
      const docsChecklist = ask([FACTORY.repo + '#42', '--checklist']);
      const docsAsk = ask([FACTORY.repo + '#42', '--head', HEAD]);

      // 2. Code PR: only G6 checklist and only G6 queued (no G5).
      files = [{ filename: 'scripts/factory/a.ts' }];
      const codeChecklist = ask([FACTORY.repo + '#42', '--checklist']);
      body = selfCheckTemplate(['g6'], HEAD).replaceAll('<what you checked>', 'ok');
      const codeAsk = ask([FACTORY.repo + '#42', '--head', HEAD]);

      // 3. After two G6 CHANGES verdicts, a third G6 round is refused until lead uses --extra-round.
      comments = [
        { id: 10, user: { login: FACTORY.reviewerLogin }, body: 'g6-changes ' + HEAD + '\\n\\n1. [new] block' },
        { id: 11, user: { login: FACTORY.reviewerLogin }, body: 'g6-changes ' + NEXT + '\\n\\n1. [repeat] still open' },
      ];
      currentHead = THIRD;
      body = selfCheckTemplate(['g6'], THIRD).replaceAll('<what you checked>', 'ok');
      const g6Refused = ask([FACTORY.repo + '#42', '--head', THIRD]);
      const g6Extra = ask([FACTORY.repo + '#42', '--as', 'g6', '--head', THIRD, '--extra-round'], true);

      console.log(JSON.stringify({
        docsChecklist,
        docsAsk,
        codeChecklistHasG5: codeChecklist.out.join('\\n').includes('g5-criteria'),
        codeChecklistHasG6: codeChecklist.out.join('\\n').includes('g6-boundaries'),
        codeAsk,
        g6Refused,
        g6Extra,
        queuedReviewers: readReviews(paths).map((r) => [r.reviewer, r.head, Boolean(r.extraRound)]),
      }));
    `,
  ]);
  expect(probe.status, probe.stderr).toBe(0);
  const result = JSON.parse(probe.stdout);
  expect(result.docsChecklist.code).toBe(0);
  expect(result.docsChecklist.out[0]).toContain('No review gates are required');
  expect(result.docsAsk).toEqual({
    code: 0,
    out: [`No gate owes a verdict on ${'a'.repeat(40)}`],
    err: [],
  });
  expect(result.codeChecklistHasG5).toBe(false);
  expect(result.codeChecklistHasG6).toBe(true);
  expect(result.codeAsk.code).toBe(0);
  expect(result.g6Refused.code).toBe(1);
  expect(result.g6Refused.err[0]).toContain(
    'reaching the review policy limit of 2 rounds',
  );
  expect(result.g6Extra.code).toBe(0);
  expect(result.queuedReviewers).toEqual([
    ['g6', 'a'.repeat(40), false],
    ['g6', 'c'.repeat(40), true],
  ]);

  // Setting maxRounds: null lifts the cap so a third G6 round is accepted without --extra-round.
  expect(f.apply({ reviewPolicy: { ...policy, maxRounds: null } }).status).toBe(
    0,
  );
  const uncapped = f.runNode([
    '--input-type=module',
    '--eval',
    `
      import { FACTORY } from ${JSON.stringify(projectUrl.href)};
      import { factoryPaths } from ${JSON.stringify(logUrl.href)};
      import { requestReview } from ${JSON.stringify(reviewRequestUrl.href)};
      import { selfCheckTemplate } from ${JSON.stringify(checklistUrl.href)};
      const paths = factoryPaths();
      const FOURTH = 'd'.repeat(40);
      const run = (_cmd, args) => {
        const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
        if (endpoint.endsWith('/pulls/42'))
          return {
            code: 0,
            stdout: JSON.stringify({
              state: 'open',
              mergeable: true,
              labels: [],
              body: selfCheckTemplate(['g6'], FOURTH).replaceAll('<what you checked>', 'ok'),
              head: { sha: FOURTH, repo: { full_name: FACTORY.repo } },
            }),
            stderr: '',
          };
        if (endpoint.includes('/files?'))
          return { code: 0, stdout: JSON.stringify([{ filename: 'scripts/factory/a.ts' }]), stderr: '' };
        if (endpoint.includes('/comments'))
          return {
            code: 0,
            stdout: JSON.stringify([
              { id: 10, user: { login: FACTORY.reviewerLogin }, body: 'g6-changes ' + 'a'.repeat(40) + '\\n\\n1. [new] block' },
              { id: 11, user: { login: FACTORY.reviewerLogin }, body: 'g6-changes ' + 'b'.repeat(40) + '\\n\\n1. [repeat] still open' },
            ]),
            stderr: '',
          };
        return { code: 0, stdout: JSON.stringify({ check_runs: [] }), stderr: '' };
      };
      const out = [];
      const err = [];
      const code = requestReview([FACTORY.repo + '#42', '--head', FOURTH], {
        paths,
        run,
        now: () => new Date('2026-12-19T06:05:00Z'),
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        legacy: () => 99,
      });
      console.log(JSON.stringify({ code, out, err }));
    `,
  ]);
  expect(uncapped.status, uncapped.stderr).toBe(0);
  expect(JSON.parse(uncapped.stdout).code).toBe(0);

  // Overdue watch & queueOverdueReviews never emit or enqueue a gate absent
  // from review.policy.default (G5 under default: ['g6']).
  const watchUrl = pathToFileURL(
    resolve(import.meta.dirname, '../resets/watch.ts'),
  );
  const foldUrl = pathToFileURL(resolve(import.meta.dirname, '../fold.ts'));
  const overdue = f.runNode([
    '--input-type=module',
    '--eval',
    `
      import { emptyState } from ${JSON.stringify(foldUrl.href)};
      import { factoryPaths } from ${JSON.stringify(logUrl.href)};
      import { queueOverdueReviews, readReviews } from ${JSON.stringify(reviewRequestUrl.href)};
      import { watchLines } from ${JSON.stringify(watchUrl.href)};
      const paths = factoryPaths();
      const HEAD = 'e'.repeat(40);
      const now = new Date('2026-12-19T12:00:00Z');
      const state = {
        ...emptyState(),
        generated_at: now.toISOString(),
        subjects: {
          'pr:77': {
            kind: 'pr',
            id: '77',
            state: 'open',
            sha: HEAD,
            since: '2026-12-19T08:00:00Z',
            updated: '2026-12-19T08:00:00Z',
            fields: {
              draft: false,
              mergeable: 'MERGEABLE',
              foreign_head: false,
              labels: [],
              reviewReadyAt: '2026-12-19T09:00:00Z',
              reviewGuarded: true,
              g6Approval: false,
            },
          },
        },
      };
      const lines = watchLines(state, now);
      const beforeCount = readReviews(paths).length;
      const errors = [];
      const leftover = queueOverdueReviews(
        paths,
        state,
        [
          'ACTION review-waiting pr:77 g5:' + HEAD + ' 180',
          'ACTION review-waiting pr:77 g6:' + HEAD + ' 180',
        ],
        now,
        (text) => errors.push(text),
      );
      const added = readReviews(paths).slice(beforeCount).map((r) => [r.number, r.reviewer, r.head]);
      console.log(JSON.stringify({
        watchReviewWaiting: lines.filter((l) => l.startsWith('ACTION review-waiting')),
        leftover,
        errors,
        added,
      }));
    `,
  ]);
  expect(overdue.status, overdue.stderr).toBe(0);
  const overdueResult = JSON.parse(overdue.stdout);
  expect(overdueResult.watchReviewWaiting).toEqual([
    `ACTION review-waiting pr:77 g6:${'e'.repeat(40)} 180`,
  ]);
  expect(overdueResult.leftover).toEqual([]);
  expect(overdueResult.errors).toEqual([]);
  expect(overdueResult.added).toEqual([[77, 'g6', 'e'.repeat(40)]]);
});

test('notices settings default on, apply into next processes, reset, and reject invalid patches', () => {
  const f = fixture();
  const show = () => JSON.parse(f.run(['config', 'show']).stdout).notices;
  const defaults = {
    releaseRunnerWaitPerRun: true,
    releaseRunnerWaitMin: 30,
    releaseRunnerWaitSkipOwnHolders: true,
    collectorStaleRestartHoldMin: 15,
    taskDigestMinutes: 60,
    skipBackstopOnProgress: true,
    measurementSelfPost: true,
    reviewQueuedMin: 60,
    runnerPoolWaitMin: 30,
    runnerPoolWaitMinByLabel: {},
  };
  expect(show()).toEqual(defaults);
  const allOff = {
    releaseRunnerWaitPerRun: false,
    releaseRunnerWaitMin: 10,
    releaseRunnerWaitSkipOwnHolders: false,
    collectorStaleRestartHoldMin: 0,
    taskDigestMinutes: 0,
    skipBackstopOnProgress: false,
    measurementSelfPost: false,
    reviewQueuedMin: 0,
    runnerPoolWaitMin: 0,
    runnerPoolWaitMinByLabel: { 'shop-fleet-light': 15 },
  };
  expect(f.apply({ notices: allOff }).status).toBe(0);
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  ).href;
  const loaded = f.runNode([
    '--input-type=module',
    '-e',
    `import { NOTICE_SETTINGS } from ${JSON.stringify(projectUrl)}; console.log(JSON.stringify(NOTICE_SETTINGS));`,
  ]);
  expect(loaded.status, loaded.stderr).toBe(0);
  expect(JSON.parse(loaded.stdout)).toEqual(allOff);
  expect(
    f.apply({
      notices: {
        releaseRunnerWaitMin: null,
        taskDigestMinutes: null,
        reviewQueuedMin: null,
        runnerPoolWaitMin: null,
      },
    }).status,
  ).toBe(0);
  expect(show().runnerPoolWaitMin).toBe(30);
  expect(show().runnerPoolWaitMinByLabel).toEqual({ 'shop-fleet-light': 15 });
  expect(show().releaseRunnerWaitMin).toBe(30);
  expect(show().taskDigestMinutes).toBe(60);
  expect(show().reviewQueuedMin).toBe(60);
  expect(show().measurementSelfPost).toBe(false);
  expect(f.apply({ notices: null }).status).toBe(0);
  expect(show()).toEqual(defaults);
  const bad = fixture();
  for (const patch of [
    10,
    { releaseRunnerWaitMin: -1 },
    { collectorStaleRestartHoldMin: 61 },
    { taskDigestMinutes: 241 },
    { reviewQueuedMin: 1441 },
    { reviewQueuedMin: -1 },
    { runnerPoolWaitMin: 1441 },
    { runnerPoolWaitMinByLabel: { 'shop-fleet-light': -1 } },
    { runnerPoolWaitMinByLabel: { 'not a label': 10 } },
    { extra: true },
  ]) {
    expect(bad.apply({ notices: patch }).status).toBe(2);
    expect(existsSync(bad.log)).toBe(false);
  }
});

test('applied reviewPolicy aligns github collector, review-tier, watch, overdue queueing, and status end-to-end', () => {
  const f = fixture();
  const policy = {
    maxRounds: 2,
    default: ['g6'],
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
        gates: [],
      },
      {
        name: 'docs',
        paths: [
          { source: '^docs/', flags: '' },
          { source: '\\.md$', flags: '' },
        ],
        gates: [],
      },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  };
  expect(f.apply({ reviewPolicy: policy }).status).toBe(0);

  const collectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../collect.ts'),
  );
  const githubUrl = pathToFileURL(
    resolve(import.meta.dirname, '../collectors/github.ts'),
  );
  const tierUrl = pathToFileURL(
    resolve(import.meta.dirname, '../collectors/review-tier.ts'),
  );
  const logUrl = pathToFileURL(resolve(import.meta.dirname, '../log.ts'));
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const reviewRequestUrl = pathToFileURL(
    resolve(import.meta.dirname, '../review-request.ts'),
  );
  const stateUrl = pathToFileURL(resolve(import.meta.dirname, '../state.ts'));
  const statusUrl = pathToFileURL(resolve(import.meta.dirname, '../status.ts'));
  const watchUrl = pathToFileURL(
    resolve(import.meta.dirname, '../resets/watch.ts'),
  );

  const probe = f.runNode([
    '--input-type=module',
    '--eval',
    `
      import { collect } from ${JSON.stringify(collectUrl.href)};
      import { github } from ${JSON.stringify(githubUrl.href)};
      import { reviewTier } from ${JSON.stringify(tierUrl.href)};
      import { factoryPaths } from ${JSON.stringify(logUrl.href)};
      import { PRODUCT } from ${JSON.stringify(projectUrl.href)};
      import { queueOverdueReviews, readReviews } from ${JSON.stringify(reviewRequestUrl.href)};
      import { current } from ${JSON.stringify(stateUrl.href)};
      import { pullKind, statusLines } from ${JSON.stringify(statusUrl.href)};
      import { watchLines } from ${JSON.stringify(watchUrl.href)};

      const paths = factoryPaths();
      const HEAD = 'f'.repeat(40);
      const REPO = PRODUCT.repo;
      const openPulls = [
        {
          number: 81,
          title: 'Update project settings',
          draft: false,
          updated_at: '2026-12-19T08:00:00Z',
          head: { sha: HEAD, ref: 'platform-a/issue-1', repo: { full_name: REPO } },
          base: { ref: PRODUCT.base, repo: { full_name: REPO, private: true } },
          labels: [],
          body: '',
        },
        {
          number: 82,
          title: 'Update factory test',
          draft: false,
          updated_at: '2026-12-19T08:00:00Z',
          head: { sha: HEAD, ref: 'platform-b/issue-2', repo: { full_name: REPO } },
          base: { ref: PRODUCT.base, repo: { full_name: REPO, private: true } },
          labels: [],
          body: '',
        },
      ];
      const filesByPr = {
        81: [{ filename: '.factory/project.yml', additions: 2, deletions: 1 }],
        82: [{ filename: 'scripts/factory/test/claims.test.ts', additions: 4, deletions: 1 }],
      };
      const run = (_cmd, args) => {
        if (args[1] === 'rate_limit')
          return {
            code: 0,
            stdout: JSON.stringify({
              resources: {
                core: { limit: 5000, remaining: 5000 },
                graphql: { limit: 5000, remaining: 5000 },
              },
            }),
            stderr: '',
          };
        if (args[1] === 'graphql')
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  p81: {
                    mergeable: 'MERGEABLE',
                    commits: {
                      nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }],
                    },
                  },
                  p82: {
                    mergeable: 'MERGEABLE',
                    commits: {
                      nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }],
                    },
                  },
                },
              },
            }),
            stderr: '',
          };
        const endpoint = args[1] ?? '';
        if (endpoint.startsWith('repos/' + REPO + '/pulls?'))
          return { code: 0, stdout: JSON.stringify(openPulls), stderr: '' };
        const filesMatch = /\\/pulls\\/(\\d+)\\/files\\?/.exec(endpoint);
        if (filesMatch)
          return { code: 0, stdout: JSON.stringify(filesByPr[Number(filesMatch[1])] ?? []), stderr: '' };
        const prMatch = /\\/pulls\\/(\\d+)$/.exec(endpoint);
        if (prMatch)
          return { code: 0, stdout: JSON.stringify({ head: { sha: HEAD } }), stderr: '' };
        if (endpoint.includes('/comments?'))
          return { code: 0, stdout: JSON.stringify([]), stderr: '' };
        return { code: 0, stdout: JSON.stringify([]), stderr: '' };
      };

      const firstNow = new Date('2026-12-19T08:05:00Z');
      collect([github], { paths, run, env: {}, now: () => firstNow });
      collect([reviewTier], { paths, run, env: {}, now: () => firstNow });
      const overdueNow = new Date('2026-12-19T10:30:00Z');
      const state = current(paths);
      const watch = watchLines(state, overdueNow);
      const reviewWaiting = watch.filter((l) => l.startsWith('ACTION review-waiting'));
      queueOverdueReviews(paths, state, [
        ...reviewWaiting,
        'ACTION review-waiting pr:81 g6:' + HEAD + ' 145',
      ], overdueNow, () => {});
      const report = statusLines({
        state,
        now: overdueNow,
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      }).join('\\n');
      console.log(JSON.stringify({
        pr81: {
          reviewGates: state.subjects['pr:81']?.fields.reviewGates,
          reviewGuarded: state.subjects['pr:81']?.fields.reviewGuarded,
          tier: state.subjects['pr:81']?.fields.reviewTier?.tier,
          kind: pullKind(state.subjects['pr:81']),
        },
        pr82: {
          reviewGates: state.subjects['pr:82']?.fields.reviewGates,
          reviewGuarded: state.subjects['pr:82']?.fields.reviewGuarded,
          tier: state.subjects['pr:82']?.fields.reviewTier?.tier,
          kind: pullKind(state.subjects['pr:82']),
        },
        reviewWaiting,
        queued: readReviews(paths).map((r) => [r.number, r.reviewer, r.head]),
        report,
      }));
    `,
  ]);
  expect(probe.status, probe.stderr).toBe(0);
  const result = JSON.parse(probe.stdout);
  expect(result.pr81).toEqual({
    reviewGates: [],
    reviewGuarded: false,
    tier: 1,
    kind: 'approved',
  });
  expect(result.pr82).toEqual({
    reviewGates: ['g6'],
    reviewGuarded: true,
    tier: 3,
    kind: 'review',
  });
  expect(result.reviewWaiting).toEqual([
    `ACTION review-waiting pr:82 g6:${'f'.repeat(40)} 145`,
  ]);
  expect(result.queued).toEqual([[82, 'g6', 'f'.repeat(40)]]);
  expect(result.report).toContain('approved, not queued: #81');
  expect(result.report).toContain('waiting for review: #82');
  expect(result.report).toContain('(waiting for G6)');
  expect(result.report).not.toContain('waiting for G5');
});

test('crewmill review aligns product host policy with guarded-config and review-free Review gates proofs', () => {
  const hostYaml = baseProjectYaml().replace(
    '  scriptReadMarkdown:\n    - docs/program/team.md',
    [
      '  scriptReadMarkdown:',
      '    - docs/program/team.md',
      '  policy:',
      '    maxRounds: 2',
      '    guardedPathsFloor: true',
      '    default: [g5, g6]',
      '    classes:',
      '      - name: host',
      '        paths:',
      "          - source: '^\\.factory/'",
      "            flags: ''",
      "          - source: '^scripts/ops/'",
      "            flags: ''",
      '        gates: [g6]',
      '      - name: product',
      '        paths:',
      "          - source: '^src/'",
      "            flags: ''",
      '        gates: [g5]',
    ].join('\n'),
  );
  const home = testTempDir('factory-config-proofs-');
  const checkout = projectFixture(
    testTempDir('factory-config-proofs-product-'),
    hostYaml,
  );
  const ROUTING_HEAD = '1'.repeat(40);
  const SECURITY_HEAD = '2'.repeat(40);
  const OPS_HEAD = '3'.repeat(40);
  mkdirSync(join(checkout, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(checkout, 'scripts/ci/factory-input.ts'),
    [
      'const [cmd, ...args] = process.argv.slice(2);',
      'if (cmd === "guarded-paths") {',
      '  console.log(JSON.stringify(args.some((p) => p.startsWith(".factory/") || p.startsWith("scripts/ops/"))));',
      '} else if (cmd === "guarded-config") {',
      `  console.log(JSON.stringify(args[2] !== ${JSON.stringify(ROUTING_HEAD)}));`,
      '} else {',
      '  throw new Error("unexpected " + cmd);',
      '}',
    ].join('\n'),
  );
  writeFileSync(join(home, 'review-sessions.on'), '');

  const reviewRequestUrl = pathToFileURL(
    resolve(import.meta.dirname, '../review-request.ts'),
  );
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const logUrl = pathToFileURL(resolve(import.meta.dirname, '../log.ts'));
  const checklistUrl = pathToFileURL(
    resolve(import.meta.dirname, '../review-checklist.ts'),
  );

  const probe = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '--eval',
      `
        import { PRODUCT } from ${JSON.stringify(projectUrl.href)};
        import { factoryPaths } from ${JSON.stringify(logUrl.href)};
        import { readReviews, requestReview } from ${JSON.stringify(reviewRequestUrl.href)};
        import { selfCheckTemplate } from ${JSON.stringify(checklistUrl.href)};
        const paths = factoryPaths();
        const ROUTING_HEAD = ${JSON.stringify(ROUTING_HEAD)};
        const SECURITY_HEAD = ${JSON.stringify(SECURITY_HEAD)};
        const OPS_HEAD = ${JSON.stringify(OPS_HEAD)};
        let currentPr = 91;
        let currentHead = ROUTING_HEAD;
        let files = [{ filename: '.factory/project.yml' }];
        let body = '';
        let checkRuns = [];
        const run = (_cmd, args) => {
          const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
          if (endpoint.endsWith('/pulls/' + currentPr))
            return {
              code: 0,
              stdout: JSON.stringify({
                state: 'open',
                mergeable: true,
                labels: [],
                body,
                base: { ref: PRODUCT.base },
                head: { sha: currentHead, repo: { full_name: PRODUCT.repo } },
              }),
              stderr: '',
            };
          if (endpoint.includes('/files?'))
            return {
              code: 0,
              stdout: JSON.stringify(files.map((f) => ({ ...f, additions: 1, deletions: 1 }))),
              stderr: '',
            };
          if (endpoint.includes('/comments'))
            return { code: 0, stdout: JSON.stringify([]), stderr: '' };
          if (endpoint.includes('/check-runs?'))
            return { code: 0, stdout: JSON.stringify({ total_count: checkRuns.length, check_runs: checkRuns }), stderr: '' };
          return { code: 1, stdout: '', stderr: 'unexpected ' + endpoint };
        };
        const ask = (args) => {
          const out = [];
          const err = [];
          const code = requestReview(args, {
            paths,
            run,
            now: () => new Date('2026-12-20T10:30:00Z'),
            out: (l) => out.push(l),
            err: (l) => err.push(l),
            legacy: () => 99,
          });
          return { code, out, err };
        };

        // 1. Routing-only .factory/project.yml: asks G5 only (no G6).
        const routingChecklist = ask([PRODUCT.repo + '#91', '--checklist']);
        body = selfCheckTemplate(['g5'], ROUTING_HEAD).replaceAll('<what you checked>', 'ok');
        const routingAsk = ask([PRODUCT.repo + '#91', '--head', ROUTING_HEAD]);

        // 2. Security .factory/project.yml: asks G6 only.
        currentPr = 92;
        currentHead = SECURITY_HEAD;
        const securityChecklist = ask([PRODUCT.repo + '#92', '--checklist']);
        body = selfCheckTemplate(['g6'], SECURITY_HEAD).replaceAll('<what you checked>', 'ok');
        const securityAsk = ask([PRODUCT.repo + '#92', '--head', SECURITY_HEAD]);

        // 3. Fast-lane scripts/ops/** with Review gates review-free: operations -> no gates.
        currentPr = 93;
        currentHead = OPS_HEAD;
        files = [{ filename: 'scripts/ops/fast-lane.mjs' }];
        body = '';
        checkRuns = [{
          id: 700,
          name: PRODUCT.reviewGates.name,
          head_sha: OPS_HEAD,
          external_id: '93',
          status: 'completed',
          conclusion: 'success',
          app: { id: PRODUCT.reviewGates.appId },
          output: { summary: 'review-free: operations' },
        }];
        const opsChecklist = ask([PRODUCT.repo + '#93', '--checklist']);
        const opsAsk = ask([PRODUCT.repo + '#93', '--head', OPS_HEAD]);

        console.log(JSON.stringify({
          routingChecklistHasG5: routingChecklist.out.join('\\n').includes('g5-criteria'),
          routingChecklistHasG6: routingChecklist.out.join('\\n').includes('g6-boundaries'),
          routingAsk,
          securityChecklistHasG5: securityChecklist.out.join('\\n').includes('g5-criteria'),
          securityChecklistHasG6: securityChecklist.out.join('\\n').includes('g6-boundaries'),
          securityAsk,
          opsChecklist,
          opsAsk,
          queued: readReviews(paths).map((r) => [r.number, r.reviewer, r.head, r.tier?.tier]),
        }));
      `,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        VITEST: '1',
        FACTORY_HOME: home,
        FACTORY_DATA: home,
        FACTORY_PRODUCT_DIR: checkout,
      },
      timeout: 10_000,
    },
  );
  expect(probe.status, probe.stderr).toBe(0);
  const result = JSON.parse(probe.stdout);
  expect(result.routingChecklistHasG5).toBe(true);
  expect(result.routingChecklistHasG6).toBe(false);
  expect(result.routingAsk.code).toBe(0);
  expect(result.securityChecklistHasG5).toBe(false);
  expect(result.securityChecklistHasG6).toBe(true);
  expect(result.securityAsk.code).toBe(0);
  expect(result.opsChecklist.code).toBe(0);
  expect(result.opsChecklist.out[0]).toContain('No review gates are required');
  expect(result.opsAsk).toEqual({
    code: 0,
    out: [`No gate owes a verdict on ${OPS_HEAD}`],
    err: [],
  });
  expect(result.queued).toEqual([
    [91, 'g5', ROUTING_HEAD, 1],
    [92, 'g6', SECURITY_HEAD, 3],
  ]);
});

// Installation-local fields (local-settings.ts): a project file may leave them
// out, and the installation sets its own values under `local`.
test('an installation sets, shows and resets its own installation-local product fields', () => {
  const yaml = baseProjectYaml()
    .replace(/^\s*paseoProjectId: .*\n/m, '')
    .replace(/^\s*paseoWorktrees: .*\n/m, '')
    .replace(/^\s*memoryDir: .*\n/m, '');
  expect(yaml).not.toMatch(/paseoProjectId|paseoWorktrees:|memoryDir/);
  const f = fixture(process.env, yaml);
  expect(JSON.parse(f.run(['config', 'show']).stdout).local).toEqual({
    paseoProjectId: null,
    paseoWorktrees: null,
    memoryDir: null,
    worktreeKeep: null,
  });
  expect(
    f.apply({
      local: {
        paseoProjectId: 'prj_0123456789abcdef',
        paseoWorktrees: '.paseo/worktrees/abcd1234',
      },
    }).status,
  ).toBe(0);
  expect(
    f.apply({ local: { memoryDir: '.memory/shop', worktreeKeep: ['/kept'] } })
      .status,
  ).toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).local).toEqual({
    paseoProjectId: 'prj_0123456789abcdef',
    paseoWorktrees: '.paseo/worktrees/abcd1234',
    memoryDir: '.memory/shop',
    worktreeKeep: ['/kept'],
  });
  expect(f.apply({ local: { paseoWorktrees: null } }).status).toBe(0);
  expect(
    JSON.parse(f.run(['config', 'show']).stdout).local.paseoWorktrees,
  ).toBeNull();
  // Only these fields, and only values the schema allows.
  expect(f.apply({ local: { repo: 'other/shop' } }).status).not.toBe(0);
  expect(f.apply({ local: { worktreeKeep: ['relative'] } }).status).not.toBe(0);
  expect(f.apply({ local: { paseoWorktrees: '/absolute' } }).status).not.toBe(
    0,
  );
  expect(f.apply({ local: 'prj_0123456789abcdef' }).status).not.toBe(0);
  expect(JSON.parse(f.run(['config', 'show']).stdout).local).toEqual({
    paseoProjectId: 'prj_0123456789abcdef',
    paseoWorktrees: null,
    memoryDir: '.memory/shop',
    worktreeKeep: ['/kept'],
  });
});

test('the watch repair switch defaults to dry, follows project.yml and config apply, and resets', () => {
  const project = parse(defaultProjectYaml()) as {
    watch?: Record<string, unknown>;
  };
  project.watch = { ...project.watch, repairs: 'off' };
  const f = fixture(process.env, stringify(project));
  const show = () =>
    JSON.parse(f.run(['config', 'show']).stdout).watchRepairs as string;
  expect(show()).toBe('off');
  expect(f.apply({ watchRepairs: 'on' }).status).toBe(0);
  expect(show()).toBe('on');
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const child = f.runNode([
    '--input-type=module',
    '--eval',
    `import { WATCH_REPAIRS } from ${JSON.stringify(projectUrl.href)};
console.log(WATCH_REPAIRS);`,
  ]);
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe('on');
  expect(f.apply({ watchRepairs: null }).status).toBe(0);
  expect(show()).toBe('off');
  expect(
    JSON.parse(fixture().run(['config', 'show']).stdout).watchRepairs,
  ).toBe('dry');
});

test('reviewFolderRetentionDays defaults to 7, follows project.yml and config apply, supports 0, and resets', () => {
  expect(
    JSON.parse(fixture().run(['config', 'show']).stdout)
      .reviewFolderRetentionDays,
  ).toBe(7);
  const project = parse(defaultProjectYaml()) as {
    review?: Record<string, unknown>;
  };
  project.review = { ...project.review, folderRetentionDays: 14 };
  const f = fixture(process.env, stringify(project));
  const show = () =>
    JSON.parse(f.run(['config', 'show']).stdout)
      .reviewFolderRetentionDays as number;
  expect(show()).toBe(14);
  expect(f.apply({ reviewFolderRetentionDays: 3 }).status).toBe(0);
  expect(show()).toBe(3);
  expect(f.apply({ reviewFolderRetentionDays: 0 }).status).toBe(0);
  expect(show()).toBe(0);
  const projectUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project.ts'),
  );
  const opsUrl = pathToFileURL(
    resolve(import.meta.dirname, '../project-operations.ts'),
  );
  const child = f.runNode([
    '--input-type=module',
    '--eval',
    `import { PROJECT_CONFIG } from ${JSON.stringify(projectUrl.href)};
import { reviewFolderRetentionDays } from ${JSON.stringify(opsUrl.href)};
console.log(reviewFolderRetentionDays(PROJECT_CONFIG));`,
  ]);
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe('0');
  expect(f.apply({ reviewFolderRetentionDays: null }).status).toBe(0);
  expect(show()).toBe(14);
});

test.each([[-1], [3651], [2.5], ['7'], [false], [{}]])(
  'rejects invalid reviewFolderRetentionDays %j without writing an audit event',
  (bad) => {
    const f = fixture();
    expect(f.apply({ reviewFolderRetentionDays: bad }).status).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  },
);

test.each([['enabled'], [true], [{ mode: 'on' }]])(
  'rejects watchRepairs %j without writing an audit event',
  (bad) => {
    const f = fixture();
    expect(f.apply({ watchRepairs: bad }).status).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  },
);

test('doctor --auto with the switch off runs no pass and writes nothing', () => {
  const f = fixture();
  expect(f.apply({ watchRepairs: 'off' }).status).toBe(0);
  const before = readFileSync(f.log, 'utf8');
  const result = f.run(['doctor', '--auto']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe('');
  expect(readFileSync(f.log, 'utf8')).toBe(before);
  expect(existsSync(join(f.home, 'auto-repairs.json'))).toBe(false);
  expect(existsSync(join(f.home, 'repairs.log'))).toBe(false);
});

test('lock edits refuse a builder even for a valid registered checkout', () => {
  const f = fixture();
  writeLeadRoster(f.home, 'a8680010-ca2e-45a0-b97c-ad78498ad2e8');
  for (const args of [
    ['lock', f.checkout, 'issue', '20'],
    ['unlock', f.checkout],
  ]) {
    const result = f.run(['workspace-sweep', ...args], {
      FACTORY_SCRATCH: join(f.home, 'scratch'),
      FACTORY_PRODUCT_CHECKOUT: f.checkout,
      FACTORY_PASEO_WORKTREES: join(f.home, 'paseo'),
      PASEO_AGENT_ID: 'db646f4d-adf0-49ff-9277-767c285d7218',
      FACTORY_AGENT_ROLE: 'builder-c',
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('Only the lead or owner');
  }
});

test('unreadable settings stop workspace-sweep at startup before it can gather evidence', () => {
  const f = fixture();
  const path = operationsPath(f.home, 'acme/shop');
  mkdirSync(path, { recursive: true });
  const result = f.run(['workspace-sweep'], {
    FACTORY_WORKSPACE_SWEEP: 'on',
    FACTORY_SCRATCH: join(f.home, 'scratch'),
    FACTORY_PRODUCT_CHECKOUT: f.checkout,
    FACTORY_PASEO_WORKTREES: join(f.home, 'paseo'),
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(/EISDIR|directory|settings/i);
  expect(existsSync(join(f.home, 'workspace-sweep.json'))).toBe(false);
});

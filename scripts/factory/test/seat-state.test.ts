import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { backup } from '../backup.ts';
import { factoryPaths } from '../log.ts';
import { record } from '../state.ts';
import { parseRoster, readRoster } from '../product.ts';
import {
  assignRoster,
  run as displayRoster,
  type PaseoAgent,
} from '../roster.ts';
import { seatCommand } from '../seat-command.ts';
import {
  readSeatState,
  readStoppedRoles,
  rosterPath,
  writePrivate,
} from '../seat-state.ts';
import { PROJECT } from '../project.ts';

const NOW = new Date('2026-12-10T17:00:00Z');
const LEAD = 'aaaaaaaa-1100-4400-8800-aaaaaaaaaaaa';
const G5 = 'bbbbbbbb-1100-4400-8800-bbbbbbbbbbbb';
const G6 = 'cccccccc-1100-4400-8800-cccccccccccc';
const FRONTEND_B = 'dddddddd-1100-4400-8800-dddddddddddd';
const G5_NEXT = 'eeeeeeee-1100-4400-8800-eeeeeeeeeeee';
const LIVE_REPLACEMENT = 'ffffffff-1100-4400-8800-ffffffffffff';

function setup() {
  const root = testTempDir('seat-state-');
  const home = join(root, 'factory');
  const program = join(root, 'program');
  mkdirSync(home);
  mkdirSync(join(program, 'handover'), { recursive: true });
  const legacyRoster = join(program, 'team-brief.md');
  writeFileSync(
    legacyRoster,
    [
      '# Legacy roster',
      '',
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${LEAD} | Claude Opus 5.5 |`,
      `| G5 reviewer | ${G5} | Claude Opus 5.5 |`,
      `| G6 security reviewer | ${G6} | Claude Opus 5.5 |`,
      `| Frontend B | ${FRONTEND_B} | Codex gpt |`,
      '',
      '- Stopped: Frontend B `dddddddd`, G5 reviewer `bbbbbbbb`.',
      '',
    ].join('\n'),
  );
  for (const name of ['lead.md', 'g5-reviewer-2.md', 'g6.md', 'frontend-b.md'])
    writeFileSync(
      join(program, 'handover', name),
      'Current task\n## History\n',
    );
  const paths = factoryPaths({ FACTORY_HOME: home });
  const listing = (
    role: string,
    id: string,
    provider = 'claude/claude-opus-5-5',
    status = 'idle',
  ): PaseoAgent => ({
    id,
    provider,
    name: role,
    status,
    labels: { team: PROJECT.team, role },
  });
  const agents = [
    listing('lead', LEAD),
    listing('reviewer', G5),
    listing('security', G6),
    listing('frontend-b', LIVE_REPLACEMENT, 'codex/gpt-6.2-sol'),
  ];
  const out: string[] = [];
  const command = (args: string[], env: NodeJS.ProcessEnv = {}, now = NOW) =>
    seatCommand(
      paths,
      args,
      env,
      (_command, args) => {
        // The plain listing, and the global one it adds this team's late
        // starts from (session-listing.ts).
        expect([
          ['ls', '--json', '--background'],
          ['ls', '--json', '--background', '--global'],
        ]).toContainEqual(args);
        return { code: 0, stdout: JSON.stringify(agents), stderr: '' };
      },
      now,
      (line) => out.push(line),
    );
  return {
    root,
    home,
    program,
    legacyRoster,
    paths,
    agents,
    listing,
    out,
    command,
  };
}

test('imports standing handovers and routing, and runs with only pointers at the legacy paths', () => {
  const t = setup();
  expect(t.command(['import', t.program])).toBe(0);
  expect(t.command(['import', t.program])).toBe(0);
  expect(t.out.at(-1)).toContain('already initialized');
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g5', 'reviewer']));
  expect(t.command(['pointers', t.program])).toBe(0);
  expect(t.command(['pointers', t.program])).toBe(0);
  expect(t.out.at(-1)).toBe('wrote 0 legacy pointers');
  expect(readFileSync(t.legacyRoster, 'utf8')).toContain('crewmill roster');
  for (const name of ['lead.md', 'g5-reviewer-2.md', 'g6.md']) {
    const saved = join(t.home, 'handover', name);
    expect(readFileSync(join(t.program, 'handover', name), 'utf8')).toBe(
      `The handover moved to ${saved}.\n`,
    );
    expect(readFileSync(saved, 'utf8')).toBe('Current task\n## History\n');
    expect(lstatSync(saved).mode & 0o777).toBe(0o600);
  }
  expect(existsSync(join(t.home, 'handover', 'frontend-b.md'))).toBe(false);
  expect(
    readFileSync(join(t.program, 'handover', 'frontend-b.md'), 'utf8'),
  ).toContain('Current task');
  unlinkSync(t.legacyRoster);
  expect(readRoster(rosterPath(t.home))).toMatchObject({
    lead: LEAD,
    qualityReviewer: G5,
    securityReviewer: G6,
    frontendB: FRONTEND_B,
  });
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g5', 'reviewer']));
});

test('reads historical seat decisions and applies only standing stops', () => {
  const t = setup();
  const stop = {
    action: 'stop',
    at: NOW.toISOString(),
    reason: 'Stopped during the cutover',
  };
  writePrivate(
    join(t.home, 'seat-state.json'),
    JSON.stringify({
      version: 1,
      decisions: ['dispatcher', 'ciTests', 'frontendB', 'securityReviewer'].map(
        (role) => ({
          role,
          ...stop,
        }),
      ),
    }),
  );
  expect(readSeatState(t.home)?.decisions.map(({ role }) => role)).toEqual([
    'frontendB',
    'securityReviewer',
  ]);
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g6', 'security']));
});

test('an imported private handover remains mandatory even without stops', () => {
  const t = setup();
  writeFileSync(
    t.legacyRoster,
    readFileSync(t.legacyRoster, 'utf8').split('- Stopped:')[0]!,
  );
  expect(t.command(['import', t.program])).toBe(0);
  expect(readSeatState(t.home)?.decisions).toEqual([]);
  const directory = join(t.home, 'handover');
  expect(existsSync(join(directory, 'lead.md'))).toBe(true);
  rmSync(directory, { recursive: true });
  expect(() => t.command(['init', '--repair-handover'])).toThrow(
    'check the backup first and restore private standing handovers',
  );
  expect(existsSync(directory)).toBe(false);
});

test('repair refuses retired roles and existing paths and preserves state', () => {
  const t = setup();
  const repair = ['init', '--repair-handover'];
  const state = join(t.home, 'seat-state.json');
  writePrivate(
    state,
    JSON.stringify({
      version: 1,
      decisions: [
        {
          role: 'dispatcher',
          action: 'stop',
          at: NOW.toISOString(),
          reason: 'retired',
        },
      ],
    }),
  );
  expect(() => t.command(repair)).toThrow('restore private standing handovers');
  const folder = join(t.home, 'handover');
  expect(existsSync(folder)).toBe(false);
  const empty = JSON.stringify({ version: 1, decisions: [] });
  writeFileSync(state, empty);
  expect(
    t.command(repair, { FACTORY_AGENT_ROLE: 'g5', PASEO_AGENT_ID: G5 }),
  ).toBe(2);
  expect(existsSync(folder)).toBe(false);
  expect(t.command(repair)).toBe(0);
  expect(lstatSync(folder).mode & 0o777).toBe(0o700);
  expect(readFileSync(state, 'utf8')).toBe(empty);
  expect(() => t.command(repair)).toThrow('EEXIST');
});

test('the current lead can initialize state while the generated roster is absent', () => {
  const t = setup();
  expect(
    record(
      t.paths,
      () => ({
        by: 'collector:paseo',
        op: 'set',
        subject: 'agent:lead',
        state: 'idle',
        fields: { agent: LEAD },
      }),
      { now: () => NOW },
    ),
  ).toMatchObject({ written: true });
  const initial = ['import', t.program];
  expect(
    t.command(initial, { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: G5 }),
  ).toBe(2);
  expect(
    t.command(initial, { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: LEAD }),
  ).toBe(0);
});

test('stop intent survives a replacement and a lead starts it explicitly through an alias', () => {
  const t = setup();
  expect(t.command(['import', t.program])).toBe(0);
  const options = { write: true, path: rosterPath(t.home) };
  expect(displayRoster(t.agents, options, () => {})).toBe(0);
  expect(parseRoster(readFileSync(options.path, 'utf8'))).toEqual({
    lead: LEAD,
    qualityReviewer: G5,
    securityReviewer: G6,
    frontendB: LIVE_REPLACEMENT,
  });
  const rows: string[] = [];
  expect(
    displayRoster(t.agents, { ...options, write: false }, (line) =>
      rows.push(line),
    ),
  ).toBe(0);
  expect(rows).toContain(
    `| Frontend B | ${LIVE_REPLACEMENT} | Codex gpt-6.2-sol |`,
  );
  expect(rows.join('\n')).toContain(
    'G5 reviewer: stopped at 2026-12-10T17:00:00.000Z',
  );
  expect(
    t.command(['start', 'frontendB', '--reason', 'release window open']),
  ).toBe(2);
  expect(t.out.at(-1)).toContain(
    'builder slots are managed by the session cap',
  );
  expect(rows.join('\n')).not.toContain('Frontend B: stopped');
  const start = ['start', 'g5', '--reason', 'release window open'];
  const at = new Date('2026-12-10T17:24:00Z');
  expect(
    t.command(
      start,
      { FACTORY_AGENT_ROLE: 'frontend-b', PASEO_AGENT_ID: LIVE_REPLACEMENT },
      at,
    ),
  ).toBe(2);
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g5', 'reviewer']));
  expect(
    t.command(start, { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: LEAD }, at),
  ).toBe(0);
  expect(readStoppedRoles(t.home)).toEqual(new Set());
  expect(readSeatState(t.home)?.decisions).toMatchObject([
    { role: 'qualityReviewer', action: 'stop', at: NOW.toISOString() },
    {
      role: 'qualityReviewer',
      action: 'start',
      reason: 'release window open',
      at: at.toISOString(),
    },
  ]);
});

test("a standalone lead runs crewmill seat as a Paseo one does, and a standalone session is no owner's shell (issue 311)", () => {
  const t = setup();
  expect(t.command(['import', t.program])).toBe(0);
  expect(
    displayRoster(
      t.agents,
      { write: true, path: rosterPath(t.home) },
      () => {},
    ),
  ).toBe(0);
  const start = ['start', 'g5', '--reason', 'release window open'];
  for (const env of [
    { CREWMILL_SESSION_ID: LEAD },
    { CREWMILL_SESSION_ID: LIVE_REPLACEMENT },
    { CREWMILL_SESSION_ID: LIVE_REPLACEMENT, FACTORY_AGENT_ROLE: 'lead' },
    { CREWMILL_SESSION_ID: LEAD, FACTORY_AGENT_ROLE: 'frontend-b' },
  ]) {
    expect(t.command(start, env)).toBe(2);
    expect(t.out.at(-1)).toBe(
      'crewmill seat: use the owner shell or current lead session',
    );
  }
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g5', 'reviewer']));
  const lead = { CREWMILL_SESSION_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' };
  // Launching a lead stays the owner shell's alone.
  expect(t.command(['launch', 'lead', '--model', 'opus'], lead)).toBe(2);
  expect(t.out.at(-1)).toBe('crewmill seat launch: use the owner shell');
  expect(t.command(start, lead)).toBe(0);
  expect(readStoppedRoles(t.home)).toEqual(new Set());
});

test('a reviewer assignment requires the matching live role and preserves other routes', () => {
  const t = setup();
  t.command(['import', t.program]);
  t.agents.push(
    t.listing('reviewer', G5_NEXT, 'antigravity/gemini-4-neon', 'closed'),
  );
  expect(() => t.command(['assign', 'g5', G5_NEXT])).toThrow(
    'not live under that team role',
  );
  t.agents.at(-1)!.status = 'idle';
  expect(() => t.command(['assign', 'g6', G5_NEXT])).toThrow(
    'not live under that team role',
  );
  expect(readRoster(rosterPath(t.home))?.qualityReviewer).toBe(G5);
  expect(t.command(['assign', 'reviewer', G5_NEXT])).toBe(0);
  expect(readRoster(rosterPath(t.home))).toMatchObject({
    lead: LEAD,
    qualityReviewer: G5_NEXT,
    securityReviewer: G6,
  });
  expect(readFileSync(rosterPath(t.home), 'utf8')).toContain(
    'Antigravity gemini-4-neon',
  );
});

test('pointer creation preserves newer legacy edits and makes no partial change on mismatch', () => {
  const t = setup();
  t.command(['import', t.program]);
  const changed = join(t.program, 'handover', 'g6.md');
  writeFileSync(changed, 'A new review came in\n');
  expect(() => t.command(['pointers', t.program])).toThrow('reconcile edits');
  expect(readFileSync(changed, 'utf8')).toBe('A new review came in\n');
  expect(readFileSync(t.legacyRoster, 'utf8')).toContain('## Roster');
  expect(readFileSync(join(t.home, 'handover', 'g6.md'), 'utf8')).toBe(
    'Current task\n## History\n',
  );
});

test('rejects dangling links as legacy inputs during import and pointer creation', () => {
  const before = setup();
  unlinkSync(before.legacyRoster);
  symlinkSync(join(before.root, 'missing-roster'), before.legacyRoster);
  expect(() => before.command(['import', before.program])).toThrow(
    'expected a regular file',
  );
  expect(readSeatState(before.home)).toBeNull();

  const after = setup();
  after.command(['import', after.program]);
  const legacy = join(after.program, 'handover', 'g6.md');
  unlinkSync(legacy);
  symlinkSync(join(after.root, 'missing-handover'), legacy);
  expect(() => after.command(['pointers', after.program])).toThrow(
    'expected a regular file',
  );
  expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
  expect(readFileSync(after.legacyRoster, 'utf8')).toContain('## Roster');
});

test.each(['program', 'handover'])(
  'refuses a symlinked legacy %s directory in both migration steps',
  (kind) => {
    for (const action of ['import', 'pointers']) {
      const t = setup();
      if (action === 'pointers')
        expect(t.command(['import', t.program])).toBe(0);
      const path = kind === 'program' ? t.program : join(t.program, 'handover');
      const target = join(t.root, 'outside');
      renameSync(path, target);
      symlinkSync(target, path);
      expect(() => t.command([action, t.program])).toThrow(
        `legacy ${kind} path must be a real directory`,
      );
      expect(readFileSync(join(t.program, 'handover', 'g6.md'), 'utf8')).toBe(
        'Current task\n## History\n',
      );
    }
  },
);

test('import tightens an existing private handover directory to owner-only mode', () => {
  const t = setup();
  const folder = join(t.home, 'handover');
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  expect(t.command(['import', t.program])).toBe(0);
  expect(lstatSync(folder).mode & 0o777).toBe(0o700);
});

test('the private write helper refuses a test write to the default factory home', () => {
  const home = testTempDir('factory-write-guard-');
  const factory = join(home, '.local', 'share', 'old-factory');
  mkdirSync(factory, { recursive: true });
  const target = join(factory, 'protected-example');
  vi.stubEnv('HOME', home);
  try {
    expect(() => writePrivate(target, 'testing\n')).toThrow(
      'refusing the real factory home',
    );
    expect(existsSync(target)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('takes independent private snapshots for restore, ignoring links inside the handover folder', () => {
  const t = setup();
  t.command(['import', t.program]);
  t.command(['pointers', t.program]);
  const handoverPath = join(t.home, 'handover', 'lead.md');
  symlinkSync(t.legacyRoster, join(t.home, 'handover', 'outside.md'));
  unlinkSync(t.legacyRoster);
  unlinkSync(join(t.program, 'handover', 'lead.md'));
  const backupDir = join(t.home, 'backup');
  const day = '2026-12-10';
  expect(
    backup({
      source: t.program,
      backupDir,
      factoryHome: t.home,
      day,
      out: () => {},
    }),
  ).toMatchObject({
    kind: 'done',
    factory: {
      copied: expect.arrayContaining([
        'seat-state.json',
        'roster.md',
        'handover',
      ]),
    },
  });
  const snapshot = join(backupDir, 'factory', day);
  expect(lstatSync(join(snapshot, 'handover')).mode & 0o777).toBe(0o700);
  for (const file of ['seat-state.json', 'roster.md', 'handover/lead.md']) {
    const copy = lstatSync(join(snapshot, file));
    expect(copy.isFile()).toBe(true);
    expect(copy.mode & 0o777).toBe(0o600);
    expect(copy.ino).not.toBe(lstatSync(join(t.home, file)).ino);
  }
  expect(readdirSync(join(snapshot, 'handover'))).not.toContain('outside.md');
  writeFileSync(handoverPath, 'Changed after backup\n');
  const restored = join(t.root, 'restored');
  cpSync(snapshot, restored, { recursive: true });
  expect(readRoster(rosterPath(restored))?.lead).toBe(LEAD);
  expect(readStoppedRoles(restored)).toEqual(new Set(['g5', 'reviewer']));
  expect(readFileSync(join(restored, 'handover', 'lead.md'), 'utf8')).toBe(
    'Current task\n## History\n',
  );
});

test('a project can seat its own lead while a sibling lead is live', () => {
  const t = setup();
  t.command(['import', t.program]);
  const sibling: PaseoAgent = {
    ...t.listing('lead', G5_NEXT),
    labels: { team: 'other-project', role: 'lead' },
  };
  const local = t.listing('lead', G6);
  t.agents.push(sibling, local);
  expect(() => t.command(['assign', 'lead', sibling.id])).toThrow(
    'not live under that team role',
  );
  expect(readRoster(rosterPath(t.home))?.lead).toBe(LEAD);
  expect(t.command(['assign', 'lead', local.id])).toBe(0);
  expect(readRoster(rosterPath(t.home))?.lead).toBe(local.id);

  const foreignReviewer: PaseoAgent = {
    ...t.listing('reviewer', G5_NEXT),
    labels: { team: 'other-project', role: 'reviewer' },
  };
  expect(() =>
    assignRoster(t.home, 'qualityReviewer', G5_NEXT, [foreignReviewer]),
  ).toThrow('not live under that team role');
});

test('a project with no roster yet gets one when its Lead is assigned', () => {
  const t = setup();
  expect(existsSync(rosterPath(t.home))).toBe(false);
  expect(t.command(['assign', 'lead', LEAD])).toBe(0);
  expect(readRoster(rosterPath(t.home))?.lead).toBe(LEAD);
  // Only a Lead starts a roster: a reviewer assignment still needs one.
  const fresh = setup();
  fresh.agents.push(fresh.listing('reviewer', G5_NEXT));
  expect(() => fresh.command(['assign', 'reviewer', G5_NEXT])).toThrow();
  expect(existsSync(rosterPath(fresh.home))).toBe(false);
});

test('crewmill seat init initializes empty seat state without a legacy program and never overwrites existing state', () => {
  const t = setup();
  expect(readSeatState(t.home)).toBeNull();
  expect(t.command(['init', 'extra'])).toBe(2);
  expect(readSeatState(t.home)).toBeNull();
  expect(
    t.command(['init'], {
      FACTORY_AGENT_ROLE: 'frontend-b',
      PASEO_AGENT_ID: LIVE_REPLACEMENT,
    }),
  ).toBe(2);
  expect(readSeatState(t.home)).toBeNull();

  expect(t.command(['init'])).toBe(0);
  expect(t.out.at(-1)).toBe('initialized private factory seat state');
  expect(readSeatState(t.home)).toEqual({ version: 1, decisions: [] });
  expect(lstatSync(join(t.home, 'seat-state.json')).mode & 0o777).toBe(0o600);
  expect(lstatSync(join(t.home, 'handover')).mode & 0o777).toBe(0o700);

  // Stop decisions work once initialized, and repeating init preserves them.
  expect(t.command(['stop', 'g5', '--reason', 'paused for setup'])).toBe(0);
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g5', 'reviewer']));
  expect(t.command(['init'])).toBe(0);
  expect(t.out.at(-1)).toBe(
    'private factory seat state is already initialized',
  );
  expect(readStoppedRoles(t.home)).toEqual(new Set(['g5', 'reviewer']));

  // Corrupt existing seat state is never overwritten.
  writeFileSync(join(t.home, 'seat-state.json'), '{not-json');
  expect(() => t.command(['init'])).toThrow();
  expect(readFileSync(join(t.home, 'seat-state.json'), 'utf8')).toBe(
    '{not-json',
  );
});

test('crewmill seat init allows the current lead from folded state and refuses a symlinked handover directory', () => {
  const t = setup();
  record(
    t.paths,
    () => ({
      by: 'collector:paseo',
      op: 'set',
      subject: 'agent:lead',
      state: 'idle',
      fields: { agent: LEAD },
    }),
    { now: () => NOW },
  );
  expect(
    t.command(['init'], { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: G5 }),
  ).toBe(2);
  expect(
    t.command(['init'], { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: LEAD }),
  ).toBe(0);
  expect(readSeatState(t.home)).toEqual({ version: 1, decisions: [] });

  const linked = setup();
  symlinkSync(join(linked.root, 'outside'), join(linked.home, 'handover'));
  expect(() => linked.command(['init'])).toThrow(
    'the private handover path must be a real directory',
  );
  expect(readSeatState(linked.home)).toBeNull();
});

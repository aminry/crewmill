// G5 on #56: a builder role added to some of the lists that name builders and
// not to others was half-added. Every such list is now derived from
// project.ts. Here the table holds one more builder than the real one, as a
// new row would, and every list, the roster and the paths that route work and
// notices must take it up with no other change.
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { BUILDER_SEATS, BUILDERS, PROJECT, SEATS } from '../project.ts';
import { withSecondSeats } from '../project-roles.ts';
import { TASK_LABEL } from '../claims.ts';
import { rosterRoles } from '../collectors/roster.ts';
import { legacyStops } from '../seat-migration.ts';
import { appendLines, factoryPaths } from '../log.ts';
import { entriesOf } from '../capacity.ts';
import { parseRoster, readRoster, type Roster } from '../product.ts';
import {
  NOTICE_ROLES,
  ROUTES,
  BUILDERS as RECYCLE_BUILDERS,
} from '../recycle.ts';
import { buildRoster, KEY, rewrite, BEGIN, END, ROW } from '../roster.ts';
import { parseWriter, ROLES } from '../schema.ts';
import { BUILDER_ROLES, ROLE_LABEL, ROLE_NAMES } from '../send.ts';
import { run } from '../task-main.ts';
import { notifyRoutes, ownerRolesOf } from '../watch-notify.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { writeFileSync } from 'node:fs';
import { defaultProjectYaml } from './project-fixture.ts';

// A builder whose roster row the product's notifier does not know: only
// product.ts reads it.
const { ADDED } = vi.hoisted(() => ({
  ADDED: {
    role: 'test-builder',
    row: 'Test builder',
    key: 'testBuilder',
    label: 'test-builder',
  },
}));
vi.mock('../project.ts', async (original) => {
  const real = await original<typeof import('../project.ts')>();
  const { withSecondSeats } = await import('../project-roles.ts');
  const SEATS = [...real.SEATS, ADDED];
  return {
    ...real,
    SEATS,
    BUILDER_SEATS: withSecondSeats(SEATS),
    PROJECT_CONFIG: { ...real.PROJECT_CONFIG, builderSeats: SEATS },
    ...real.projectRoles(SEATS),
  };
});

const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const ADDED_ID = '4227380e-07a2-4424-89bf-f1c9fbb45df8';
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const table = (...rows: string[]) =>
  [
    '## Roster',
    '| Role | Agent ID | Model |',
    '| --- | --- | --- |',
    `| Lead | ${LEAD} | Claude |`,
    ...rows,
    '',
  ].join('\n');
const everyRow = BUILDER_SEATS.map(
  (seat, n) => `| ${seat.row} | ${id(n)} | Claude Sonnet 5.5 |`,
);
const addedRow = `| ${ADDED.row} | ${ADDED_ID} | Claude |`;
const keyOf = (roster: Roster | null, key: string) =>
  (roster as Record<string, string> | null)?.[key];

test('the real table preserves every configured builder role, row, key and label', async () => {
  const real =
    await vi.importActual<typeof import('../project.ts')>('../project.ts');
  const config: unknown = parse(defaultProjectYaml());
  expect(config).toHaveProperty('builderSeats', real.SEATS);
  expect(SEATS).toEqual([...real.SEATS, ADDED]);
  expect(SEATS.at(-1)).toBe(ADDED);
  expect(BUILDER_SEATS).toEqual(withSecondSeats(SEATS));
});

describe('every list of builders holds every builder, the added one too', () => {
  test.each(BUILDER_SEATS.map((seat, n) => [seat.role, seat, n] as const))(
    '%s',
    (role, seat, n) => {
      expect(RECYCLE_BUILDERS).toContain(role);
      expect(ROLES).toContain(role);
      expect(parseWriter(`${role}:4227380e`)).toEqual({ type: 'agent', role });
      expect(TASK_LABEL[role]).toBe(seat.label);
      expect(NOTICE_ROLES[role]).toBe(role);
      // A second session runs on its seat's routes.
      expect(entriesOf(role, ROUTES).length).toBeGreaterThan(0);
      expect(ROW[role]).toBe(seat.row);
      expect(KEY[role]).toBe(seat.key);
      expect(ROLE_NAMES[role]).toBe(seat.key);
      expect(ROLE_LABEL[seat.key as keyof typeof ROLE_LABEL]).toBe(role);
      expect(BUILDER_ROLES.has(seat.key as keyof typeof ROLE_LABEL)).toBe(true);
      // The roster reads its row and the collectors name its ID by its role.
      // An old Stopped line does not affect a builder slot.
      const brief = table(...everyRow);
      const roster = parseRoster(brief);
      expect(keyOf(roster, seat.key)).toBe(id(n));
      expect(rosterRoles(roster).get(id(n))).toBe(role);
      expect(
        legacyStops(
          `${brief}\n- Stopped: ${seat.row} \`${id(n).slice(0, 8)}\`.\n`,
          '2026-12-10T12:00:00.000Z',
        ).map((decision) => ROLE_LABEL[decision.role]),
      ).toEqual([]);
    },
  );

  test('each seat has its own role, row and key', () => {
    for (const fact of ['role', 'row', 'key'] as const)
      expect(new Set(BUILDER_SEATS.map((seat) => seat[fact])).size).toBe(
        BUILDER_SEATS.length,
      );
    expect(BUILDERS).toEqual(BUILDER_SEATS.map((seat) => seat.role));
  });

  test('a team seat outside the pool is in none of them', () => {
    for (const role of ['alpha-lead', 'g5-alpha-2']) {
      expect(RECYCLE_BUILDERS).not.toContain(role);
      expect(parseWriter(`${role}:4227380e`)).toBe(
        `role "${role}" is not on the roster`,
      );
      for (const list of [TASK_LABEL, NOTICE_ROLES, ROUTES, ROW, ROLE_NAMES])
        expect(Object.hasOwn(list, role)).toBe(false);
    }
  });
});

describe("the roster's builder rows the product's notifier does not know", () => {
  test('are read beside the rows it knows', () => {
    expect(
      parseRoster(table(`| Backend A | ${id(2)} | Claude |`, addedRow)),
    ).toEqual({ lead: LEAD, backendA: id(2), [ADDED.key]: ADDED_ID });
  });

  test('keep its rules: listed twice or a malformed ID trusts nobody', () => {
    expect(parseRoster(table(addedRow, addedRow))).toBeNull();
    expect(
      parseRoster(table(`| ${ADDED.row} | 4227380e | Claude |`)),
    ).toBeNull();
  });

  test('count only in the roster table, matched exactly', () => {
    expect(
      parseRoster(
        `${table(`| ${ADDED.row}s | ${id(3)} | x |`)}\n## Other\n${addedRow}\n`,
      ),
    ).toEqual({ lead: LEAD });
  });

  test('a roster with no lead is still none', () => {
    expect(
      parseRoster(
        [
          '## Roster',
          '| Role | Agent ID | Model |',
          '| --- | --- | --- |',
          addedRow,
        ].join('\n'),
      ),
    ).toBeNull();
  });

  test('crewmill roster writes the row, and the roster reads it back', () => {
    const built = buildRoster(
      [
        {
          id: ADDED_ID,
          name: `SHOP ${ADDED.role}`,
          provider: 'claude/claude-sonnet-5-5',
          status: 'idle',
          labels: { team: PROJECT.team, role: ADDED.role },
        },
      ],
      `| Lead | ${LEAD} | Claude |`,
    );
    expect(built.rows).toContain(
      `| ${ADDED.row} | ${ADDED_ID} | Claude Sonnet 5.5 |`,
    );
    const path = join(testTempDir('shop-builders-'), 'team-brief.md');
    writeFileSync(
      path,
      rewrite(
        `# Brief\n\n## Roster\n${BEGIN}\n| Old | x | y |\n${END}\n`,
        built.rows,
      ) as string,
    );
    expect(keyOf(readRoster(path), ADDED.key)).toBe(ADDED_ID);
  });
});

describe('the added builder is taken up end to end', () => {
  test('crewmill-task next claims an issue for it, through the entry point', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('crewmill-task-') });
    appendLines(paths, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-01T13:00:00Z',
        by: 'collector:test',
        op: 'set',
        subject: 'issue:900',
        state: 'open',
        fields: { task_role: 'backend' },
      }),
    ]);
    const out: string[] = [];
    const err: string[] = [];
    const code = run(['next'], {
      env: { FACTORY_AGENT_ROLE: ADDED.role, PASEO_AGENT_ID: ADDED_ID },
      runner: (command) => ({
        code: 0,
        // `next` reads the open pull requests (issue 4987): none.
        stdout: JSON.stringify(
          command === 'gh'
            ? []
            : [
                {
                  id: ADDED_ID,
                  labels: { team: PROJECT.team, role: ADDED.role, task: '900' },
                },
              ],
        ),
        stderr: '',
      }),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      paths,
      now: () => new Date('2026-12-01T14:00:00Z'),
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('issue:900');
  });

  test('its recycle, blocked and red train lines reach its session, not the lead', () => {
    const state = {
      subjects: {
        'pr:2716': { role: ADDED.role, fields: {} },
        'pr:2717': { role: null, fields: { owner_role: ADDED.role } },
        'train:500': { fields: { members: [2716] } },
      },
    };
    const lines = [
      `ACTION recycle-due agent:${ADDED.role} tokens 310 id:${ADDED_ID.slice(0, 8)}`,
      'ACTION pr-blocked pr:2717 blocked 2',
      'ACTION train-red train:500 run:46781108542 1 jobs:Unit_tests',
    ];
    const dir = testTempDir('shop-notify-');
    const sends: string[][] = [];
    const sent = notifyRoutes(lines, {
      run: (_command, args) => {
        if (args[0] === 'ls')
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              { id: LEAD, labels: { team: PROJECT.team } },
              {
                id: ADDED_ID,
                labels: { team: PROJECT.team, role: ADDED.role },
              },
            ]),
          };
        sends.push(args);
        return { code: 0, stdout: '', stderr: '' };
      },
      now: new Date('2026-12-02T00:00:00Z'),
      stateFile: join(dir, 'sent.json'),
      jobFile: join(dir, 'job.json'),
      behavior: 'queue',
      roster: parseRoster(table(addedRow)),
      ownerRoles: (subject) => ownerRolesOf(state, subject),
      out: () => {},
    });
    expect(sent).toEqual(lines);
    expect(sends.map((call) => call[1])).toEqual([ADDED_ID]);
    for (const line of lines) expect(sends[0]![2]).toContain(line);
  });
});

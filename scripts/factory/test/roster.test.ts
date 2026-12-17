import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { readRoster, readRosterWithTasks } from '../product.ts';
import { PROJECT, SEATS } from '../project.ts';
import { REVIEW_ROLLOUT, REVIEW_LABEL } from '../review-request.ts';
import { factoryPaths } from '../log.ts';
import { seatCommand } from '../seat-command.ts';
import { saveSeatState } from '../seat-state.ts';
import {
  BEGIN,
  buildRoster,
  END,
  leadRow,
  modelText,
  rewrite,
  rosterRefusalLines,
  run,
  type PaseoAgent,
} from '../roster.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const agent = (
  id: string,
  role: string,
  provider = 'claude/claude-sonnet-5-5',
  name = `SHOP ${role} (Claude)`,
  status = 'idle',
  team = PROJECT.team,
): PaseoAgent => ({ id, name, provider, status, labels: { team, role } });

const LEAD = '| Lead | db9944b3-7b3c-404d-b1b3-86c34cd21375 | Claude |';
const ID = (digit: string) =>
  `${digit.repeat(8)}-aaaa-4bbb-8ccc-${digit.repeat(12)}`;

const live = [
  agent(
    ID('1'),
    'release-manager',
    undefined,
    'SHOP release manager 4 (Claude)',
  ),
  agent(ID('2'), 'security', 'claude/claude-opus-5-5'),
  agent(ID('3'), 'reviewer', 'claude/claude-opus-5-5'),
  agent(ID('4'), 'backend-a'),
  agent(ID('5'), 'backend-b'),
  agent(ID('6'), 'frontend-a'),
  agent(ID('7'), 'frontend-b'),
  agent(ID('8'), 'realtime'),
  agent(ID('9'), 'platform'),
  agent(ID('a'), 'design'),
];

const brief = (table = '| Old | x | y |') =>
  `# Brief\n\nbefore\n\n## Roster (lead keeps this current)\n${BEGIN}\n${table}\n${END}\n\nafter\n`;

describe('the generated roster', () => {
  test('one row per role, the Lead row kept, the notifier reads every ID back', () => {
    const built = buildRoster(live, LEAD);
    expect(built.problems).toEqual([]);
    expect(built.warnings).toEqual([]);
    const text = rewrite(brief(), built.rows) as string;
    const dir = testTempDir('shop-roster-');
    const path = join(dir, 'roster.md');
    writeFileSync(path, text);
    expect(readRoster(path)).toMatchObject({
      lead: 'db9944b3-7b3c-404d-b1b3-86c34cd21375',
      releaseManager: ID('1'),
      securityReviewer: ID('2'),
      qualityReviewer: ID('3'),
      backendA: ID('4'),
      backendB: ID('5'),
      frontendA: ID('6'),
      frontendB: ID('7'),
      realtime: ID('8'),
      platform: ID('9'),
      design: ID('a'),
    });
    expect(text).toContain('| Release manager (RM 4) |');
    expect(text).toContain(
      '| G6 security reviewer | ' + ID('2') + ' | Claude Opus 5.5 |',
    );
  });

  test('a live builder slot displays its task and is still routable by role', () => {
    const running = live.map((one) =>
      one.labels?.role === 'backend-b'
        ? { ...one, labels: { ...one.labels, task: '3570' } }
        : one,
    );
    const built = buildRoster(running, LEAD);
    expect(built.rows).toContain(
      `| Backend B | ${ID('5')} | Claude Sonnet 5.5 (task #3570) |`,
    );
    const path = join(testTempDir('shop-roster-'), 'roster.md');
    writeFileSync(path, rewrite(brief(), built.rows) as string);
    expect(readRoster(path)?.backendB).toBe(ID('5'));
    // Only the slot with a task has one, and the task text is never read as an ID.
    expect(readRosterWithTasks(path)?.tasks).toEqual({ backendB: '3570' });
  });

  test('ignores retired sessions and historical rows when reading or building a roster', () => {
    const built = buildRoster(
      [...live, agent(ID('b'), 'ci-tests'), agent(ID('c'), 'dispatcher')],
      LEAD,
    );
    expect(built.problems).toEqual([]);
    expect(built.rows).toEqual(buildRoster(live, LEAD).rows);
    const path = join(testTempDir('roster-retired-'), 'roster.md');
    writeFileSync(
      path,
      [
        '## Roster',
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        ...built.rows,
        '| CI test optimizer | malformed | Claude |',
        '| Dispatcher | also retired | Claude |',
      ].join('\n'),
    );
    expect(readRoster(path)).toEqual(
      expect.objectContaining({ lead: LEAD.split('|')[2]?.trim() }),
    );
    expect(readRoster(path)).not.toHaveProperty('ciTests');
    expect(readRoster(path)).not.toHaveProperty('dispatcher');
  });

  test('two live agents for one role refuse, naming them', () => {
    const built = buildRoster([...live, agent(ID('b'), 'platform')], LEAD);
    expect(built.problems).toEqual([
      `role platform has 2 live agents (${ID('9').slice(0, 8)}, ${ID('b').slice(0, 8)}), none of them the brief's current one: archive the retired ones (an agent in error status counts as live)`,
    ]);
  });

  test("a revived old session never displaces the brief's current agent", () => {
    const built = buildRoster([...live, agent(ID('b'), 'platform')], LEAD, {
      platform: ID('9'),
    });
    expect(built.problems).toEqual([]);
    expect(built.warnings[0]).toContain("the brief's current agent is kept");
    expect(built.rows.join('\n')).toContain(ID('9'));
    expect(built.rows.join('\n')).not.toContain(ID('b'));
  });

  test('other teams and unlabelled agents are not counted', () => {
    const built = buildRoster(
      [
        ...live,
        agent(ID('c'), 'platform', undefined, 'other', 'idle', 'other-team'),
        { id: ID('d'), name: 'x', provider: 'claude/x', status: 'idle' },
      ],
      LEAD,
    );
    expect(built.problems).toEqual([]);
    expect(built.warnings).toEqual([]);
    expect(built.rows.join('\n')).not.toContain(ID('c'));
  });

  describe('a session Paseo closed is idle, not gone', () => {
    const closed = (id: string, role: string) =>
      agent(id, role, undefined, `SHOP ${role}`, 'closed');

    test('a role whose only sessions are closed still has its row', () => {
      const agents = live.map((one) =>
        ['backend-a', 'backend-b', 'design'].includes(one.labels!.role!)
          ? { ...one, status: 'closed' }
          : one,
      );
      const built = buildRoster(agents, LEAD);
      expect(built.problems).toEqual([]);
      expect(built.warnings).toEqual([]);
      const text = built.rows.join('\n');
      for (const [digit, title] of [
        ['4', 'Backend A'],
        ['5', 'Backend B'],
        ['a', 'Design'],
      ])
        expect(text).toContain(`| ${title} | ${ID(digit!)} |`);
    });

    test('with several closed sessions and none current, the newest (listed first) wins', () => {
      const built = buildRoster(
        [closed(ID('b'), 'design'), closed(ID('c'), 'design')],
        LEAD,
      );
      expect(built.problems).toEqual([]);
      expect(built.rows).toEqual([
        LEAD,
        // A second session with nobody in it has no row.
        ...SEATS.map(({ role, row }) =>
          role === 'design'
            ? `| ${row} | ${ID('b')} | Claude Sonnet 5.5 |`
            : `| ${row} (task slot) | - | - |`,
        ),
      ]);
    });

    test("the brief's current agent is kept over a newer closed one, with no warning for closed duplicates", () => {
      const built = buildRoster(
        [closed(ID('b'), 'design'), closed(ID('c'), 'design')],
        LEAD,
        { design: ID('c') },
      );
      expect(built.rows.join('\n')).toContain(ID('c'));
      expect(built.rows.join('\n')).not.toContain(ID('b'));
      expect(built.warnings.join('\n')).not.toContain('other live sessions');
    });

    test('with none current, the one awake session wins over closed ones; two awake still refuse', () => {
      // Paseo lists awake sessions before closed ones, whatever their age.
      const awakeFirst = buildRoster(
        [agent(ID('c'), 'design'), closed(ID('b'), 'design')],
        LEAD,
      );
      expect(awakeFirst.rows.join('\n')).toContain(ID('c'));
      expect(awakeFirst.rows.join('\n')).not.toContain(ID('b'));
      // The rule does not lean on the order of the list.
      const closedFirst = buildRoster(
        [closed(ID('b'), 'design'), agent(ID('c'), 'design')],
        LEAD,
      );
      expect(closedFirst.rows.join('\n')).toContain(ID('c'));
      const twoAwake = buildRoster(
        [
          agent(ID('b'), 'design'),
          agent(ID('c'), 'design'),
          closed(ID('d'), 'design'),
        ],
        LEAD,
      );
      expect(twoAwake.problems[0]).toContain('2 live agents');
    });

    test('a closed session with an unknown role label is not a problem', () => {
      const built = buildRoster([...live, closed(ID('b'), 'ghost')], LEAD);
      expect(built.problems).toEqual([]);
    });
  });

  test('a role label outside the roster is ignored with a warning, as is a missing role', () => {
    // Lead, 2026-12-04: a refusal here stopped every recycle's regeneration.
    const odd = buildRoster([...live, agent(ID('b'), 'ghost')], LEAD);
    expect(odd.problems).toEqual([]);
    expect(odd.warnings).toEqual([
      `agent ${ID('b').slice(0, 8)} has role label "ghost", which is not a roster role: ignored`,
    ]);
    // No row for it, and every other row as without it.
    expect(odd.rows).toEqual(buildRoster(live, LEAD).rows);
    const missing = buildRoster(
      live.filter((a) => a.labels?.role !== 'design'),
      LEAD,
    );
    expect(missing.problems).toEqual([]);
    expect(missing.warnings).toEqual([]);
    expect(missing.rows).toContain('| Design (task slot) | - | - |');
    const path = join(testTempDir('shop-roster-'), 'roster.md');
    writeFileSync(path, rewrite(brief(), missing.rows) as string);
    expect(readRoster(path)).toMatchObject({ backendA: ID('4') });
    expect(readRoster(path)?.design).toBeUndefined();
  });

  test('the lead session carries role=lead and is skipped, not refused; parents do not matter', () => {
    // The lead's session has the label and a parent of its own (the RM 8 report, 2026-12-02).
    const lead: PaseoAgent = {
      ...agent('9cf01db2-b5de-49f5-8044-3d6fb5e0b665', 'lead'),
      labels: {
        team: PROJECT.team,
        role: 'lead',
        'paseo.parent-agent-id': 'db9944b3-7b3c-404d-b1b3-86c34cd21375',
      },
    };
    // A top-level session has no parent labels at all; a child has them.
    const topLevel = agent(ID('9'), 'platform');
    const child: PaseoAgent = {
      ...agent(ID('8'), 'realtime'),
      labels: {
        team: PROJECT.team,
        role: 'realtime',
        'paseo.parent-server-id': 'srv_x',
        'paseo.parent-agent-id': '9cf01db2-b5de-49f5-8044-3d6fb5e0b665',
      },
    };
    const others = live.filter(
      (a) => a.labels?.role !== 'platform' && a.labels?.role !== 'realtime',
    );
    const built = buildRoster([lead, ...others, topLevel, child], LEAD);
    expect(built.problems).toEqual([]);
    expect(built.warnings).toEqual([]);
    const text = built.rows.join('\n');
    expect(text).toContain(ID('9'));
    expect(text).toContain(ID('8'));
    // The lead row stays the one fixed row: the session is not added as a second one.
    expect(text).not.toContain('9cf01db2');
    expect(built.rows.filter((row) => row.startsWith('| Lead'))).toEqual([
      LEAD,
    ]);
  });

  test('only the marked block changes, and no markers refuses', () => {
    const built = buildRoster(live, LEAD);
    const text = rewrite(brief(), built.rows) as string;
    expect(
      text.startsWith(
        '# Brief\n\nbefore\n\n## Roster (lead keeps this current)\n' + BEGIN,
      ),
    ).toBe(true);
    expect(text.endsWith(END + '\n\nafter\n')).toBe(true);
    expect(rewrite('# Brief\n| Lead | x | y |\n', built.rows)).toEqual({
      problem: expect.stringContaining('no <!-- roster:begin -->'),
    });
  });

  test('models read the way the brief writes them', () => {
    expect(modelText('claude/claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
    expect(modelText('claude/claude-opus-5-5')).toBe('Claude Opus 5.5');
    expect(modelText('codex/gpt-6.2-sol')).toBe('Codex gpt-6.2-sol');
    expect(modelText('antigravity/gemini-4-neon')).toBe(
      'Antigravity gemini-4-neon',
    );
  });

  test('a seat started on another provider shows that provider and model (issue 3403)', () => {
    const built = buildRoster(
      [
        ...live.filter(
          (one) => !['security', 'backend-a'].includes(one.labels!.role!),
        ),
        agent(ID('2'), 'security', 'antigravity/gemini-4-neon'),
        agent(ID('4'), 'backend-a', 'codex/gpt-6.2-sol'),
      ],
      LEAD,
    );
    expect(built.problems).toEqual([]);
    expect(built.rows).toContain(
      `| G6 security reviewer | ${ID('2')} | Antigravity gemini-4-neon |`,
    );
    expect(built.rows).toContain(
      `| Backend A | ${ID('4')} | Codex gpt-6.2-sol |`,
    );
  });
});

describe('crewmill roster', () => {
  const setup = (table?: string) => {
    const dir = testTempDir('shop-roster-');
    const path = join(dir, 'roster.md');
    // The gate roles are already in the brief (the lead's), a builder is stale.
    writeFileSync(
      path,
      brief(
        table ??
          [
            '| Role | Agent ID | Model |',
            '| --- | --- | --- |',
            LEAD,
            `| Release manager (RM 4) | ${ID('1')} | Claude Sonnet 5.5 |`,
            `| G6 security reviewer | ${ID('2')} | Claude Opus 5.5 |`,
            `| G5 reviewer | ${ID('3')} | Claude Opus 5.5 |`,
            `| Platform | ${ID('f')} | Claude Sonnet 5.5 |`,
          ].join('\n'),
      ),
    );
    const out: string[] = [];
    return { path, out, log: (line: string) => out.push(line) };
  };

  test('prints what would change and writes nothing without --write', () => {
    const t = setup();
    const before = readFileSync(t.path, 'utf8');
    expect(run(live, { write: false, path: t.path }, t.log)).toBe(0);
    expect(readFileSync(t.path, 'utf8')).toBe(before);
    expect(t.out[0]).toContain('would change');
  });

  test('--write rewrites it, and a second run says it is current', () => {
    const t = setup();
    expect(run(live, { write: true, path: t.path }, t.log)).toBe(0);
    expect(readFileSync(t.path, 'utf8')).toContain(ID('9'));
    expect(run(live, { write: true, path: t.path }, t.log)).toBe(0);
    expect(t.out.at(-1)).toBe('the roster is current');
  });

  test('a builder-only change is written', () => {
    const t = setup();
    const code = run(live, { write: true, path: t.path }, t.log);
    expect(code).toBe(0);
    const text = readFileSync(t.path, 'utf8');
    expect(text).toContain(ID('9'));
    expect(text).not.toContain(ID('f'));
  });

  test.each([
    ['a new reviewer ID', 'reviewer'],
    ['a new security reviewer ID', 'security'],
    ['a new release manager ID', 'release-manager'],
  ])(
    '%s changes nothing in the brief, proposes it beside it, exits 1',
    (_, label) => {
      const t = setup();
      const before = readFileSync(t.path, 'utf8');
      const moved = live.map((one) =>
        one.labels?.role === label ? { ...one, id: ID('e') } : one,
      );
      expect(run(moved, { write: true, path: t.path }, t.log)).toBe(1);
      expect(readFileSync(t.path, 'utf8')).toBe(before);
      const proposal = readFileSync(
        join(t.path, '..', 'roster.generated.md'),
        'utf8',
      );
      expect(proposal).toContain(ID('e'));
      expect(t.out.join('\n')).toContain(label);
    },
  );

  test('a gate role with no live agent is a move too: the brief keeps its row, nothing is written', () => {
    const t = setup();
    const before = readFileSync(t.path, 'utf8');
    const agents = live.filter((one) => one.labels?.role !== 'reviewer');
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(1);
    expect(readFileSync(t.path, 'utf8')).toBe(before);
    expect(t.out.join('\n')).toContain('reviewer would change');
  });

  test('before rollout, stopped reviewer rows still require explicit reassignment', () => {
    const t = setup();
    const root = join(t.path, '..');
    const before = readFileSync(t.path, 'utf8');
    const at = '2026-12-12T14:40:00.000Z';
    saveSeatState(root, [
      { role: 'qualityReviewer', action: 'stop', at, reason: 'review cutover' },
      {
        role: 'securityReviewer',
        action: 'stop',
        at,
        reason: 'review cutover',
      },
    ]);
    const agents = live.filter(
      (one) =>
        one.labels?.role !== 'reviewer' && one.labels?.role !== 'security',
    );

    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(1);
    expect(t.out.at(-1)).toBe(
      'REFUSED: security, reviewer would change its assigned session; use crewmill seat assign.',
    );
    expect(readFileSync(t.path, 'utf8')).toBe(before);
  });

  test('rollout and seat stops let the write remove retired gate rows and refresh builder routing', () => {
    const t = setup();
    const root = join(t.path, '..');
    const paths = factoryPaths({ FACTORY_HOME: root });
    const now = new Date('2026-12-12T14:40:00Z');
    const unusedRunner = () => {
      throw new Error('seat stop does not call Paseo');
    };
    saveSeatState(root, []);
    const stop = (role: string) =>
      seatCommand(
        paths,
        ['stop', role, '--reason', 'review cutover'],
        {},
        unusedRunner,
        now,
        t.log,
      );
    expect(stop('g5')).toBe(0);
    const fresh = agent(ID('b'), 'reviewer');
    fresh.labels![REVIEW_LABEL] = ID('c');
    const agents = [
      ...live.filter(
        (one) =>
          one.labels?.role !== 'reviewer' && one.labels?.role !== 'security',
      ),
      fresh,
    ];
    const before = readFileSync(t.path, 'utf8');
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(1);
    expect(readFileSync(t.path, 'utf8')).toBe(before);
    expect(t.out.at(-1)).toBe(
      'REFUSED: security, reviewer would change its assigned session; use crewmill seat assign.',
    );
    writeFileSync(join(root, REVIEW_ROLLOUT), '');
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(1);
    expect(readFileSync(t.path, 'utf8')).toBe(before);
    expect(t.out.at(-1)).toBe(
      'REFUSED: security would change its assigned session; use crewmill seat assign.',
    );

    expect(stop('g6')).toBe(0);
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(0);
    const roster = readRoster(t.path);
    expect(roster).toMatchObject({
      lead: LEAD.split('|')[2]?.trim(),
      platform: ID('9'),
      releaseManager: ID('1'),
    });
    expect(roster).not.toHaveProperty('qualityReviewer');
    expect(roster).not.toHaveProperty('securityReviewer');

    // A lingering standing G5 session must never reenter the stopped seat.
    const withStanding = [
      ...agents,
      agent(ID('3'), 'reviewer', 'claude/claude-opus-5-5'),
    ];
    expect(run(withStanding, { write: true, path: t.path }, t.log)).toBe(0);
    expect(t.out.at(-1)).toBe('the roster is current');
  });

  test('a roster write refusal alerts after one watch interval and clears on success', () => {
    const t = setup();
    const root = join(t.path, '..');
    const unassigned = live.filter((one) => one.labels?.role !== 'security');
    const at = (min: number) => new Date(`2026-12-12T14:0${min}:00Z`);
    const roster = (agents: PaseoAgent[], min: number, write = true) =>
      run(agents, { write, path: t.path, now: at(min) }, t.log);

    expect(roster(unassigned, 0, false)).toBe(1);
    expect(rosterRefusalLines(root, at(3))).toEqual([]);
    expect(roster(unassigned, 0)).toBe(1);
    expect(roster(unassigned, 1)).toBe(1);
    expect(rosterRefusalLines(root, at(2))).toEqual([]);
    expect(rosterRefusalLines(root, at(3))).toEqual([
      'ACTION roster-refused roster:factory stale 3',
    ]);
    expect(roster(live, 3, false)).toBe(0);
    expect(rosterRefusalLines(root, at(3))).toHaveLength(1);
    expect(roster(live, 4)).toBe(0);
    expect(rosterRefusalLines(root, at(7))).toEqual([]);
    expect(roster(unassigned, 7)).toBe(1);
    expect(rosterRefusalLines(root, at(8))).toEqual([]);
  });

  test('a closed current reviewer stays the row when another agent carries the label: the warning says to archive the other', () => {
    const t = setup();
    const agents = live.map((one) =>
      one.labels?.role === 'reviewer' ? { ...one, status: 'closed' } : one,
    );
    agents.unshift(agent(ID('e'), 'reviewer', 'claude/claude-opus-5-5'));
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(0);
    const text = readFileSync(t.path, 'utf8');
    expect(text).toContain(`| G5 reviewer | ${ID('3')} |`);
    expect(text).not.toContain(ID('e'));
    expect(t.out.join('\n')).toContain('archive the others');
  });

  test.each([
    ['a pipe', 'claude/claude-opus-5-5|x'],
    ['a newline', 'claude/claude-opus-5-5\n| G6 security reviewer | 0 | x |'],
    ['no vendor', 'claude-opus-5-5'],
  ])('a provider with %s refuses', (_, provider) => {
    const t = setup();
    const before = readFileSync(t.path, 'utf8');
    const agents = live.map((one) =>
      one.labels?.role === 'platform' ? { ...one, provider } : one,
    );
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(1);
    expect(readFileSync(t.path, 'utf8')).toBe(before);
  });

  test('an ID that is not a UUID refuses', () => {
    const t = setup();
    const agents = live.map((one) =>
      one.labels?.role === 'platform' ? { ...one, id: 'x|y' } : one,
    );
    expect(run(agents, { write: true, path: t.path }, t.log)).toBe(1);
  });

  test('a duplicate role changes nothing and exits 1', () => {
    const t = setup();
    const before = readFileSync(t.path, 'utf8');
    expect(
      run(
        [...live, agent(ID('b'), 'platform')],
        { write: true, path: t.path },
        t.log,
      ),
    ).toBe(1);
    expect(readFileSync(t.path, 'utf8')).toBe(before);
  });

  test('a brief with no Lead row refuses', () => {
    const t = setup('| Old | x | y |');
    expect(run(live, { write: true, path: t.path }, t.log)).toBe(1);
    expect(leadRow(readFileSync(t.path, 'utf8'))).toBeUndefined();
  });
});

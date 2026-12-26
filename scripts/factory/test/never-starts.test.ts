// An open issue could sit in the backlog forever with no session able to
// start it, and nothing said so (issue 131): a plan task the factory already
// counted as done, a missing label, a dependency that closed without landing.
// Each one only showed when someone noticed the issue never moved.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BUILDER_SEATS } from '../builders.ts';
import { candidates, claimProblem, DONE_OPEN_GRACE_MS } from '../claims.ts';
import { emptyState, type FactoryState, type SubjectState } from '../fold.ts';
import { TASK_PROJECT } from '../project.ts';
import { watchLines } from '../resets/watch.ts';
import { statusLines } from '../status.ts';
import { neverStarts } from '../task-runner.ts';

// `task.startWaves` and `task.capabilities` as getters, so a test can set them.
vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    TASK_PROJECT: {
      ...actual.TASK_PROJECT,
      get startWaves() {
        return actual.TASK_PROJECT.startWaves;
      },
      get capabilities() {
        return actual.TASK_PROJECT.capabilities;
      },
    },
  };
});

const NOW = new Date('2026-12-13T03:00:00Z');
const ISO = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();

function make(
  key: string,
  state: string,
  fields: Record<string, unknown> = {},
  extra: Partial<SubjectState> = {},
): [string, SubjectState] {
  const [kind, id] = key.split(':') as [SubjectState['kind'], string];
  return [
    key,
    {
      kind,
      id: id!,
      title: `Title of ${key}`,
      state,
      since: ISO(600),
      updated: ISO(600),
      sha: null,
      role: null,
      eta: null,
      eta_by: null,
      fields,
      links: [],
      notes: 0,
      ...extra,
    },
  ];
}

const world = (...entries: [string, SubjectState][]): FactoryState => {
  const state = emptyState();
  state.subjects = Object.fromEntries(entries);
  return state;
};

const issue = (
  id: number,
  fields: Record<string, unknown> = {},
  extra: Partial<SubjectState> = {},
) =>
  make(
    `issue:${id}`,
    'open',
    { backlog: true, wave: 'factory', task_role: 'backend', ...fields },
    extra,
  );

const landed = (id: number, fields: Record<string, unknown>, minutes: number) =>
  make(
    `pr:${id}`,
    'landed',
    { landed_at: ISO(minutes), ...fields },
    { since: ISO(minutes) },
  );

const listed = (state: FactoryState) =>
  neverStarts(state, NOW).map(({ issue: one, problem }) => [
    one.id,
    problem.cause,
    problem.why,
  ]);

/** Whether some builder slot is offered the issue: what dispatch starts from. */
const offered = (state: FactoryState, id: string) =>
  BUILDER_SEATS.some(({ role }) =>
    candidates(state, role, NOW).some((one) => one.id === id),
  );

const report = (state: FactoryState) =>
  statusLines({
    state,
    now: NOW,
    watch: [],
    capacity: [],
    cost: null,
    costAt: null,
    factoryMerge: null,
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('open issues dispatch never starts', () => {
  test('an issue whose plan task counts as done, or that a landing fixed, while it stays open is listed with why', () => {
    const state = world(
      issue(4101, { plan_id: '2a-E1-01' }),
      make('task:2a-E1-01', 'done', {}, { since: ISO(120) }),
      issue(4102),
      landed(900, { fixedIssues: [4102] }, 120),
      issue(4103, { plan_id: '2a-E1-02' }),
      landed(901, { refs: ['task:2a-E1-02'] }, 90),
    );
    expect(listed(state)).toEqual([
      [
        '4101',
        'done',
        'its plan task 2a-E1-01 counts as done, but it is still open',
      ],
      ['4102', 'done', 'landed PR #900 completes it, but it is still open'],
      ['4103', 'done', 'landed PR #901 completes it, but it is still open'],
    ]);
    for (const id of ['4101', '4102', '4103'])
      expect(offered(state, id)).toBe(false);
  });

  test('a landing the merge job is still closing the issue for is not listed yet', () => {
    const fresh = DONE_OPEN_GRACE_MS / 60_000 - 1;
    const state = world(
      issue(4102),
      landed(900, { fixedIssues: [4102] }, fresh),
      issue(4101, { plan_id: '2a-E1-01' }),
      make('task:2a-E1-01', 'done', {}, { since: ISO(fresh) }),
    );
    expect(listed(state)).toEqual([]);
    // The same issue, past the grace, is listed.
    expect(
      neverStarts(state, new Date(NOW.getTime() + 2 * 60_000)).map(
        ({ issue: one }) => one.id,
      ),
    ).toEqual(['4101', '4102']);
  });

  test('a landing that left an issue open is listed as done whatever its role label says', () => {
    const state = world(
      issue(4104, { task_role: 'ci-tests' }),
      landed(902, { fixedIssues: [4104] }, 120),
    );
    expect(listed(state)).toEqual([
      ['4104', 'done', 'landed PR #902 completes it, but it is still open'],
    ]);
  });

  test('a bundle problem and a bundle member left open after its landing are listed on the bundle', () => {
    const bundle = (id: number, total: number) =>
      issue(id, { bundle: true, bundle_total: total, bundle_closed: 0 });
    const member = (id: number, parent: number) =>
      issue(id, { issue_parent: String(parent) });
    const state = world(
      // GitHub counts three members, the state holds two.
      bundle(4160, 3),
      member(4161, 4160),
      member(4162, 4160),
      // A member a landing completed two hours ago, still open.
      bundle(4170, 2),
      member(4171, 4170),
      member(4172, 4170),
      landed(903, { fixedIssues: [4171] }, 120),
      // The same, landed a minute ago: the merge job is still closing it.
      bundle(4175, 2),
      member(4176, 4175),
      member(4177, 4175),
      landed(904, { fixedIssues: [4176] }, 1),
    );
    expect(listed(state)).toEqual([
      ['4160', 'bundle', 'GitHub membership is incomplete'],
      [
        '4170',
        'bundle',
        'member #4171 counts as done by landed PR #903 but is still open',
      ],
    ]);
    for (const id of ['4160', '4161', '4170', '4171', '4175'])
      expect(offered(state, id)).toBe(false);
  });

  test('an open member of a bundle closed as completed is listed', () => {
    const state = world(
      make('issue:4180', 'closed', {
        backlog: true,
        bundle: true,
        bundle_total: 2,
        bundle_closed: 1,
        wave: 'factory',
        task_role: 'backend',
        issue_closed_as: 'completed',
        issue_closed_at: ISO(120),
      }),
      issue(4181, { issue_parent: '4180' }),
    );
    expect(listed(state)).toEqual([
      [
        '4181',
        'bundle',
        'its bundle #4180 closed as completed while it is still open',
      ],
    ]);
    expect(offered(state, '4181')).toBe(false);
  });

  test('an issue no single builder slot can take is listed as slot', () => {
    // Each capability is held by a slot, but no slot holds both.
    vi.spyOn(TASK_PROJECT, 'capabilities', 'get').mockReturnValue([
      { name: 'cap-one', label: 'needs:one', slots: ['platform'] },
      { name: 'cap-two', label: 'needs:two', slots: ['design'] },
    ]);
    const state = world(
      issue(4190, { required_capabilities: ['cap-one', 'cap-two'] }),
      issue(4191, { required_capabilities: ['cap-one'] }),
    );
    expect(listed(state)).toEqual([
      [
        '4190',
        'slot',
        'no builder slot can take it now (its role, area or a capability it needs)',
      ],
    ]);
    expect(offered(state, '4190')).toBe(false);
    expect(offered(state, '4191')).toBe(true);
  });

  test('a missing builder role label is listed; a report-only role and a goal are not', () => {
    const state = world(
      issue(4110, { task_role: null }),
      issue(4111, { task_role: 'lead' }),
      issue(4112, { task_role: null, goal: true }),
      // A bug or a flake is anyone's to take.
      issue(4113, { task_role: null, bug: true }),
    );
    expect(listed(state)).toEqual([
      ['4110', 'no-role', 'it has no builder role label'],
    ]);
    expect(offered(state, '4110')).toBe(false);
    expect(offered(state, '4113')).toBe(true);
  });

  test('with start waves set, a missing wave label is listed and a held wave is not', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue(['factory']);
    const state = world(
      issue(4120, { wave: null }),
      issue(4121, { wave: 'alpha' }),
      issue(4122),
    );
    expect(listed(state)).toEqual([
      [
        '4120',
        'no-wave',
        'it has no wave label, and task.startWaves starts only the waves it lists',
      ],
    ]);
  });

  test('a dependency that can no longer end is listed; one still open is a wait', () => {
    const state = world(
      // A plan task the plan does not have.
      issue(4130, { depends_on: ['2a-E9-01'] }),
      // A plan task whose issue closed with the task not done.
      issue(4131, { depends_on: ['2a-E1-03'] }),
      make('task:2a-E1-03', 'todo'),
      make('issue:4000', 'closed', { backlog: true, plan_id: '2a-E1-03' }),
      // An issue it waits for, closed as not planned.
      issue(4132, { waiting_for_issues: ['4001'] }),
      make('issue:4001', 'closed', { backlog: null }),
      // Open dependencies: these end by themselves.
      issue(4133, { depends_on: ['2a-E1-04'] }),
      make('task:2a-E1-04', 'todo'),
      issue(4004, { plan_id: '2a-E1-04' }),
      issue(4134, { waiting_for_issues: ['4004'] }),
    );
    expect(listed(state)).toEqual([
      [
        '4130',
        'depends',
        'its plan dependencies cannot finish: 2a-E9-01 is not in the plan',
      ],
      [
        '4131',
        'depends',
        'its plan dependencies cannot finish: 2a-E1-03 is not done and its issue #4000 is closed',
      ],
      [
        '4132',
        'waits',
        'issue 4132 waits for #4001, and #4001 closed without completing',
      ],
    ]);
    for (const id of ['4130', '4131', '4132', '4133', '4134'])
      expect(offered(state, id)).toBe(false);
    expect(offered(state, '4004')).toBe(true);
  });

  test('an issue held on purpose, claimed or under way is not listed, whatever else it lacks', () => {
    const lacking = { task_role: null };
    const state = world(
      issue(4140, { ...lacking, blocked_label: true }),
      issue(4141, { ...lacking, deferred_label: 'after-2b' }),
      issue(4142, { ...lacking, desk_label_owned: true }),
      // A lead handoff the desk recorded.
      issue(4143, { ...lacking, desk_handoff: 'handed to the lead' }),
      // An open owner ask.
      issue(4144, lacking),
      make('ask:a1', 'open', { for: 'owner' }, { links: ['issue:4144'] }),
      // Claimed, and named by an open pull request.
      issue(4145, {
        ...lacking,
        claimed_by: 'backend-a:7f2e776f',
        claim_until: new Date(NOW.getTime() + 3_600_000).toISOString(),
      }),
      issue(4146, lacking),
      make('pr:950', 'draft', {
        refs: ['issue:4146'],
        owner: '7f2e776f-0000-4000-8000-000000000000',
        owner_role: 'backend-a',
        branch: 'backend-a/issue-4146-x',
      }),
      // A builder's dependency wait.
      issue(4147, {
        ...lacking,
        waiting_role: 'backend-a',
        waiting_on: 'issue:4300',
      }),
    );
    expect(listed(state)).toEqual([]);
    // Each is a known state to the one check dispatch makes.
    for (const id of [4140, 4141, 4142, 4143, 4144, 4145, 4146, 4147])
      expect(claimProblem(state, state.subjects[`issue:${id}`]!, NOW)).toBe(
        'known',
      );
  });

  test('a priority issue is the urgent list’s and an unserved role the no-seat line’s, not listed again', () => {
    const state = world(
      issue(4150, { task_role: null, main_red: true }),
      issue(4151, { task_role: 'ci-tests' }),
    );
    expect(listed(state)).toEqual([]);
  });

  test('status lists them under "Dispatch never starts", and says none when there are none', () => {
    const state = world(
      issue(4110, { task_role: null }),
      issue(4102),
      landed(900, { fixedIssues: [4102] }, 120),
      issue(4122),
    );
    const lines = report(state);
    const at = lines.indexOf('Dispatch never starts: 2');
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 3)).toEqual([
      '  #4102: landed PR #900 completes it, but it is still open (Title of issue:4102)',
      '  #4110: it has no builder role label (Title of issue:4110)',
    ]);
    expect(report(emptyState())).toContain('Dispatch never starts: none');
  });

  test('the watch says each one with the issue number and a fixed cause only', () => {
    const state = world(
      issue(4110, { task_role: null }),
      issue(4130, { depends_on: ['2a-E9-01'] }),
      issue(4122),
    );
    expect(
      watchLines(state, NOW).filter((line) =>
        line.startsWith('ACTION issue-never-starts '),
      ),
    ).toEqual([
      'ACTION issue-never-starts issue:4110 no-role 0',
      'ACTION issue-never-starts issue:4130 depends 0',
    ]);
  });
});

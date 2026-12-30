import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { collect } from '../collect.ts';
import { backlog, issueFacts, openIssues } from '../collectors/backlog.ts';
import { activeHour } from '../collectors/local.ts';
import { refsOf } from '../pr-description.ts';
import {
  CLAIM_TTL_MS,
  TASK_LABEL,
  candidates,
  claimAlive,
  filedGoalTasks,
  mayRenewIssue,
  resumableIssue,
  liveClaim,
} from '../claims.ts';
import { factoryPaths } from '../log.ts';
import type { Runner } from '../runner.ts';
import {
  BUILDER_SEATS,
  FACTORY,
  TASK_PROJECT,
  PROJECT,
  PRODUCT,
  PRODUCT_REPO,
} from '../project.ts';
import { current } from '../state.ts';
import { stamp } from '../schema.ts';
import { run } from '../task-main.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const FRONTEND = '6a122e6f-5644-4bc2-9522-e68285490893';
const DESIGN = '7d0c4a51-0c2e-4f0e-9b7e-2f3c4d5e6f70';

const AGENTS = {
  platform: 'b1b75648-9528-445d-b6e5-d61790acb7e6',
  'backend-a': '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31',
  'backend-b': '5d5d5d5d-9528-445d-b6e5-d61790acb7e6',
  rm: 'ce9fc68e-2a15-4e02-bd88-5ed31d6b6563',
  lead: 'db9944b3-7b3c-404d-b1b3-86c34cd21375',
} as const;

const session = (
  role: string,
  id: string,
  task?: string,
  status = 'running',
) => ({
  id,
  status,
  labels: { team: PROJECT.team, role, ...(task ? { task } : {}) },
});

function fakePaseo() {
  const bin = testTempDir('shop-claims-bin-');
  const agents = [
    ...Object.entries(AGENTS).map(([role, id]) => session(role, id, '1')),
    session('frontend-a', FRONTEND, '2'),
    session('design', DESIGN, '4'),
  ];
  standIn(
    join(bin, 'paseo'),
    `#!/bin/sh\nprintf '%s\n' '${JSON.stringify(agents)}'\n`,
  );
  // A claim reads the open pull requests (issue 4987): none, and never the
  // real GitHub.
  standIn(join(bin, 'gh'), "#!/bin/sh\nprintf '%s\\n' '[]'\n");
  return `${bin}:${process.env.PATH ?? ''}`;
}

interface Issue {
  number: number;
  title: string;
  labels: string[];
  body?: string;
  /** Closed on GitHub, and why; an issue without it is open. */
  closed?: 'completed' | 'not_planned' | 'duplicate';
}

/** The collector's open pull requests as GitHub's REST list shows them. */
function collectedPulls(paths: ReturnType<typeof factoryPaths>) {
  return Object.values(current(paths).subjects)
    .filter(
      (pr) =>
        pr.kind === 'pr' && pr.state !== 'landed' && pr.state !== 'closed',
    )
    .map((pr) => ({
      number: Number(pr.id),
      title: pr.title ?? '',
      state: 'open',
      draft: true,
      head: {
        sha: 'a'.repeat(40),
        ref: String(pr.fields.branch ?? 'x/y'),
        repo: {
          full_name: pr.fields.foreign_head === true ? 'fork/x' : PRODUCT_REPO,
        },
      },
      base: { ref: 'main' },
      labels: [],
      body: [
        typeof pr.fields.owner === 'string'
          ? `<!-- factory-owner: ${pr.fields.owner} -->`
          : '',
        ...((pr.fields.refs as string[] | undefined) ?? []).map(
          (ref) => `Refs: ${ref.replace(':', ' ')}`,
        ),
      ].join('\n'),
    }));
}

function setup() {
  const home = testTempDir('shop-claims-');
  const paths = factoryPaths({ FACTORY_HOME: home });
  let clock = Date.parse('2026-12-01T14:00:00Z');
  let issues: Issue[] = [];
  const reads: string[] = [];
  const gh: Runner = (_command, args) => {
    // `gh issue list --label` returns only the issues that carry it, and so
    // does a REST read with `labels=`; a REST read returns one state.
    const url =
      args[0] === 'api' ? new URL(args[1]!, 'https://x.example/') : null;
    if (url) reads.push(args[1]!);
    if (args[1] === 'rate_limit')
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          resources: { core: { limit: 5000, remaining: 5000 } },
        }),
      };
    const number = url?.pathname.match(/\/issues\/(\d+)$/)?.[1];
    if (number) {
      const issue = issues.find((item) => String(item.number) === number);
      if (!issue) return { code: 1, stderr: 'Not Found', stdout: '' };
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ...issue,
          labels: issue.labels.map((name) => ({ name })),
          state: issue.closed ? 'closed' : 'open',
          state_reason: issue.closed ?? null,
        }),
      };
    }
    const label = args.includes('--label')
      ? args[args.indexOf('--label') + 1]!
      : (url?.searchParams.get('labels') ?? null);
    const closed = url?.searchParams.get('state') === 'closed';
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify(
        issues
          .filter((issue) => !label || issue.labels.includes(label))
          .filter((issue) => !url || Boolean(issue.closed) === closed)
          .map(({ closed: reason, ...issue }) => ({
            ...issue,
            labels: issue.labels.map((name) => ({ name })),
            ...(reason ? { state_reason: reason } : {}),
          })),
      ),
    };
  };
  const tick = () =>
    collect([backlog], {
      paths,
      run: gh,
      env: {},
      now: () => new Date((clock += 1000)),
    });
  const invoke = (
    who: string,
    id: string | undefined,
    runner: Runner,
    ...argv: string[]
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    clock += 1000;
    const code = run(argv, {
      env: { FACTORY_AGENT_ROLE: who, PASEO_AGENT_ID: id },
      runner,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      paths,
      now: () => new Date(clock),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  /** What only `paseo ls --global` lists beside the plain listing. */
  let globalOnly: unknown[] = [];
  const callTask = (
    who: string,
    id: string,
    agents: unknown,
    ...argv: string[]
  ) =>
    invoke(
      who,
      id,
      (command, args) => {
        // A claim on an issue that rests on a pull request with no owner
        // reads GitHub: show it the open pull requests the collector holds.
        if (command === 'gh')
          return {
            code: 0,
            stdout: JSON.stringify(collectedPulls(paths)),
            stderr: '',
          };
        // The global listing rides along with the plain one (session-listing.ts).
        if (args.includes('--global')) {
          expect([command, ...args]).toEqual([
            'paseo',
            'ls',
            '--json',
            '--background',
            '--global',
          ]);
          return {
            code: 0,
            stdout: JSON.stringify([
              ...(Array.isArray(agents) ? agents : []),
              ...globalOnly,
            ]),
            stderr: '',
          };
        }
        expect([command, ...args]).toEqual([
          'paseo',
          'ls',
          '--json',
          '--background',
        ]);
        return { code: 0, stdout: JSON.stringify(agents), stderr: '' };
      },
      ...argv,
    );
  const asWith = (who: string, id: string, ...argv: string[]) =>
    callTask(who, id, [session(who, id, '1')], ...argv);
  const as = (who: keyof typeof AGENTS, ...argv: string[]) =>
    asWith(who, AGENTS[who], ...argv);
  return {
    paths,
    reads,
    as,
    asWith,
    callTask,
    /** Sessions only the global listing shows from now on. */
    listGlobally: (agents: unknown[]) => {
      globalOnly = agents;
    },
    invoke,
    tick,
    set: (next: Issue[]) => {
      issues = next;
      tick();
    },
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    events: () =>
      readFileSync(paths.log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
  };
}

const issue = (
  number: number,
  labels: string[],
  title = `Task ${number}`,
  body = '',
): Issue => ({
  number,
  title,
  labels: ['type:task', ...labels],
  body,
});

/** The plan's issue body: a table whose "Depends on" row names tasks. */
const dependingOn = (...ids: string[]) =>
  `| Field | Value |\n| --- | --- |\n| Role | frontend |\n| Depends on | ${ids.join(', ') || 'None'} |\n\n##### Goal\n`;

describe('the backlog collector', () => {
  test('reads the labels into collector-owned fields', () => {
    const observation = issueFacts({
      number: 837,
      title: '2a-OPS-06 Continuous trains',
      labels: [
        'type:task',
        'size:M',
        'role:platform',
        'wave:2a',
        'epic:OPS',
        'train-priority',
      ].map((name) => ({ name })),
    });
    expect(observation.fields).toMatchObject({
      task_role: 'platform',
      size: 'M',
      wave: '2a',
      epic: 'OPS',
      plan_id: '2a-OPS-06',
      train_priority: true,
      blocked_label: null,
      deferred_label: null,
    });
  });

  test.each([
    [['after-2b'], 'after-2b'],
    [['parked', 'bug'], 'parked'],
    [['bug', 'size:S'], null],
  ])('reads a waiting issue (%j) as deferred %j', (names, found) => {
    const observation = issueFacts({
      number: 2854,
      title: 'Worker: a logged promise',
      labels: ['role:backend', ...names].map((name) => ({ name })),
    });
    expect(observation.fields?.deferred_label).toBe(found);
  });

  test.each([
    ['2b-E3-10, 0-INF-09, 0-INF-10', ['2b-E3-10', '0-INF-09', '0-INF-10']],
    ['2a-E1-04', ['2a-E1-04']],
    ['None', []],
    ['', []],
  ])('reads the plan tasks an issue depends on (%s)', (cell, ids) => {
    const observation = issueFacts({
      number: 283,
      title: '2b-E3-07 Browser PDF report export',
      labels: [{ name: 'type:task' }],
      body: `| Field | Value |\n| --- | --- |\n| Depends on | ${cell} |\n`,
    });
    expect(observation.fields?.depends_on).toEqual(ids);
  });

  test('an issue with no body or no Depends on row depends on nothing', () => {
    const none = issueFacts({ number: 1, title: 'x', labels: [] });
    expect(none.fields?.depends_on).toEqual([]);
    const other = issueFacts({
      number: 2,
      title: 'x',
      labels: [],
      body: 'Related to 2b-E3-10 in prose.',
    });
    expect(other.fields?.depends_on).toEqual([]);
  });

  /** Unlike `issue`, without `type:task`. */
  const plain = (
    number: number,
    labels: string[],
    title = `Item ${number}`,
  ) => ({
    number,
    title,
    labels,
    body: '',
  });

  test('keeps a wave-labelled issue that has no role, and no claim can take it', () => {
    const t = setup();
    t.set([plain(1, ['wave:2b']), plain(2, ['wave:2b', 'type:epic'])]);
    const state = current(t.paths);
    expect(state.subjects['issue:1']!.fields.wave).toBe('2b');
    expect(state.subjects['issue:2']).toBeUndefined();
    expect(t.as('platform', 'next').out).not.toContain('issue:1');
  });

  test("an epic issue's title reaches the issues of its wave and key", () => {
    const t = setup();
    const epic = (number: number, title: string, labels: string[]) =>
      plain(number, ['type:epic', ...labels], title);
    t.set([
      epic(20, 'E7 - Editor', ['epic:E7', 'wave:2a', 'wave:2b']),
      epic(2474, 'CI v2 - faster CI', ['epic:INF', 'wave:ci-v2']),
      issue(1, ['role:backend', 'wave:2b', 'epic:E7']),
      issue(2, ['role:backend', 'wave:ci-v2', 'epic:INF']),
      // No epic of wave 2b holds INF, and a named wave's is not borrowed.
      issue(3, ['role:backend', 'wave:2b', 'epic:INF']),
    ]);
    const { subjects } = current(t.paths);
    expect(subjects['issue:1']!.fields.epic_title).toBe('E7 - Editor');
    expect(subjects['issue:2']!.fields.epic_title).toBe('CI v2 - faster CI');
    expect(subjects['issue:3']!.fields.epic_title).toBeUndefined();
  });

  test('an issue that is still open but leaves the backlog is not closed', () => {
    const t = setup();
    t.set([plain(1, ['role:backend', 'wave:2b'])]);
    t.set([plain(1, [])]);
    const subject = current(t.paths).subjects['issue:1']!;
    expect(subject.state).toBe('open');
    expect(subject.fields.wave).toBeUndefined();
    expect(subject.fields.backlog).toBe(false);
    t.set([]);
    expect(current(t.paths).subjects['issue:1']!.state).toBe('closed');
  });

  test('an issue that leaves the open list becomes closed', () => {
    const t = setup();
    t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
    t.set([issue(2, ['role:backend'])]);
    const state = current(t.paths);
    expect(state.subjects['issue:1'].state).toBe('closed');
    expect(state.subjects['issue:2'].state).toBe('open');
  });

  test.each([true, false])(
    'reopens a closed issue with backlog=%s',
    (tracked) => {
      const t = setup();
      const item = plain(1, ['role:platform', 'wave:factory']);
      t.set([item]);
      expect(current(t.paths).subjects['issue:1'].state).toBe('open');
      const epic = plain(2, ['type:epic', 'wave:factory']);
      t.set([{ ...item, closed: 'not_planned' }, epic]);
      const closed = current(t.paths).subjects['issue:1'];
      expect(closed.state).toBe('closed');
      expect(closed.fields.backlog).toBeUndefined();

      t.set([tracked ? item : plain(1, []), epic]);
      expect(current(t.paths).subjects['issue:1']).toMatchObject({
        state: 'open',
        fields: { backlog: tracked },
      });
      expect(t.tick()[0]?.events).toBe(0);
    },
  );

  test("a label-only wave's closed issues count, with their labels as they are now", () => {
    const t = setup();
    t.set([
      plain(3345, ['type:epic', 'wave:factory', 'epic:FAC'], 'Factory epic'),
      plain(3, ['role:platform', 'wave:factory', 'epic:FAC']),
      // An open plan-wave issue: its wave's closed issues are still not read.
      plain(7, ['role:backend', 'wave:2b']),
      // Closed before the collector ever saw it, and labelled after.
      {
        ...plain(1, ['role:platform', 'wave:factory', 'epic:FAC']),
        closed: 'completed',
      },
      // Superseded: not progress, and never seen, so never counted.
      { ...plain(2, ['role:platform', 'wave:factory']), closed: 'not_planned' },
      { ...plain(6, ['role:platform', 'wave:factory']), closed: 'duplicate' },
      // A plan wave's closed issues are not read.
      { ...plain(4, ['role:backend', 'wave:2b']), closed: 'completed' },
      // A closed epic is not a backlog issue.
      { ...plain(5, ['type:epic', 'wave:factory']), closed: 'completed' },
    ]);
    const { subjects } = current(t.paths);
    expect(subjects['issue:1']).toMatchObject({
      state: 'closed',
      fields: {
        backlog: true,
        wave: 'factory',
        epic: 'FAC',
        epic_title: 'Factory epic',
      },
    });
    expect(subjects['issue:2']).toBeUndefined();
    expect(subjects['issue:6']).toBeUndefined();
    expect(subjects['issue:4']).toBeUndefined();
    expect(subjects['issue:5']).toBeUndefined();
    expect(subjects['issue:3']!.state).toBe('open');
    expect(t.reads.filter((url) => url.includes('state=closed'))).toEqual([
      `repos/${PRODUCT_REPO}/issues?state=closed&labels=wave%3Afactory&sort=created&direction=asc&per_page=100&page=1`,
    ]);
    // Nothing changed, so the next pass writes nothing.
    const before = t.events().length;
    t.tick();
    expect(t.events().length).toBe(before);
  });

  test('an issue that becomes an epic leaves the counts, and comes back if it stops being one', () => {
    const t = setup();
    const item = plain(1, ['role:platform', 'wave:factory', 'epic:FAC']);
    t.set([item]);
    expect(current(t.paths).subjects['issue:1']!.fields.backlog).toBe(true);
    expect(t.as('platform', 'next').out).toContain('1');
    t.as('platform', 'release', '1');
    t.set([{ ...item, labels: [...item.labels, 'type:epic'] }]);
    // An epic is no task, whatever role label it keeps.
    expect(
      candidates(current(t.paths), 'platform', t.now()).map((one) => one.id),
    ).not.toContain('1');
    const subject = current(t.paths).subjects['issue:1']!;
    expect(subject.state).toBe('open');
    expect(subject.fields.backlog).toBe(false);
    expect(subject.fields.wave).toBe('factory');
    // Nothing changed, so the next pass writes nothing.
    const before = t.events().length;
    t.tick();
    expect(t.events().length).toBe(before);
    t.set([item]);
    expect(current(t.paths).subjects['issue:1']!.fields.backlog).toBe(true);
    // Its close is still seen after it left the backlog.
    t.set([{ ...item, labels: [...item.labels, 'type:epic'] }]);
    t.set([]);
    expect(current(t.paths).subjects['issue:1']!.state).toBe('closed');
  });

  test('an issue it saw open that closes as not planned leaves the counts', () => {
    const t = setup();
    const open = plain(1, ['role:platform', 'wave:ci-v2']);
    const keep = plain(2, ['role:platform', 'wave:ci-v2']);
    t.set([open, keep]);
    t.set([{ ...open, closed: 'not_planned' }, keep]);
    const subject = current(t.paths).subjects['issue:1']!;
    expect(subject.state).toBe('closed');
    expect(subject.fields.backlog).toBeUndefined();
    // And one that closes as completed keeps counting as done.
    t.set([
      { ...open, closed: 'not_planned' },
      { ...keep, closed: 'completed' },
      plain(3, ['role:platform', 'wave:ci-v2']),
    ]);
    expect(current(t.paths).subjects['issue:2']).toMatchObject({
      state: 'closed',
      fields: { backlog: true, wave: 'ci-v2' },
    });
  });

  test('an agent cannot write the facts, and a collector cannot write a claim', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('platform', 'next');
    const bad = (by: string, fields: Record<string, unknown>) =>
      JSON.stringify({
        v: 1,
        ts: '2026-12-01T15:00:00Z',
        by,
        op: 'set',
        subject: 'issue:1',
        fields,
      });
    appendFileSync(
      t.paths.log,
      `${bad('platform:b1b75648', { task_role: 'platform' })}\n`,
    );
    appendFileSync(
      t.paths.log,
      `${bad('collector:backlog', { claimed_by: 'platform:b1b75648' })}\n`,
    );
    appendFileSync(
      t.paths.log,
      `${bad('platform:b1b75648', { released_claim: 'platform:b1b75648' })}\n`,
    );
    // Either would move the issue up its role's order.
    for (const field of ['flaky', 'bug'])
      appendFileSync(
        t.paths.log,
        `${bad('platform:b1b75648', { [field]: true })}\n`,
      );
    const state = current(t.paths);
    expect(state.subjects['issue:1'].fields.task_role).toBe('backend');
    expect(state.subjects['issue:1'].fields.flaky).toBeUndefined();
    expect(state.subjects['issue:1'].fields.bug).toBeUndefined();
    expect(state.subjects['issue:1'].fields.released_claim).toBeUndefined();
    expect(state.problems.ignored).toBe(5);
  });

  test('the recycle job may only hand a held claim to another session of the same role', () => {
    const t = setup();
    t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
    t.as('backend-a', 'next');
    const claim = (subject: string, by: string, to: string) =>
      appendFileSync(
        t.paths.log,
        `${JSON.stringify({ v: 1, ts: '2026-12-01T15:00:00Z', by, op: 'set', subject, fields: { claimed_by: to } })}\n`,
      );
    const holder = () =>
      current(t.paths).subjects['issue:1'].fields.claimed_by as string;
    const before = holder();
    claim('issue:1', 'collector:recycle', 'platform:0000aaaa');
    claim('issue:1', 'collector:backlog', 'backend-a:0000aaaa');
    claim('issue:1', 'collector:recycle', 'backend-a:not-an-id');
    claim('issue:2', 'collector:recycle', 'backend-a:0000aaaa');
    expect(holder()).toBe(before);
    expect(
      current(t.paths).subjects['issue:2'].fields.claimed_by,
    ).toBeUndefined();
    claim('issue:1', 'collector:recycle', 'backend-a:0000aaaa');
    expect(holder()).toBe('backend-a:0000aaaa');
  });

  test('only recycle can release the holder it observed', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('backend-a', 'next');
    const fields = () => current(t.paths).subjects['issue:1'].fields;
    const original = fields();
    const old = original.claimed_by;
    const release = (by: string, expected: unknown, override = {}) =>
      appendFileSync(
        t.paths.log,
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T15:00:00Z',
          by,
          op: 'set',
          subject: 'issue:1',
          fields: {
            released_claim: expected,
            claimed_by: null,
            claimed_at: null,
            claim_until: null,
            ...override,
          },
        }) + '\n',
      );
    release('collector:backlog', old);
    release('collector:recycle', 'backend-a:0000aaaa');
    release('collector:recycle', old, { claimed_by: 'platform:0000aaaa' });
    release('collector:recycle', old, { claimed_at: '2026-12-01T15:00:00Z' });
    release('collector:recycle', old, { claim_until: '2026-12-01T19:00:00Z' });
    expect(fields()).toMatchObject({
      claimed_by: old,
      claimed_at: original.claimed_at,
      claim_until: original.claim_until,
    });
    release('collector:recycle', old);
    expect(fields().claimed_by).toBeUndefined();
  });
});

describe('what a pull request names', () => {
  test.each([
    ['Issue 1119 and more', []],
    ['Part of issue 1119, bundle B', ['issue:1119']],
    ['Refs: issue 1119 (see issue 1120)', ['issue:1119']],
    [
      'No-task: issue 1119 defines the criteria; see issue 1120',
      ['issue:1119'],
    ],
    ['No-task: follow-up work described in issue 1119', []],
    ['Fixes: issue 1119\r\nRefs: issue #1120', ['issue:1119', 'issue:1120']],
    ['Refs: issue 1119abc', []],
    [
      '    Fixes: issue 1119\n> Refs: issue 1120\n\n<!-- Part of issue 1121 -->',
      [],
    ],
    ['~~~md\nNo-task: issue 1119\n~~~', []],
    ['Related task: 2a-OPS-06', ['task:2a-OPS-06']],
    ['Refs 2b-E7-02.AC3, Refs 2b-E7-02.AC4', ['task:2b-E7-02']],
    // PR 1552's own line (2026-12-02): a colon, then a list. It held 2b-E3-02
    // while the claim logic saw nothing, and Frontend A was handed the task.
    ['Refs: 2b-E3-02.AC1, 2b-E3-02.AC2\n\n## Summary', ['task:2b-E3-02']],
    ['Related task 2a-OPS-06', ['task:2a-OPS-06']],
    [
      'Related tasks: 2a-E1-01 and 2a-E1-02.AC1',
      ['task:2a-E1-01', 'task:2a-E1-02'],
    ],
    // Only the line that says Refs: prose after it names nothing.
    ['Refs: 2b-E3-02.AC1\nSee also 2b-E7-01 for context', ['task:2b-E3-02']],
    // #1592's no-task line (G5, 2026-12-02): prose after "Related task:" names nothing.
    [
      'Related task: issue 814 (from 2a-OPS-05 item 4, the comment write cost audit). No plan criterion; asking the RM for no-task.',
      [],
    ],
    ['Related task: 2a-OPS-05 (item 4, see 2a-OPS-06)', ['task:2a-OPS-05']],
    ['We Refs mention 2a-OPS-05 in prose', []],
    ['The Ref: 2a-OPS-05 sits mid-line, not opening it', []],
    [
      '- Refs: 2a-E1-13.AC1, 2a-E1-19.AC2 and 2a-E1-20.AC1; notes',
      ['task:2a-E1-13', 'task:2a-E1-19', 'task:2a-E1-20'],
    ],
    ['Refs 2a-OPS-055', []],
    ['a fix for #77', []],
  ])('%s', (body, refs) => {
    expect(refsOf(body)).toEqual(refs);
  });

  test('an issue branch links a PR whose body only cites a related issue', () => {
    expect(refsOf('See issue 4446', 'frontend-d/issue-4175-b')).toEqual([
      'issue:4175',
    ]);
  });
});

// G6, 2026-12-02: the collector runs `refsOf` on every changed body, and a run
// of blanks before a non-ID word made the list pattern backtrack quadratically
// (1.8 s at GitHub's 65,536-character limit). Linear reading takes under 1 ms,
// so the bound has a wide margin on a loaded machine.
test.each([
  ['spaces', ' '.repeat(60_000)],
  ['space and tab pairs', ' \t'.repeat(30_000)],
])('a long run of %s after a reference is read in linear time', (_, blanks) => {
  const started = performance.now();
  const refs = refsOf(`Refs 2b-E3-02${blanks}x`);
  expect(performance.now() - started).toBeLessThan(100);
  expect(refs).toEqual(['task:2b-E3-02']);
});

/** An issue that is no task: a bug or a flaky test filed against a role. */
const defect = (number: number, labels: string[], title = `Bug ${number}`) => ({
  number,
  title,
  labels,
  body: '',
});

describe('role-labelled issues that are not tasks', () => {
  const offeredTo = (t: ReturnType<typeof setup>, role: string) =>
    candidates(current(t.paths), role, t.now(), []).map((subject) =>
      Number(subject.id),
    );

  // The lead, 2026-12-09: an issue that waits for wave 2b, or is parked, is not due.
  test('are not offered while they wait (after-2b, parked)', () => {
    const t = setup();
    t.set([
      defect(70, ['role:backend', 'after-2b']),
      defect(71, ['role:backend', 'parked', 'bug']),
      defect(72, ['role:backend']),
    ]);
    expect(offeredTo(t, 'backend-a')).toEqual([72]);
    expect(t.as('backend-b', 'next').out).toContain('issue:72');
  });

  test('waits for every named issue to close as completed', () => {
    const t = setup();
    const dependent = {
      ...defect(3566, ['role:platform', 'wave:factory']),
      body: 'Depends on: #3564, #3565',
    };
    const config = defect(3564, ['wave:factory']);
    const handoff = defect(3565, []);
    t.set([dependent, config, handoff]);
    expect(offeredTo(t, 'platform')).toEqual([]);
    expect(t.as('platform', 'next').out).toContain(
      'issue 3566 waits for #3564, #3565',
    );
    expect(t.as('platform', 'claim', '3566').code).toBe(1);

    t.set([
      dependent,
      { ...config, closed: 'not_planned' },
      { ...handoff, closed: 'completed' },
    ]);
    expect(offeredTo(t, 'platform')).toEqual([]);
    expect(t.as('platform', 'next').out).toContain(
      'issue 3566 waits for #3564',
    );

    t.set([
      dependent,
      { ...config, closed: 'completed' },
      { ...handoff, closed: 'completed' },
    ]);
    expect(offeredTo(t, 'platform')).toEqual([3566]);
    expect(t.as('platform', 'next').out).toContain('issue:3566: claimed');
  });

  test.each(['duplicate', 'unreadable'] as const)(
    'a %s prerequisite keeps the issue waiting',
    (reason) => {
      const t = setup();
      const dependent = {
        ...defect(3568, ['role:platform']),
        body: 'Depends on: #3567',
      };
      t.set(
        reason === 'duplicate'
          ? [dependent, { ...defect(3567, []), closed: reason }]
          : [dependent],
      );
      expect(offeredTo(t, 'platform')).toEqual([]);
      expect(t.as('platform', 'next').out).toContain(
        'issue 3568 waits for #3567',
      );
    },
  );

  test('rank orders issues within an urgency band ahead of other tie-breaks', () => {
    const t = setup();
    t.set([
      defect(1, ['role:backend', 'flaky']),
      defect(2, ['role:backend', 'train-priority']),
      defect(3, ['role:backend', 'rank:2']),
      defect(4, ['role:platform', 'rank:9', 'rank:1']),
      defect(5, ['role:backend', 'rank:0', 'rank:10', 'rank:x']),
      defect(6, ['role:platform', 'rank:9']),
    ]);
    expect(offeredTo(t, 'backend-a')).toEqual([2, 4, 3, 6, 1, 5]);
  });

  test('configured wave order comes after urgency and rank and before own label', () => {
    const t = setup();
    t.set([
      defect(1, ['role:backend', 'wave:2a', 'flaky']),
      defect(2, ['role:platform', 'wave:2b']),
      defect(3, ['role:platform', 'wave:alpha']),
      defect(4, ['role:platform', 'wave:ci-v2']),
      defect(5, ['role:platform', 'wave:factory']),
      defect(6, ['role:backend', 'wave:other', 'flaky']),
      defect(7, ['role:backend', 'wave:2a', 'train-priority']),
      defect(8, ['role:backend', 'wave:2a', 'rank:2']),
    ]);
    const order = ['factory', 'ci-v2', 'alpha', '2b', '2a'];
    expect(
      candidates(current(t.paths), 'backend-a', t.now(), order).map((subject) =>
        Number(subject.id),
      ),
    ).toEqual([7, 8, 5, 4, 3, 2, 1, 6]);
  });

  test('unlisted waves follow listed waves and retain the legacy tie-breaks', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend', 'size:S', 'wave:other']),
      issue(2, ['role:backend', 'size:S', 'wave:3b']),
      issue(3, ['role:backend', 'size:M', 'wave:3a']),
      issue(4, ['role:platform', 'size:S', 'wave:0']),
      defect(5, ['role:backend', 'wave:other', 'flaky']),
      issue(6, ['role:platform', 'size:L', 'wave:factory']),
    ]);
    const state = current(t.paths);
    const order = (waves: string[]) =>
      candidates(state, 'backend-a', t.now(), waves).map(({ id }) =>
        Number(id),
      );

    expect(order([])).toEqual([5, 3, 2, 1, 4, 6]);
    expect(order(['factory'])).toEqual([6, 5, 3, 2, 1, 4]);
  });

  test('come in order: release-critical, train-priority, flaky, bug, then the wave', () => {
    const t = setup();
    // Higher numbers rank first, so no rule can be dropped and the order stay.
    t.set([
      defect(23, ['role:backend']),
      issue(30, ['role:backend', 'size:S', 'wave:2a']),
      defect(33, ['role:backend', 'bug']),
      defect(35, ['role:backend', 'flaky']),
      issue(40, ['role:backend', 'size:S', 'wave:2b', 'train-priority']),
      defect(50, ['role:backend', 'bug', 'release-critical']),
      defect(60, ['role:backend', 'flaky', 'blocked']),
    ]);
    // A defect with no wave comes after the waves, unless it is flaky or a bug.
    expect(offeredTo(t, 'backend-a')).toEqual([50, 40, 35, 33, 30, 23]);
    expect(t.as('backend-a', 'next').out).toContain('issue:50');
    expect(t.as('backend-b', 'next').out).toContain('issue:40');
  });

  // The owner, 2026-12-09 (issue 3346): builders sat idle beside other labels' free issues.
  test('go to every builder, whatever its label, and to no other role', () => {
    const t = setup();
    t.set([
      defect(21, ['role:backend', 'flaky']),
      defect(22, ['role:lead', 'bug']),
      defect(23, ['role:lead']),
    ]);
    expect(
      Object.fromEntries(
        [...Object.keys(TASK_LABEL), 'rm', 'lead', 'g5'].map((role) => [
          role,
          offeredTo(t, role),
        ]),
      ),
    ).toEqual({
      ...Object.fromEntries(BUILDER_SEATS.map(({ role }) => [role, [21, 22]])),
      rm: [],
      lead: [],
      g5: [],
    });
  });

  // A team seat outside the builder pool (the Alpha lead, an Alpha reviewer) has
  // no roster role: crewmill-task refuses it at the entry point, before any offer.
  test('crewmill-task next refuses a team seat that is not a builder', () => {
    const t = setup();
    t.set([defect(40, ['role:backend', 'bug'])]);
    for (const role of ['alpha-lead', 'g5-alpha-2']) {
      const refused = t.asWith(
        role,
        'cfd94b7f-5d8a-4d93-92bc-f44bba89370c',
        'next',
      );
      expect(refused.code).toBe(2);
      expect(refused.err).toContain(`role "${role}" is not on the roster`);
    }
    expect(
      t.events().some((event) => event.fields?.claimed_by !== undefined),
    ).toBe(false);
  });

  test('come urgent first from any label, then the own label, then the rest, each in the usual order', () => {
    const t = setup();
    t.set([
      // Urgent, any label: release-critical, then train-priority, then the usual order (the label is no tie-break).
      defect(60, ['role:frontend', 'release-critical']),
      defect(55, ['role:backend', 'train-priority']),
      defect(50, ['role:platform', 'train-priority']),
      // Backend's own: flaky, bug, then the wave.
      issue(30, ['role:backend', 'size:L', 'wave:2b']),
      defect(31, ['role:backend', 'bug']),
      defect(32, ['role:backend', 'flaky']),
      // The rest: flaky, bug, then the wave; a flaky one and an earlier wave still wait for the own label.
      defect(20, ['role:frontend', 'flaky']),
      issue(21, ['role:design', 'size:S', 'wave:2a']),
      defect(22, ['role:realtime', 'bug']),
      // Neither a waiting issue nor a non-builder label is offered.
      defect(23, ['role:platform', 'flaky', 'after-2b']),
      defect(24, ['role:lead', 'release-critical']),
    ]);
    expect(offeredTo(t, 'backend-a')).toEqual([
      60, 50, 55, 32, 31, 30, 20, 22, 21,
    ]);
    expect(offeredTo(t, 'frontend-a')).toEqual([
      60, 50, 55, 20, 32, 22, 31, 21, 30,
    ]);
    expect(offeredTo(t, 'design')).toEqual([
      60, 50, 55, 21, 20, 32, 22, 31, 30,
    ]);
    // crewmill-task next takes the head of the caller's own list.
    expect(t.as('backend-a', 'next').out).toContain('issue:60');
    expect(t.asWith('design', DESIGN, 'next').out).toContain('issue:50');
    expect(t.asWith('frontend-a', FRONTEND, 'next').out).toContain('issue:55');
    expect(t.as('backend-b', 'next').out).toContain(
      TASK_PROJECT.waveOrder ? 'issue:30' : 'issue:32',
    );
    expect(t.as('platform', 'next').out).toContain(
      TASK_PROJECT.waveOrder ? 'issue:21' : 'issue:20',
    );
  });

  test('a done task stays hidden, a follow-up carrying its ID is offered', () => {
    const t = setup();
    t.set([
      issue(60, ['role:backend', 'size:S'], '2b-E3-07 The PDF export'),
      {
        ...defect(61, ['role:backend', 'bug']),
        title: '2b-E3-07 follow-up: the PDF loses a font',
      },
    ]);
    expect(offeredTo(t, 'backend-a')).toEqual([61, 60]);
    t.as('backend-a', 'done', '2b-E3-07');
    expect(offeredTo(t, 'backend-a')).toEqual([61]);
  });

  test('keeps out epics and issues no role owns', () => {
    const t = setup();
    t.set([
      defect(30, []),
      defect(31, ['role:backend', 'type:epic', 'bug']),
      defect(32, ['role:backend', 'bug']),
    ]);
    expect(
      Object.keys(current(t.paths).subjects).filter((key) =>
        key.startsWith('issue:'),
      ),
    ).toEqual(['issue:32']);
  });

  test('offers roleless and retired-role defects to every builder', () => {
    const t = setup();
    t.set([
      defect(30, ['flaky']),
      defect(31, ['flaky', 'role:alpha-site']),
      defect(32, ['bug']),
      defect(33, ['bug', 'blocked']),
      defect(34, ['flaky', 'parked']),
      { ...defect(35, ['bug']), body: 'Depends on: #36' },
      defect(37, ['flaky', 'role:alpha-site', 'role:frontend']),
      defect(38, ['wave:2b']),
    ]);
    for (const role of Object.keys(TASK_LABEL)) {
      expect(offeredTo(t, role)).toEqual(
        TASK_LABEL[role] === 'frontend' ? [37, 30, 31, 32] : [30, 31, 37, 32],
      );
    }
    expect(current(t.paths).subjects['issue:37']?.fields.task_role).toBe(
      'frontend',
    );
    expect(offeredTo(t, 'lead')).toEqual([]);
    expect(t.as('platform', 'claim', '30').out).toContain('issue:30: claimed');
    expect(offeredTo(t, 'backend-a')).toEqual([31, 37, 32]);
  });

  test('leaves a task issue as it was, with or without a role', () => {
    const t = setup();
    t.set([
      issue(70, [], '2b-E3-08 Unowned', dependingOn('2b-E3-07')),
      issue(71, ['type:epic'], 'An epic that is also a task'),
    ]);
    const { subjects } = current(t.paths);
    expect(Object.keys(subjects)).toEqual(['issue:70', 'issue:71']);
    expect(subjects['issue:70'].fields).toMatchObject({
      backlog: true,
      plan_id: '2b-E3-08',
      depends_on: ['2b-E3-07'],
    });
  });

  test('a follow-up titled with a task ID is not that task', () => {
    const observation = issueFacts({
      number: 40,
      title: '2b-E3-07 follow-up: the PDF loses a font',
      labels: [{ name: 'role:backend' }, { name: 'bug' }],
      body: '| Depends on | 2b-E3-06 |',
    });
    expect(observation.fields).toMatchObject({
      plan_id: null,
      depends_on: [],
      bug: true,
      flaky: null,
    });
  });
});

describe('crewmill-task claims', () => {
  const backlogOf = () => [
    issue(10, ['role:backend', 'size:L', 'wave:2b']),
    issue(11, ['role:backend', 'size:S', 'wave:2b']),
    issue(12, ['role:backend', 'size:S', 'wave:2a']),
    issue(13, ['role:backend', 'size:S', 'wave:2a', 'blocked']),
    issue(14, ['role:frontend', 'size:S', 'wave:2a']),
    issue(15, ['role:backend', 'size:M', 'wave:2b', 'train-priority']),
    issue(16, ['role:backend', 'size:S', 'wave:2b', 'release-critical']),
  ];

  test('takes release-critical, then train-priority, then the lowest wave, size, oldest', () => {
    const t = setup();
    t.set(backlogOf());
    const order = candidates(current(t.paths), 'backend-a', t.now(), []).map(
      (subject) => Number(subject.id),
    );
    // 13 is blocked; 14 is frontend work, offered after every backend issue.
    expect(order).toEqual([16, 15, 12, 11, 10, 14]);
    expect(t.as('backend-a', 'next').out).toContain('issue:16');
    expect(t.as('backend-b', 'next').out).toContain('issue:15');
  });

  test('skips blocked issues, other roles, and a second claim for one agent', () => {
    const t = setup();
    t.set(backlogOf());
    t.as('backend-a', 'next'); // 16, release-critical
    const again = t.as('backend-a', 'next');
    expect(again.out).toContain('you already hold issue 16');
    const claimed = Object.entries(current(t.paths).subjects)
      .filter(([, subject]) => subject.fields.claimed_by)
      .map(([key]) => key);
    expect(claimed).toEqual(['issue:16']);
    // 13 is blocked, 14 is frontend: the next backend pick is 15, train-priority.
    expect(t.as('backend-b', 'next').out).toContain('issue:15');
    expect(t.as('frontend-a' as never, 'next').err).toBeDefined();
  });

  test('offers a task only when every plan task it depends on is done', () => {
    const t = setup();
    t.set([
      issue(
        20,
        ['role:frontend', 'size:S', 'wave:2b'],
        '2b-E3-07 Browser PDF report export',
        dependingOn('2b-E3-10', '2b-E3-01'),
      ),
      issue(
        21,
        ['role:frontend', 'size:M', 'wave:2b'],
        '2b-E2-03 Suggestion overlay',
        dependingOn('2b-E2-01'),
      ),
      issue(22, ['role:frontend', 'size:L', 'wave:2b'], '2b-X1-09 Free', ''),
    ]);
    const offered = () =>
      candidates(current(t.paths), 'frontend-b', t.now()).map((subject) =>
        Number(subject.id),
      );
    // Nothing it depends on is done (or even known): only the free task.
    expect(offered()).toEqual([22]);
    t.as('backend-a', 'done', '2b-E3-10');
    expect(offered()).toEqual([22]);
    t.as('backend-a', 'done', '2b-E3-01');
    expect(offered()).toEqual([20, 22]);
    t.as('backend-a', 'done', '2b-E2-01');
    expect(offered()).toEqual([20, 21, 22]);
  });

  test('a task whose dependency is not done is never handed out by next', () => {
    const t = setup();
    t.set([
      issue(
        20,
        ['role:frontend', 'size:S', 'wave:2b'],
        '2b-E3-07 Browser PDF report export',
        dependingOn('2b-E3-10'),
      ),
    ]);
    const frontend = (...argv: string[]) =>
      t.asWith('frontend-b', '6a122e6f-5644-4bc2-9522-e68285490893', ...argv);
    const result = frontend('next');
    expect(result.out).not.toContain('issue:20');
    expect(
      current(t.paths).subjects['issue:20'].fields.claimed_by,
    ).toBeUndefined();
    t.as('backend-a', 'done', '2b-E3-10');
    expect(frontend('next').out).toContain('issue:20');
  });

  test('claim picks the requested issue and leaves the higher-priority issue free', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend', 'release-critical']),
      issue(2, ['role:platform', 'wave:2b'], 'Assigned repair'),
    ]);
    const claim = t.as('backend-a', 'claim', '2');
    expect(claim.code).toBe(0);
    expect(claim.out).toContain('issue:2: claimed until ');
    expect(claim.out).toContain('Assigned repair');
    expect(claim.out).toContain('link: issue:2');
    const claimed = current(t.paths).subjects['issue:2'].fields;
    expect(claimed.claimed_by).toBe('backend-a:3c7d9fd3');
    expect(
      Date.parse(String(claimed.claim_until)) -
        Date.parse(String(claimed.claimed_at)),
    ).toBe(CLAIM_TTL_MS);
    expect(t.as('backend-a', 'claim', '1')).toMatchObject({
      code: 1,
      err: expect.stringContaining('you already hold issue 2'),
    });
    expect(t.as('backend-b', 'claim', '2')).toMatchObject({
      code: 1,
      err: expect.stringContaining(
        'issue:2 is already claimed by backend-a:3c7d9fd3',
      ),
    });
    expect(t.as('backend-b', 'next').out).toContain('issue:1: claimed until ');
  });

  test('a malformed task list cannot block a goal', () => {
    const t = setup();
    t.set([issue(1, ['role:backend', 'goal'])]);
    const goal = current(t.paths).subjects['issue:1']!;
    for (const tasks of [[], ['0'], ['12345678'], ['2', 3], ['issue:5']]) {
      goal.fields.goal_tasks = tasks;
      expect(filedGoalTasks(goal)).toBeUndefined();
    }
  });

  test.each([false, true])(
    'filing refuses a claim without changing the ledger (renewal: %s)',
    (renewal) => {
      const t = setup();
      t.set([issue(1, ['role:backend', 'goal'])]);
      const initial = current(t.paths);
      expect(resumableIssue(initial, '1', t.now())).toBe(true);
      expect(
        mayRenewIssue(initial, initial.subjects['issue:1']!, 'backend-b'),
      ).toBe(true);
      if (renewal) {
        expect(t.as('backend-b', 'claim', '1').code).toBe(0);
        t.advance(3 * 60 * 60_000);
        const claimed = current(t.paths);
        expect(
          liveClaim(claimed.subjects['issue:1']!, t.now(), claimed),
        ).toBeTruthy();
        expect(
          mayRenewIssue(claimed, claimed.subjects['issue:1']!, 'backend-b'),
        ).toBe(true);
      }
      appendFileSync(
        t.paths.log,
        JSON.stringify({
          v: 1,
          ts: stamp(t.now()),
          by: 'collector:backlog',
          op: 'set',
          subject: 'issue:1',
          fields: { goal_tasks: ['2'] },
        }) + '\n',
      );
      const before = t.events();
      const filed = current(t.paths);
      expect(filed.subjects['issue:1']).toMatchObject({
        state: 'open',
        fields: { goal: true, goal_tasks: ['2'] },
      });
      expect(
        mayRenewIssue(filed, filed.subjects['issue:1']!, 'backend-b'),
      ).toBe(false);
      if (!renewal) expect(resumableIssue(filed, '1', t.now())).toBe(false);
      expect(t.as('backend-b', 'claim', '1')).toMatchObject({
        code: 1,
        err: expect.stringContaining('waiting for its filed tasks'),
      });
      expect(t.events()).toEqual(before);
    },
  );

  test('claim refuses ineligible issues and leaves the ledger untouched', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend']),
      issue(2, ['role:backend', 'blocked']),
      issue(3, ['role:backend', 'after-2b']),
      issue(4, ['role:lead']),
      issue(5, ['role:backend']),
      issue(6, ['role:backend'], '2a-E1-01 Finished'),
      issue(
        7,
        ['role:backend'],
        '2a-E1-02 Depends on unfinished work',
        dependingOn('2a-E1-03'),
      ),
    ]);
    expect(t.as('backend-a', 'next').out).toContain('issue:1: claimed until ');
    expect(t.as('lead', 'done', '2a-E1-01').code).toBe(0);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'draft',
        fields: { refs: ['issue:5'] },
      })}\n`,
    );
    const before = t.events();
    for (const id of ['1', '2', '3', '4', '5', '6', '7', '999']) {
      expect(t.as('backend-b', 'claim', id)).toMatchObject({
        code: 1,
        err: expect.stringContaining(`issue:${id}`),
      });
    }
    expect(t.as('lead', 'claim', '5').code).toBe(1);
    for (const args of [[], ['0'], ['issue:1'], ['1', '2'], ['1', '--force']]) {
      expect(t.as('backend-b', 'claim', ...args).code).toBe(2);
    }
    expect(t.events()).toEqual(before);
  });

  test('a session Paseo listed only globally claims when it is this team’s and in the installation’s worktrees', () => {
    // A session Paseo created late, after `paseo run` gave up, sits in a
    // workspace the plain listing leaves out (session-listing.ts).
    // The checkout is the program folder's `checkoutFromProgram` (two levels
    // up in the example project), so the program sits two levels down.
    const base = testTempDir('shop-claims-install-');
    const program = join(base, 'program', 'data');
    mkdirSync(program, { recursive: true });
    const checkout = join(program, PRODUCT.checkoutFromProgram, 'worktree');
    mkdirSync(checkout, { recursive: true });
    vi.stubEnv('FACTORY_PROGRAM_DIR', program);
    try {
      const late = (team: string, cwd: string) => ({
        ...session('backend-a', AGENTS['backend-a'], '1'),
        cwd,
        labels: { team, role: 'backend-a', task: '1' },
      });
      const outside = testTempDir('shop-claims-elsewhere-');
      for (const [agent, claims] of [
        [late('other', checkout), false],
        [late(PROJECT.team, outside), false],
        [late(PROJECT.team, checkout), true],
      ] as const) {
        const t = setup();
        t.set([issue(1, ['role:backend'])]);
        t.listGlobally([agent]);
        const answer = t.callTask(
          'backend-a',
          AGENTS['backend-a'],
          [],
          'claim',
          '1',
        );
        if (claims) expect(answer.code, answer.err).toBe(0);
        else
          expect(answer).toMatchObject({
            code: 2,
            err: expect.stringContaining('this session is not listed by Paseo'),
          });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    { listing: [], reason: 'this session is not listed by Paseo' },
    {
      listing: [
        { id: AGENTS['backend-a'], labels: { role: 'backend-a', task: '1' } },
      ],
      reason: 'this Paseo session needs the expected team label',
    },
    {
      listing: [session('backend-b', AGENTS['backend-a'], '1')],
      reason: 'this Paseo session needs the expected role label',
    },
    {
      listing: [
        {
          id: AGENTS['backend-a'],
          labels: {
            ...session('backend-a', AGENTS['backend-a'], '1').labels,
            'paseo.parent-agent-id': AGENTS.lead,
          },
        },
      ],
      reason: 'only top-level Paseo sessions can claim work',
    },
    {
      listing: [session('backend-a', AGENTS['backend-a'])],
      reason: 'this Paseo session needs a valid task label',
    },
    {
      listing: [session('backend-a', AGENTS['backend-a'], 'invalid')],
      reason: 'this Paseo session needs a valid task label',
    },
    { listing: null, reason: 'did not return a session list' },
  ])(
    'refuses both claim commands with the cause: $reason',
    ({ listing, reason }) => {
      const t = setup();
      t.set([issue(1, ['role:backend'])]);
      const before = t.events();
      for (const args of [['next'], ['claim', '1']]) {
        expect(
          t.callTask('backend-a', AGENTS['backend-a'], listing, ...args),
        ).toMatchObject({
          code: 2,
          err: expect.stringContaining(reason),
        });
      }
      expect(t.events()).toEqual(before);
    },
  );

  test.each([
    {
      id: undefined,
      result: { code: 0, stdout: '[]', stderr: '' },
      reason: 'PASEO_AGENT_ID is missing',
    },
    {
      id: AGENTS['backend-a'],
      result: {
        code: 1,
        stdout: '',
        stderr:
          'Electron warning\nCannot connect to daemon at home ~/.paseo: uv_uptime returned EPERM (operation not permitted)',
      },
      reason:
        'cannot reach the Paseo daemon from this shell: run crewmill-task outside the sandbox',
    },
    {
      id: AGENTS['backend-a'],
      result: { code: 1, stdout: '', stderr: 'ENOENT: paseo' },
      reason: 'paseo ls --json --background failed',
    },
    {
      id: AGENTS['backend-a'],
      result: { code: 0, stdout: 'not JSON', stderr: '' },
      reason: 'did not return a session list',
    },
  ])(
    'refuses a claim without writing and reports $reason',
    ({ id, result, reason }) => {
      const t = setup();
      t.set([issue(1, ['role:backend'])]);
      const before = t.events();
      expect(
        t.invoke('backend-a', id, () => result, 'claim', '1'),
      ).toMatchObject({
        code: 2,
        err: expect.stringContaining(reason),
      });
      expect(t.events()).toEqual(before);
    },
  );

  test('two callers one after the other never get the same issue', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend', 'wave:2a']),
      issue(2, ['role:backend', 'wave:2a']),
    ]);
    const first = t.as('backend-a', 'next').out;
    const second = t.as('backend-b', 'next').out;
    expect(first).toContain('issue:1');
    expect(second).toContain('issue:2');
    expect(t.as('platform', 'next').out).toBe('no unblocked task for platform');
  });

  test.each(['next', 'claim'])(
    'real processes racing through %s never share an issue',
    async (verb) => {
      const args = verb === 'claim' ? ['claim', '1'] : ['next'];
      const t = setup();
      t.set(
        Array.from({ length: 6 }, (_, index) =>
          issue(index + 1, ['role:backend', 'wave:2a']),
        ),
      );
      const task = join(import.meta.dirname, '../task.ts');
      const path = fakePaseo();
      const call = (role: string, id: string) =>
        new Promise<string>((resolve) => {
          let out = '';
          const child = spawn(
            process.execPath,
            [
              '--disable-warning=ExperimentalWarning',
              '--experimental-strip-types',
              task,
              ...args,
            ],
            {
              env: {
                PATH: path,
                HOME: process.env.HOME!,
                FACTORY_HOME: t.paths.root,
                FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
                FACTORY_AGENT_ROLE: role,
                PASEO_AGENT_ID: id,
              },
            },
          );
          child.stdout.on('data', (chunk) => (out += String(chunk)));
          child.on('close', () => resolve(out));
        });
      const results = await Promise.all([
        call('backend-a', AGENTS['backend-a']),
        call('backend-b', AGENTS['backend-b']),
      ]);
      const picked = results.map(
        (out) => /issue:(\d+): claimed/.exec(out)?.[1],
      );
      if (verb === 'claim') expect(picked.filter(Boolean)).toEqual(['1']);
      else expect(picked.sort()).toEqual(['1', '2']);
      const claims = Object.values(current(t.paths).subjects).filter(
        (subject) => subject.fields.claimed_by,
      );
      expect(claims).toHaveLength(verb === 'claim' ? 1 : 2);
    },
  );

  test('real processes of different labels racing for a mixed backlog never share an issue', async () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend', 'wave:2a']),
      issue(2, ['role:frontend', 'wave:2a']),
      issue(3, ['role:platform', 'wave:2a', 'release-critical']),
      issue(4, ['role:design', 'wave:2a']),
    ]);
    const task = join(import.meta.dirname, '../task.ts');
    const path = fakePaseo();
    const call = (role: string, id: string) =>
      new Promise<string>((resolve) => {
        let out = '';
        const child = spawn(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            task,
            'next',
          ],
          {
            env: {
              PATH: path,
              HOME: process.env.HOME!,
              FACTORY_HOME: t.paths.root,
              FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
              FACTORY_AGENT_ROLE: role,
              PASEO_AGENT_ID: id,
            },
          },
        );
        child.stdout.on('data', (chunk) => (out += String(chunk)));
        child.on('close', () => resolve(out));
      });
    // Each one's list starts with issue 3, release-critical.
    const results = await Promise.all([
      call('backend-a', AGENTS['backend-a']),
      call('frontend-a', FRONTEND),
      call('platform', AGENTS.platform),
      call('design', DESIGN),
    ]);
    const picked = results.map((out) => /issue:(\d+): claimed/.exec(out)?.[1]);
    expect(picked.every(Boolean)).toBe(true);
    expect(new Set(picked).size).toBe(4);
    const claims = Object.values(current(t.paths).subjects).filter(
      (subject) => subject.fields.claimed_by,
    );
    expect(claims).toHaveLength(4);
  });

  test("a claim on another label's issue expires, renews and is released as an own-label one", () => {
    const t = setup();
    t.set([issue(1, ['role:frontend'])]);
    expect(t.as('backend-a', 'next').out).toContain('issue:1');
    t.advance(3 * 3_600_000);
    // Any write of the claimant's renews it.
    t.as('backend-a', 'note', '5', 'still working');
    t.advance(3 * 3_600_000);
    expect(t.asWith('frontend-a', FRONTEND, 'next').out).toBe(
      'no unblocked task for frontend-a',
    );
    t.advance(CLAIM_TTL_MS);
    expect(t.asWith('frontend-a', FRONTEND, 'next').out).toContain('issue:1');
    // Release is still by role: the issue's label gives backend-b no say.
    expect(t.as('backend-b', 'release', '1').err).toContain(
      'claimed by frontend-a',
    );
    expect(t.asWith('frontend-a', FRONTEND, 'release', '1').code).toBe(0);
    expect(
      current(t.paths).subjects['issue:1'].fields.claimed_by,
    ).toBeUndefined();
  });

  test('a claimant whose agent is working keeps the claim past its time', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('backend-a', 'next');
    t.advance(CLAIM_TTL_MS + 3_600_000);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T20:30:00Z',
        by: 'collector:paseo',
        op: 'set',
        subject: 'agent:backend-a',
        state: 'working',
        fields: { agent: AGENTS['backend-a'] },
      })}\n`,
    );
    expect(t.as('backend-b', 'next').out).toBe(
      'no unblocked task for backend-b',
    );
  });

  describe('a claimant that waits without writing (issue 4254)', () => {
    const HOUR = 3_600_000;
    const log = (
      t: ReturnType<typeof setup>,
      by: string,
      subject: string,
      state: string,
      fields: Record<string, unknown>,
    ) =>
      appendFileSync(
        t.paths.log,
        `${JSON.stringify({ v: 1, ts: '2026-12-01T20:30:00Z', by, op: 'set', subject, state, fields })}\n`,
      );
    const held = (t: ReturnType<typeof setup>) => {
      const state = current(t.paths);
      return claimAlive(state.subjects['issue:1'], t.now(), state);
    };
    const claimed = () => {
      const t = setup();
      t.set([issue(1, ['role:backend'])]);
      t.as('backend-a', 'next');
      return t;
    };
    const agent = (
      t: ReturnType<typeof setup>,
      state: string,
      fields: Record<string, unknown> = {},
      id: string = AGENTS['backend-a'],
    ) =>
      log(t, 'collector:paseo', 'agent:backend-a', state, {
        agent: id,
        ...fields,
      });
    // As collector:github writes an open pull request: the owner marker is
    // the session's full ID, and only a bundle's has `fixedIssues`.
    const pr = (
      t: ReturnType<typeof setup>,
      state: string,
      fields: Record<string, unknown> = {},
      id = 900,
    ) =>
      log(t, 'collector:github', `pr:${id}`, state, {
        refs: ['issue:1'],
        fixedIssues: null,
        closes: [],
        owner: AGENTS['backend-a'],
        owner_role: 'backend-a',
        foreign_head: false,
        ...fields,
      });

    test('an idle session with an open draft pull request keeps the claim past its time', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + 4 * HOUR);
      agent(t, 'idle');
      pr(t, 'draft');
      expect(held(t)).toBe('backend-a:3c7d9fd3');
      expect(t.as('backend-b', 'next').out).toBe(
        'no unblocked task for backend-b',
      );
    });

    test.each(['draft', 'review', 'approved', 'in-train'])(
      'a %s pull request counts, and so does one that only closes the issue',
      (prState) => {
        const t = claimed();
        t.advance(CLAIM_TTL_MS + HOUR);
        agent(t, 'idle');
        pr(t, prState, { refs: [], closes: [1] });
        expect(held(t)).toBe('backend-a:3c7d9fd3');
      },
    );

    test("a bundle's pull request counts through fixedIssues", () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle');
      pr(t, 'draft', { refs: [], fixedIssues: [1] });
      expect(held(t)).toBe('backend-a:3c7d9fd3');
    });

    test('a pull request with no session marker counts by its owner role', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle');
      pr(t, 'draft', { owner: null });
      expect(held(t)).toBe('backend-a:3c7d9fd3');
    });

    test('a landed pull request ends the claim, and a closed one stops renewing it', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle');
      pr(t, 'closed');
      expect(held(t)).toBeNull();
      log(t, 'collector:github', 'pr:901', 'landed', {
        refs: [],
        fixedIssues: [1],
      });
      const state = current(t.paths);
      expect(liveClaim(state.subjects['issue:1'], t.now(), state)).toBeNull();
    });

    // Product model trial, 2026-12-21: Paseo lists an unloaded session as
    // closed, and a message resumes it, so its own open pull request still
    // holds its claim. Only its activity no longer renews it.
    test('a closed session keeps the claim past its time through its own open pull request only', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'gone', { status: 'closed' });
      expect(held(t)).toBeNull();
      pr(t, 'draft');
      expect(held(t)).not.toBeNull();
      pr(t, 'draft', { refs: ['issue:2'] });
      expect(held(t)).toBeNull();
    });

    test.each(['error', 'missing'])(
      'a %s session loses the claim at its time, open pull request or not',
      (status) => {
        const t = claimed();
        t.advance(CLAIM_TTL_MS + HOUR);
        agent(t, 'gone', { status });
        pr(t, 'draft');
        expect(held(t)).toBeNull();
      },
    );

    test('an idle session with no pull request loses the claim at its time', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle');
      expect(held(t)).toBeNull();
    });

    test('a pull request that names another issue renews nothing', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle');
      pr(t, 'draft', { refs: ['issue:2'] });
      expect(held(t)).toBeNull();
    });

    test("a session that is not the role's current one keeps nothing", () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle', {}, 'aaaaaaaa-0000-4000-8000-000000000000');
      pr(t, 'draft');
      expect(held(t)).toBeNull();
    });

    test.each([
      ['a fork pull request', { foreign_head: true }],
      [
        "another role's pull request",
        { owner: AGENTS.platform, owner_role: 'platform' },
      ],
      [
        "another session's pull request of the same role",
        { owner: AGENTS['backend-b'] },
      ],
      [
        'a pull request of another role with no session marker',
        { owner: null, owner_role: 'platform' },
      ],
      [
        'a pull request with no owner at all',
        { owner: null, owner_role: null },
      ],
    ])('%s that names the issue renews nothing', (_name, fields) => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      agent(t, 'idle');
      pr(t, 'draft', fields);
      expect(held(t)).toBeNull();
    });

    test('an idle session active within the time keeps the claim, an older one does not', () => {
      const t = claimed();
      t.advance(CLAIM_TTL_MS + HOUR);
      const at = (hoursAgo: number) =>
        new Date(t.now().getTime() - hoursAgo * HOUR).toISOString();
      agent(t, 'idle', { active_at: at(3) });
      expect(held(t)).toBe('backend-a:3c7d9fd3');
      agent(t, 'idle', { active_at: at(5) });
      expect(held(t)).toBeNull();
    });

    test('the collector records the hour of the last activity', () => {
      expect(activeHour('2026-12-13T12:59:59.999Z')).toBe(
        '2026-12-13T12:00:00.000Z',
      );
      expect(activeHour(undefined)).toBeNull();
      expect(activeHour('not a time')).toBeNull();
    });
  });

  test('says so when nothing is left', () => {
    const t = setup();
    t.set([
      issue(1, ['role:frontend', 'blocked']),
      issue(2, ['role:platform', 'after-2b']),
      issue(3, ['role:lead']),
    ]);
    expect(t.as('backend-a', 'next').out).toBe(
      'no unblocked task for backend-a',
    );
  });

  test('an issue an open pull request names is not handed out', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend'], '2a-E1-01 First'),
      issue(2, ['role:backend']),
    ]);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'review',
        fields: { refs: ['task:2a-E1-01'] },
      })}\n`,
    );
    expect(t.as('backend-a', 'next').out).toContain('issue:2');
  });

  describe('a pull request no session owns (issue 4400)', () => {
    const OLD = '0b951db2-0000-4000-8000-000000000000';
    // As collector:github writes an open builder pull request whose owner
    // markers were cleared: the branch still names a slot (backend-b).
    const orphan = (
      t: ReturnType<typeof setup>,
      fields: Record<string, unknown> = {},
      state = 'draft',
      id = 900,
    ) =>
      appendFileSync(
        t.paths.log,
        `${JSON.stringify({
          v: 1,
          ts: '2026-12-01T14:30:00Z',
          by: 'collector:github',
          op: 'set',
          subject: `pr:${id}`,
          state,
          fields: {
            refs: ['issue:1'],
            fixedIssues: null,
            closes: [],
            owner: null,
            owner_role: 'backend-b',
            branch: 'backend-b/issue-1-20261214',
            foreign_head: false,
            labels: [],
            ...fields,
          },
        })}\n`,
      );

    test('an urgent issue whose pull request no session owns comes first, whatever its wave', () => {
      const t = setup();
      t.set([
        // A train-priority issue in a listed wave, started afresh.
        issue(1, ['role:design', 'wave:2a', 'train-priority']),
        // A train-priority issue in a wave the order does not list, whose
        // pull request lost its owner: work already under way.
        issue(2, ['role:backend', 'wave:9z', 'train-priority']),
        issue(3, ['role:backend', 'wave:2a']),
      ]);
      orphan(t, { refs: ['issue:2'], branch: 'backend-b/issue-2-x' });
      expect(
        candidates(current(t.paths), 'backend-a', t.now(), ['2a']).map(
          ({ id }) => Number(id),
        ),
      ).toEqual([2, 1, 3]);
    });

    test("an ordinary issue's pull request with no owner moves it ahead only for its own role", () => {
      const t = setup();
      t.set([
        issue(1, ['role:backend', 'wave:2a']),
        // Another role's, in a later wave, under way.
        issue(2, ['role:platform', 'wave:2b']),
        // Its own role's, in a later wave, under way.
        issue(3, ['role:backend', 'wave:2b']),
      ]);
      orphan(
        t,
        { refs: ['issue:2'], branch: 'platform/issue-2-x' },
        'draft',
        902,
      );
      orphan(
        t,
        { refs: ['issue:3'], branch: 'backend-b/issue-3-x' },
        'draft',
        903,
      );
      expect(
        candidates(current(t.paths), 'backend-a', t.now(), ['2a', '2b']).map(
          ({ id }) => Number(id),
        ),
      ).toEqual([3, 1, 2]);
    });

    test('a priority issue is not ordered behind another by its unlisted wave', () => {
      const t = setup();
      t.set([
        issue(1, ['role:backend', 'wave:2a', 'train-priority', 'size:L']),
        issue(2, ['role:backend', 'wave:9z', 'train-priority', 'size:S']),
      ]);
      // Same urgency: the size, not the unlisted wave, breaks the tie.
      expect(
        candidates(current(t.paths), 'backend-a', t.now(), ['2a']).map(
          ({ id }) => Number(id),
        ),
      ).toEqual([2, 1]);
    });

    test('the next free seat claims the issue, though the branch names a busy seat, and is told to adopt', () => {
      const t = setup();
      t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
      orphan(t);
      // backend-b is busy with another task.
      expect(t.as('backend-b', 'claim', '2').code).toBe(0);
      const claim = t.as('backend-a', 'claim', '1');
      expect(claim.code).toBe(0);
      expect(claim.out).toContain('issue:1: claimed until ');
      expect(claim.out).toContain(
        'pr:900 has no owner: run `crewmill-task adopt pr:900`',
      );
      expect(current(t.paths).subjects['issue:1'].fields.claimed_by).toBe(
        'backend-a:3c7d9fd3',
      );
    });

    test('next offers it, and a train-priority one before the rest of the backlog', () => {
      const t = setup();
      t.set([
        issue(1, ['role:backend', 'wave:2a']),
        issue(2, ['role:backend', 'wave:2a']),
        issue(3, ['role:backend', 'wave:2b', 'train-priority']),
      ]);
      orphan(
        t,
        { refs: ['issue:3'], branch: 'backend-b/issue-3-x' },
        'draft',
        903,
      );
      const order = candidates(current(t.paths), 'backend-a', t.now(), []).map(
        (subject) => Number(subject.id),
      );
      expect(order).toEqual([3, 1, 2]);
      expect(t.as('backend-a', 'next').out).toContain('issue:3');
    });

    test('an issue claimed by a live session stays that session’s, unowned pull request or not', () => {
      const t = setup();
      t.set([issue(1, ['role:backend'])]);
      orphan(t);
      expect(t.as('backend-b', 'claim', '1').code).toBe(0);
      const taken = t.as('backend-a', 'claim', '1');
      expect(taken.err).toContain('already claimed by backend-b');
    });

    test.each([
      ['an owner marker names a session', { owner: OLD }, 'draft'],
      ['it is a fork’s', { foreign_head: true }, 'draft'],
      [
        'it is a merge queue draft',
        { branch: 'mergify/merge-queue/abc' },
        'draft',
      ],
      ['it is in a train', { train: 'q5' }, 'draft'],
      ['its branch names no builder seat', { branch: 'lead/docs' }, 'draft'],
      ['it is on hold', { labels: ['hold'] }, 'draft'],
      ['it is queued', { labels: ['queued'] }, 'draft'],
      ['it is in the queue', {}, 'queued'],
      ['it is in a train state', {}, 'in-train'],
    ])('the issue stays held when %s', (_why, fields, prState) => {
      const t = setup();
      t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
      orphan(t, fields, prState);
      expect(t.as('backend-a', 'next').out).toContain('issue:2');
    });

    test('a pull request that is owned and another that is not still hold the issue', () => {
      const t = setup();
      t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
      orphan(t);
      orphan(t, { owner: OLD }, 'draft', 901);
      expect(t.as('backend-a', 'next').out).toContain('issue:2');
    });

    test('a flake with an unowned pull request is offered too', () => {
      const t = setup();
      t.set([
        { ...issue(1, ['role:platform']), labels: ['type:task', 'flaky'] },
      ]);
      orphan(t);
      expect(t.as('backend-a', 'next').out).toContain('issue:1');
    });

    // GitHub is the truth at claim time: the collector may not have seen the
    // markers go (or come back).
    // OLD, the session an owner marker names, is live unless `ownerStatus`
    // says otherwise: `archived` leaves it out of Paseo's list (issue 4977).
    const claimLive = (
      t: ReturnType<typeof setup>,
      body: string,
      branch = 'backend-b/issue-1-20261214',
      labels: { name: string }[] = [],
      extra: unknown[] = [],
      target = '1',
      ownerStatus: 'idle' | 'closed' | 'archived' = 'idle',
    ) =>
      t.invoke(
        'backend-a',
        AGENTS['backend-a'],
        (command) => {
          if (command === 'paseo')
            return {
              code: 0,
              stdout: JSON.stringify([
                session('backend-a', AGENTS['backend-a'], '1'),
                ...(ownerStatus === 'archived'
                  ? []
                  : [session('backend-b', OLD, '1', ownerStatus)]),
              ]),
              stderr: '',
            };
          expect(command).toBe('gh');
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              ...extra,
              {
                number: 900,
                title: 'Fix',
                state: 'open',
                draft: true,
                head: {
                  sha: 'a'.repeat(40),
                  ref: branch,
                  repo: { full_name: PRODUCT_REPO },
                },
                base: { ref: 'main' },
                labels,
                body,
              },
            ]),
          };
        },
        'claim',
        target,
      );
    const stale = () => {
      const t = setup();
      t.set([issue(1, ['role:backend'])]);
      // The collector still shows the dead session as owner.
      orphan(t, { owner: OLD });
      return t;
    };

    test('claim reads GitHub when the collected owner is stale, and takes an unowned pull request', () => {
      const t = stale();
      const claim = claimLive(t, 'Refs: issue 1\n');
      expect(claim.err).toBe('');
      expect(claim.out).toContain('issue:1: claimed until ');
      expect(claim.out).toContain('pr:900 has no owner');
    });

    // Issue 4977: a marker naming a session Paseo no longer lists (archived)
    // is no owner; a closed session Paseo still lists keeps its pull request.
    test.each([
      ['archived', 0],
      ['closed', 1],
    ] as const)(
      'claim takes the issue when the marker names an %s session only if Paseo no longer lists it',
      (ownerStatus, code) => {
        const t = stale();
        const claim = claimLive(
          t,
          `<!-- factory-owner: ${OLD} -->\nRefs: issue 1\n`,
          undefined,
          [],
          [],
          '1',
          ownerStatus,
        );
        expect(claim.code).toBe(code);
        if (code === 0)
          expect(claim.out).toContain(
            'pr:900 names an archived session as its owner: run `crewmill-task adopt pr:900`',
          );
        else expect(claim.err).toContain('not available to claim');
      },
    );

    test('claim refuses when GitHub shows another owner session', () => {
      const t = stale();
      const claim = claimLive(
        t,
        `<!-- factory-owner: ${OLD} -->\nRefs: issue 1\n`,
      );
      expect(claim.err).toContain('not available to claim');
    });

    // G6 (issue 4400): the live read may only add to what the collected state
    // already holds the issue for, never take it away.
    test.each([
      ['in the train', { train: 'q5' }, 'draft'],
      ['in a train state', {}, 'in-train'],
      ['in the queue', {}, 'queued'],
      ['on hold', { labels: ['hold'] }, 'draft'],
      ['a fork’s', { foreign_head: true }, 'draft'],
    ])(
      'claim refuses a stale owner whose collected pull request is %s',
      (_why, fields, prState) => {
        const t = setup();
        t.set([issue(1, ['role:backend'])]);
        orphan(t, { owner: OLD, ...fields }, prState);
        const claim = claimLive(t, 'Refs: issue 1\n');
        expect(claim.err).toContain('not available to claim');
        expect(
          current(t.paths).subjects['issue:1'].fields.claimed_by,
        ).toBeUndefined();
      },
    );

    test('claim refuses while an open fork pull request names the issue, beside an unowned one', () => {
      const t = stale();
      const claim = claimLive(
        t,
        'Refs: issue 1\n',
        undefined,
        [],
        [
          {
            number: 901,
            title: 'Fork',
            state: 'open',
            draft: true,
            head: {
              sha: 'b'.repeat(40),
              ref: 'backend-b/issue-1-fork',
              repo: { full_name: 'someone/fork' },
            },
            base: { ref: 'main' },
            labels: [],
            body: 'Refs: issue 1\n',
          },
        ],
      );
      expect(claim.err).toContain('not available to claim');
    });

    test('claim checks GitHub even when the collector shows no owner and no earlier claim', () => {
      const t = setup();
      t.set([issue(1, ['role:backend'])]);
      // Collected as unowned, so `next` would offer it; GitHub has the marker now.
      orphan(t);
      expect(
        claimLive(t, `<!-- factory-owner: ${OLD} -->\nRefs: issue 1\n`).err,
      ).toContain('owned by another session');
      expect(
        claimLive(t, 'Refs: issue 1\n', undefined, [{ name: 'hold' }]).err,
      ).toContain('owned by another session');
      expect(claimLive(t, 'Refs: issue 1\n').err).toBe('');
    });

    // `next` takes the first candidate, so it checks GitHub for one that
    // rests on a collected unowned pull request too (G6, issue 4400).
    describe('next with a collected unowned pull request', () => {
      const livePull = (body: string, labels: { name: string }[] = []) => ({
        number: 900,
        title: 'Fix',
        state: 'open',
        draft: true,
        head: {
          sha: 'a'.repeat(40),
          ref: 'backend-b/issue-1-20261214',
          repo: { full_name: PRODUCT_REPO },
        },
        base: { ref: 'main' },
        labels,
        body,
      });
      // OLD, the session an owner marker names, is live unless archived.
      const nextLive = (
        t: ReturnType<typeof setup>,
        github: unknown[] | 'unreadable',
        ownerArchived = false,
        calls: string[][] = [],
      ) =>
        t.invoke(
          'backend-a',
          AGENTS['backend-a'],
          (command, args) => {
            calls.push([command, ...args]);
            if (command === 'paseo')
              return {
                code: 0,
                stdout: JSON.stringify([
                  session('backend-a', AGENTS['backend-a'], '1'),
                  ...(ownerArchived
                    ? []
                    : [session('backend-b', OLD, '1', 'idle')]),
                ]),
                stderr: '',
              };
            return github === 'unreadable'
              ? { code: 1, stdout: '', stderr: 'boom' }
              : { code: 0, stdout: JSON.stringify(github), stderr: '' };
          },
          'next',
        );
      const collected = () => {
        const t = setup();
        t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
        orphan(t);
        return t;
      };

      test('takes it when GitHub agrees, and says to adopt', () => {
        const out = nextLive(collected(), [livePull('Refs: issue 1\n')]).out;
        expect(out).toContain('issue:1: claimed');
        expect(out).toContain('pr:900 has no owner');
      });

      test.each([
        [
          'an owner marker',
          livePull(`<!-- factory-owner: ${OLD} -->\nRefs: issue 1\n`),
        ],
        ['a hold', livePull('Refs: issue 1\n', [{ name: 'hold' }])],
      ])('skips it to the next issue when GitHub shows %s', (_why, pull) => {
        const t = collected();
        const result = nextLive(t, [pull]);
        expect(result.out).toContain('issue:2: claimed');
        expect(
          current(t.paths).subjects['issue:1'].fields.claimed_by,
        ).toBeUndefined();
      });

      test('reads each list once for all the candidates it checks (issue 4987)', () => {
        const t = collected();
        const calls: string[][] = [];
        const result = nextLive(
          t,
          [livePull(`<!-- factory-owner: ${OLD} -->\nRefs: issue 1\n`)],
          false,
          calls,
        );
        expect(result.out).toContain('issue:2: claimed');
        const reads = calls.filter(([command]) => command === 'gh');
        expect(reads.map((call) => call[2]!.split('/pulls?')[0])).toEqual([
          `repos/${PRODUCT_REPO}`,
          `repos/${FACTORY.repo}`,
        ]);
      });

      test('takes it when GitHub shows a marker naming an archived session, and says to adopt (issue 4977)', () => {
        const t = collected();
        const out = nextLive(
          t,
          [livePull(`<!-- factory-owner: ${OLD} -->\nRefs: issue 1\n`)],
          true,
        ).out;
        expect(out).toContain('issue:1: claimed');
        expect(out).toContain(
          'pr:900 names an archived session as its owner: run `crewmill-task adopt pr:900`',
        );
      });

      // Issue 4987: issue 2 rests on no collected pull request, but only
      // GitHub shows a factory pull request that may name it.
      test('claims nothing it cannot verify when GitHub cannot be read', () => {
        const t = collected();
        const calls: string[][] = [];
        expect(nextLive(t, 'unreadable', false, calls).out).toContain(
          'no unblocked task for backend-a',
        );
        // The first failed read ends the reading: a slow GitHub holds the
        // claim lock for one time budget, not one per candidate.
        expect(calls.filter(([command]) => command === 'gh')).toHaveLength(1);
        for (const id of ['1', '2'])
          expect(
            current(t.paths).subjects[`issue:${id}`].fields.claimed_by,
          ).toBeUndefined();
      });
    });

    test.each([
      ['a fork’s', { full_name: 'someone/fork' }, 'backend-b/issue-1-fork'],
      [
        'a merge queue draft',
        { full_name: PRODUCT_REPO },
        'mergify/merge-queue/abc',
      ],
    ])(
      'claim refuses when the collected unowned pull request is gone and only %s pull request names the issue',
      (_why, repo, ref) => {
        const t = setup();
        t.set([issue(1, ['role:backend'])]);
        orphan(t);
        const claim = t.invoke(
          'backend-a',
          AGENTS['backend-a'],
          (command) =>
            command === 'paseo'
              ? {
                  code: 0,
                  stdout: JSON.stringify([
                    session('backend-a', AGENTS['backend-a'], '1'),
                  ]),
                  stderr: '',
                }
              : {
                  code: 0,
                  stderr: '',
                  stdout: JSON.stringify([
                    {
                      number: 901,
                      title: 'Other',
                      state: 'open',
                      draft: true,
                      head: { sha: 'b'.repeat(40), ref, repo },
                      base: { ref: 'main' },
                      labels: [],
                      body: 'Refs: issue 1\n',
                    },
                  ]),
                },
          'claim',
          '1',
        );
        expect(claim.err).toContain('owned by another session');
        expect(
          current(t.paths).subjects['issue:1'].fields.claimed_by,
        ).toBeUndefined();
      },
    );

    describe('a bundle whose member another session holds', () => {
      const bundle = (memberClaim: boolean) => {
        const t = setup();
        t.set([
          issue(100, ['role:backend', 'wave:2a']),
          issue(101, ['role:backend', 'wave:2a']),
          issue(102, ['role:backend', 'wave:2a']),
        ]);
        const set = (subject: string, fields: Record<string, unknown>) =>
          appendFileSync(
            t.paths.log,
            `${JSON.stringify({ v: 1, ts: '2026-12-01T14:00:30Z', by: 'collector:backlog', op: 'set', subject, fields })}\n`,
          );
        set('issue:100', {
          bundle: true,
          bundle_total: 2,
          bundle_closed: 0,
          wave: '2a',
          task_role: TASK_LABEL['backend-a'],
        });
        for (const id of ['101', '102'])
          set(`issue:${id}`, {
            issue_parent: '100',
            wave: '2a',
            task_role: TASK_LABEL['backend-a'],
          });
        if (memberClaim)
          appendFileSync(
            t.paths.log,
            `${JSON.stringify({ v: 1, ts: '2026-12-01T14:00:40Z', by: 'backend-b:5d5d5d5d', op: 'set', subject: 'issue:101', fields: { claimed_by: 'backend-b:5d5d5d5d', claimed_at: '2026-12-01T14:00:40Z', claim_until: '2026-12-01T20:00:40Z' } })}\n`,
          );
        orphan(t, {
          refs: ['issue:100'],
          owner: OLD,
          branch: 'backend-b/issue-100-x',
        });
        return t;
      };
      const claim100 = (t: ReturnType<typeof setup>) =>
        claimLive(
          t,
          'Refs: issue 100\n',
          'backend-b/issue-100-x',
          [],
          [],
          '100',
        ).err;

      test('is claimed when no member is held (the fixture is valid)', () => {
        expect(claim100(bundle(false))).toBe('');
      });

      test('is not claimed while a member is claimed by a live session', () => {
        expect(claim100(bundle(true))).toContain('not available to claim');
      });
    });

    test.each([
      ['hold', [{ name: 'hold' }], 'backend-b/issue-1-x'],
      ['a non-builder branch', [], 'lead/issue-1-x'],
    ])(
      'claim refuses an unowned pull request on %s',
      (_why, labels, branch) => {
        const t = stale();
        const claim = claimLive(t, 'Refs: issue 1\n', branch, labels);
        expect(claim.err).toContain('not available to claim');
      },
    );
  });

  test.each(['draft', 'review', 'ready', 'in-train', 'changes', 'approved'])(
    'a %s pull request whose pr:check block proves the task holds it, even with no ref in the body',
    (prState) => {
      const t = setup();
      t.set([
        issue(1, ['role:backend'], '2a-E1-01 First'),
        issue(2, ['role:backend']),
      ]);
      appendFileSync(
        t.paths.log,
        `${JSON.stringify({
          v: 1,
          ts: '2026-12-01T14:30:00Z',
          by: 'collector:github',
          op: 'set',
          subject: 'pr:900',
          state: prState,
          fields: {
            refs: ['issue:1353'],
            blockCriteria: ['2a-E1-01.AC1', '2a-E1-01.AC2'],
          },
        })}\n`,
      );
      expect(t.as('backend-a', 'next').out).toContain('issue:2');
    },
  );

  test('a landed pull request whose block proves the task ends it, even with no ref in the body', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend'], '2a-E1-01 First'),
      issue(2, ['role:backend']),
    ]);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'landed',
        fields: { refs: [], blockCriteria: ['2a-E1-01.AC1'] },
      })}\n`,
    );
    expect(t.as('backend-a', 'next').out).toContain('issue:2');
  });

  test('a criterion without the dot-AC part names no task', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'], '2a-E1-01 First')]);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'draft',
        fields: { refs: [], blockCriteria: ['2a-E1-01', '2a-E1-011.AC1'] },
      })}\n`,
    );
    expect(t.as('backend-a', 'next').out).toContain('issue:1');
  });

  test('a closed pull request does not hold the task', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'], '2a-E1-01 First')]);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'closed',
        fields: { refs: [], blockCriteria: ['2a-E1-01.AC1'] },
      })}\n`,
    );
    expect(t.as('backend-a', 'next').out).toContain('issue:1');
  });

  test('a claim expires after 4 hours, and a write by the claimant renews it', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('backend-a', 'next');
    t.advance(CLAIM_TTL_MS - 60_000);
    expect(t.as('backend-b', 'next').out).toBe(
      'no unblocked task for backend-b',
    );
    t.advance(120_000);
    expect(t.as('backend-b', 'next').out).toContain('issue:1');

    const renewed = setup();
    renewed.set([issue(1, ['role:backend'])]);
    renewed.as('backend-a', 'next');
    renewed.advance(3 * 3_600_000);
    // Any write of the claimant's, here a note on a pull request, renews it.
    renewed.as('backend-a', 'note', '5', 'still working');
    renewed.advance(3 * 3_600_000);
    expect(renewed.as('backend-b', 'next').out).toBe(
      'no unblocked task for backend-b',
    );
  });

  test('a write with more than 2 hours left adds no renewal event', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('backend-a', 'next');
    const before = t.events().length;
    t.as('backend-a', 'note', '5', 'quick');
    expect(t.events().length).toBe(before + 1);
  });

  test('release: your own, not another agent’s; --force only for the lead and the RM', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('backend-a', 'next');
    expect(t.as('backend-b', 'release', '1').err).toContain(
      'claimed by backend-a',
    );
    expect(t.as('backend-b', 'release', '1', '--force').err).toContain(
      'lead and the RM',
    );
    expect(t.as('rm', 'release', '1', '--force').code).toBe(0);
    expect(
      current(t.paths).subjects['issue:1'].fields.claimed_by,
    ).toBeUndefined();
    expect(t.as('backend-b', 'next').out).toContain('issue:1');
  });

  test('crewmill-task done ends the claimant’s claim on that task', () => {
    const t = setup();
    t.set([
      issue(1, ['role:backend'], '2a-E1-01 First'),
      issue(2, ['role:backend'], '2a-E1-02 Second'),
    ]);
    expect(t.as('backend-a', 'next').out).toContain('issue:1');
    expect(t.as('backend-a', 'next').out).toContain('already hold issue 1');
    expect(t.as('backend-a', 'done', '2a-E1-01').code).toBe(0);
    expect(
      current(t.paths).subjects['issue:1'].fields.claimed_by,
    ).toBeUndefined();
    expect(t.as('backend-a', 'next').out).toContain('issue:2');
  });

  test('a landed pull request that names the issue ends the claim', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'], '2a-E1-01 First')]);
    t.as('backend-a', 'next');
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'landed',
        fields: { refs: ['task:2a-E1-01'] },
      })}\n`,
    );
    // It no longer says "you already hold": the claim is over, and nothing is left to take.
    expect(t.as('backend-a', 'next').out).toBe(
      'no unblocked task for backend-a',
    );
  });

  test('an issue reopened after the pull request that closed it landed is offered again (issue 4155)', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'], '2a-E1-01 First')]);
    // It is closed on GitHub, then a pull request that fixes it lands.
    t.set([]);
    expect(current(t.paths).subjects['issue:1'].state).toBe('closed');
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:00:03Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:900',
        state: 'landed',
        fields: { fixedIssues: [1], landed_at: '2026-12-01T14:00:03Z' },
      })}\n`,
    );
    t.advance(60_000);
    // The lead reopens it: the earlier landing does not complete it.
    t.set([issue(1, ['role:backend'], '2a-E1-01 First')]);
    expect(t.as('backend-a', 'next').out).toContain('issue:1');
    // A pull request that lands after the reopening does.
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T15:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'pr:901',
        state: 'landed',
        fields: { fixedIssues: [1], landed_at: '2026-12-01T15:00:00Z' },
      })}\n`,
    );
    expect(t.as('backend-a', 'next').out).toBe(
      'no unblocked task for backend-a',
    );
  });

  test('a recycled builder (same role, new ID) can release its predecessor’s claim', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    t.as('backend-a', 'next');
    // The same role under another agent ID ends it without --force.
    const result = t.asWith(
      'backend-a',
      'aaaaaaaa-9528-445d-b6e5-d61790acb7e6',
      'release',
      '1',
    );
    expect(result.code).toBe(0);
    expect(
      current(t.paths).subjects['issue:1'].fields.claimed_by,
    ).toBeUndefined();
    // Another role still cannot.
    t.as('backend-a', 'next');
    expect(t.as('backend-b', 'release', '1').err).toContain('claimed by');
  });

  test('a closed issue ends the claim', () => {
    const t = setup();
    t.set([issue(1, ['role:backend']), issue(2, ['role:backend'])]);
    t.as('backend-a', 'next');
    t.set([issue(2, ['role:backend'])]);
    expect(t.as('backend-a', 'next').out).toContain('issue:2');
  });

  test('a role may not claim for another role', () => {
    const t = setup();
    t.set([issue(1, ['role:backend'])]);
    appendFileSync(
      t.paths.log,
      `${JSON.stringify({
        v: 1,
        ts: '2026-12-01T14:30:00Z',
        by: 'platform:b1b75648',
        op: 'set',
        subject: 'issue:1',
        fields: {
          claimed_by: 'backend-a:3c7d9fd3',
          claim_until: '2026-12-02T00:00:00Z',
        },
      })}\n`,
    );
    expect(
      current(t.paths).subjects['issue:1'].fields.claimed_by,
    ).toBeUndefined();
  });
});

test('openIssues paginates REST, skips pull requests, deduplicates, and fails closed past 20 pages (issue 1650)', () => {
  const urls: string[] = [];
  const item = (n: number, extra: Record<string, unknown> = {}) => ({
    number: n,
    title: `Issue ${n}`,
    labels: [{ name: 'role:platform' }],
    body: null,
    ...extra,
  });
  const list = openIssues((cmd, args) => {
    expect(cmd).toBe('gh');
    expect(args[0]).toBe('api');
    urls.push(args[1]!);
    if (args[1]!.endsWith('page=1'))
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          ...Array.from({ length: 99 }, (_, i) => item(i + 1)),
          item(100, { pull_request: { url: 'https://api.github.com/...' } }),
        ]),
      };
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify([item(1), item(101)]),
    };
  });
  expect(urls).toEqual([
    `repos/${PRODUCT_REPO}/issues?state=open&sort=created&direction=asc&per_page=100&page=1`,
    `repos/${PRODUCT_REPO}/issues?state=open&sort=created&direction=asc&per_page=100&page=2`,
  ]);
  expect(list).toHaveLength(100);
  expect(list.some((one) => one.number === 100)).toBe(false);

  expect(() =>
    openIssues(() => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(
        Array.from({ length: 100 }, (_, i) => item(i + 1)),
      ),
    })),
  ).toThrow('did not fit in 20 REST pages');
});

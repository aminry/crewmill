// Goal mode's second half: `crewmill goal approve` records the owner's
// approval of a design head on the goal issue, `crewmill goal file` files one
// issue per task from exactly that head and a second run files only what is
// missing, the filed issues are dispatched like any other task, and
// close-tasks closes the goal once its last task closes. GitHub is a fake
// behind the real GitHub Issues task store, so every call is the one the
// commands make against GitHub.
import { goals, goalRequest } from '../dashboard/src/goals.ts';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { statusLines } from '../status.ts';
import { candidates } from '../claims.ts';
import { closeTasks } from '../close-tasks.ts';
import { collect } from '../collect.ts';
import { backlog } from '../collectors/backlog.ts';
import {
  approvalAskSlug,
  approveGoal,
  type ApproveDeps,
  type AskView,
  type OwnerAsk,
} from '../goal/approve.ts';
import { closableGoals, goalClosing } from '../goal/close.ts';
import {
  fileGoal,
  filingOrder,
  type FileDeps,
  type FilingLabels,
} from '../goal/file.ts';
import { goalActor } from '../goal/goal.ts';
import { checkPlan } from '../goal/plan.ts';
import {
  approvalMarker,
  goalRecords,
  readApproval,
  readFiled,
  readTaskMarker,
  taskMarker,
} from '../goal/records.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_REPO } from '../project.ts';
import type { PublicTextGuard } from '../public-text.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import { issueBodyDependencies, taskStore } from '../task-store/index.ts';

const REPO = PRODUCT_REPO;
const REPO_URL = `https://api.github.com/repos/${REPO}`;
const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);
const GUARD: PublicTextGuard = { factoryRepo: undefined, terms: [] };
const ROLES = ['backend', 'frontend'];
const PLAN_PATH = 'docs/plans/settings-page.md';
const GOAL = '41';
/** The login the factory posts with; in an organization's repository it is a MEMBER. */
const LOGIN = 'factory-owner';
const PULL = 7;

const PLAN = `# Plan: one settings page

Prose about the design.

\`\`\`crewmill-tasks
version: 1
epic: SET
tasks:
  - key: settings-page
    title: Show the settings on one page
    role: frontend
    size: S
    depends: [read-model]
    acceptance:
      - The page lists every setting with its source.
  - key: read-model
    title: Read the settings through one module
    role: backend
    size: M
    acceptance:
      - Every settings read goes through the module.
      - The old readers are gone.
  - key: docs
    title: Document the settings page
    role: backend
    size: S
    depends: [settings-page, read-model]
    acceptance:
      - The guide shows the page.
\`\`\`
`;

/** The same plan with a fourth task, as a later head of the design. */
const PLAN_MORE = PLAN.replace('```\n', '```\n').replace(
  '      - The guide shows the page.\n',
  '      - The guide shows the page.\n  - key: export\n    title: Export the settings\n    role: backend\n    size: S\n    acceptance:\n      - The settings export as one file.\n',
);

const LABELS: FilingLabels = {
  role: 'role:',
  size: 'size:',
  wave: 'wave:',
  epic: 'epic:',
  startWaves: undefined,
  waveOrder: ['factory', 'alpha'],
};

interface Issue {
  number: number;
  id: number;
  title: string;
  body: string;
  labels: { name: string }[];
  state: 'open' | 'closed';
  state_reason: string | null;
  parent: number | null;
  updated: string;
  /** Who opened it; the factory's login when absent. */
  author?: string;
}

interface Comment {
  id: number;
  body: string;
  author_association: string;
  user: { login: string };
  created_at: string;
}

interface Pull {
  number: number;
  state: 'open' | 'closed';
  merged_at: string | null;
  body: string;
  head: string;
  /** The plan text at each head. */
  plans: Map<string, string>;
  /** Who opened it, and the repository its head is in; the factory's when absent. */
  author?: string;
  from?: string;
}

const ok = (data: unknown) => ({
  code: 0,
  stdout: typeof data === 'string' ? data : JSON.stringify(data),
  stderr: '',
});
const failed = (stderr: string) => ({ code: 1, stdout: '', stderr });
const field = (args: readonly string[], name: string) =>
  args
    .filter((_, at) => args[at - 1] === '-f' || args[at - 1] === '-F')
    .find((one) => one.startsWith(`${name}=`))
    ?.slice(name.length + 1);

function github() {
  let clock = Date.parse('2026-12-25T10:00:00Z');
  const tick = () => new Date((clock += 60_000)).toISOString();
  const world = {
    issues: new Map<number, Issue>(),
    comments: new Map<number, Comment[]>(),
    pulls: new Map<number, Pull>(),
    next: 41,
    nextComment: 1,
    creates: 0,
    /** The next create GitHub makes but whose answer is lost. */
    loseCreate: false,
    /** How many of the next sub-issue links fail (GitHub makes the issue, not the link). */
    failAttach: 0,
    /** Issues the REST list leaves out for now: it lags GitHub's writes. */
    unlisted: new Set<number>(),
    calls: [] as string[][],
    tick,
  };
  const shape = (issue: Issue) => {
    const children = [...world.issues.values()].filter(
      (one) => one.parent === issue.number,
    );
    return {
      number: issue.number,
      id: 9000 + issue.number,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      state: issue.state,
      state_reason: issue.state_reason,
      repository_url: REPO_URL,
      updated_at: issue.updated,
      user: { login: issue.author ?? LOGIN },
      ...(issue.parent
        ? { parent_issue_url: `${REPO_URL}/issues/${issue.parent}` }
        : {}),
      sub_issues_summary: {
        total: children.length,
        completed: children.filter((one) => one.state === 'closed').length,
        percent_completed: 0,
      },
    };
  };
  const run: Runner = (command, args) => {
    world.calls.push([command, ...args]);
    if (command === 'git') return { code: 1, stdout: '', stderr: '' };
    expect(command).toBe('gh');
    if (args[0] === 'issue' && args[1] === 'close') {
      const issue = world.issues.get(Number(args[2]))!;
      issue.state = 'closed';
      issue.state_reason = args[args.indexOf('--reason') + 1]!;
      issue.updated = tick();
      const note = args[args.indexOf('--comment') + 1]!;
      (
        world.comments.get(issue.number) ??
        world.comments.set(issue.number, []).get(issue.number)!
      ).push({
        id: world.nextComment++,
        body: note,
        author_association: 'MEMBER',
        user: { login: LOGIN },
        created_at: tick(),
      });
      return ok('');
    }
    if (args[1] === 'user') return ok({ login: LOGIN });
    if (args[1] === 'rate_limit')
      return ok({ resources: { core: { limit: 5000, remaining: 5000 } } });
    const endpoint = args.find((one) => one.startsWith('repos/'))!;
    const post = args.includes('POST');
    if (endpoint === `repos/${REPO}/issues` && post) {
      world.creates += 1;
      const number = world.next++;
      const issue: Issue = {
        number,
        id: 9000 + number,
        title: field(args, 'title')!,
        body: field(args, 'body')!,
        labels: args
          .filter((one) => one.startsWith('labels[]='))
          .map((one) => ({ name: one.slice('labels[]='.length) })),
        state: 'open',
        state_reason: null,
        parent: null,
        updated: tick(),
      };
      world.issues.set(number, issue);
      if (world.loseCreate) {
        world.loseCreate = false;
        return failed('timed out after 10000 ms');
      }
      return ok(shape(issue));
    }
    let match = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/sub_issues$/.exec(
      endpoint,
    );
    if (match && post) {
      if (world.failAttach > 0) {
        world.failAttach -= 1;
        return failed('HTTP 502: Bad Gateway');
      }
      const child = [...world.issues.values()].find(
        (one) => 9000 + one.number === Number(field(args, 'sub_issue_id')),
      )!;
      if (child.parent) return failed('HTTP 422: already a sub-issue');
      child.parent = Number(match[1]);
      child.updated = tick();
      return ok({});
    }
    match = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments/.exec(endpoint);
    if (match) {
      const number = Number(match[1]);
      const list = world.comments.get(number) ?? [];
      world.comments.set(number, list);
      if (post) {
        list.push({
          id: world.nextComment++,
          body: field(args, 'body')!,
          author_association: 'MEMBER',
          user: { login: LOGIN },
          created_at: tick(),
        });
        return ok({});
      }
      expect(args).toContain('--slurp');
      return ok([list]);
    }
    match =
      /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/sub_issues\?per_page=(\d+)$/.exec(
        endpoint,
      );
    if (match)
      return ok(
        [...world.issues.values()]
          .filter((one) => one.parent === Number(match![1]))
          .map(shape),
      );
    match = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(endpoint);
    if (match) {
      const found = world.issues.get(Number(match[1]));
      return found ? ok(shape(found)) : failed('HTTP 404: Not Found');
    }
    if (endpoint.startsWith(`repos/${REPO}/issues?`)) {
      const query = new URLSearchParams(endpoint.split('?')[1]);
      const since = query.get('since');
      const state = query.get('state');
      const page = Number(query.get('page'));
      const listed = [...world.issues.values()]
        .filter(
          (one) =>
            (state === 'all' || one.state === state) &&
            (!since || one.updated >= since) &&
            !world.unlisted.has(one.number),
        )
        .sort((a, b) => a.number - b.number)
        .slice((page - 1) * 100, page * 100);
      return ok(listed.map(shape));
    }
    if (endpoint.startsWith(`repos/${REPO}/pulls?`)) {
      const page = Number(
        new URLSearchParams(endpoint.split('?')[1]).get('page'),
      );
      return ok(
        page > 1
          ? []
          : [...world.pulls.values()].map((pull) => ({
              number: pull.number,
              state: pull.state,
              merged_at: pull.merged_at,
              body: pull.body,
              user: { login: pull.author ?? LOGIN },
              head: { repo: { full_name: pull.from ?? REPO } },
            })),
      );
    }
    match = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(endpoint);
    if (match) {
      const pull = world.pulls.get(Number(match[1]));
      if (!pull) return failed('HTTP 404: Not Found');
      return ok({
        state: pull.state,
        merged_at: pull.merged_at,
        body: pull.body,
        head: { sha: pull.head, repo: { full_name: pull.from ?? REPO } },
        user: { login: pull.author ?? LOGIN },
      });
    }
    match = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files\?per_page=100$/.exec(
      endpoint,
    );
    if (match) {
      const pull = world.pulls.get(Number(match[1]))!;
      return ok(pull.plans.has(pull.head) ? `${PLAN_PATH}\nsrc/app.ts\n` : '');
    }
    match = /^repos\/[^/]+\/[^/]+\/contents\/(.+)\?ref=([0-9a-f]{40})$/.exec(
      endpoint,
    );
    if (match) {
      const text = [...world.pulls.values()]
        .map((pull) => pull.plans.get(match![2]!))
        .find((one) => one !== undefined);
      return match[1] === PLAN_PATH && text !== undefined
        ? ok(text)
        : failed('HTTP 404');
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const store = taskStore(run, { repo: REPO, guard: GUARD });

  // The goal issue and its design pull request.
  world.issues.set(41, {
    number: 41,
    id: 9041,
    title: 'Goal: Owners see every setting on one page',
    body: '<!-- crewmill-goal: v1 0123456789abcdef -->\n## Outcome\n\nOne page.\n',
    labels: [{ name: 'goal' }],
    state: 'open',
    state_reason: null,
    parent: null,
    updated: tick(),
  });
  world.next = 42;
  world.pulls.set(PULL, {
    number: PULL,
    state: 'open',
    merged_at: null,
    body: 'The plan for the goal.\n\nRefs: issue 41\n',
    head: HEAD,
    plans: new Map([[HEAD, PLAN]]),
  });
  return { world, run, store };
}

type World = ReturnType<typeof github>;

function approving(gh: World = github(), caller: 'owner' | 'lead' = 'owner') {
  const out: string[] = [];
  const asks = new Map<string, AskView>();
  const opened: OwnerAsk[] = [];
  const deps: ApproveDeps = {
    run: gh.run,
    store: gh.store,
    roles: ROLES,
    caller,
    median: { median: 6.5, count: 6 },
    samples: 5,
    readAsk: (slug) => asks.get(slug),
    openAsk: (ask) => {
      opened.push(ask);
      asks.set(ask.slug, { state: 'open' });
      return { code: 0 };
    },
    dryRun: false,
    out: (line) => out.push(line),
  };
  return { ...gh, out, asks, opened, deps };
}

function filing(gh: World, yes = true, labels: FilingLabels = LABELS) {
  const out: string[] = [];
  const deps: FileDeps = {
    run: gh.run,
    store: gh.store,
    roles: ROLES,
    labels,
    yes,
    out: (line) => out.push(line),
  };
  return { out, deps, file: () => fileGoal(deps, GOAL) };
}

const goalComments = (gh: World) => gh.world.comments.get(41) ?? [];
const filedTasks = (gh: World) =>
  [...gh.world.issues.values()].filter((issue) => readTaskMarker(issue.body));
const byKey = (gh: World) =>
  new Map(
    filedTasks(gh).map((issue) => [readTaskMarker(issue.body)!.key, issue]),
  );
const approve = (gh: World) => {
  const a = approving(gh);
  expect(approveGoal(a.deps, GOAL, null)).toBe(0);
  return a;
};

describe('the dashboard goal reader and revision path', () => {
  function dashboard() {
    const gh = github();
    const deps = { ...approving(gh).deps, askState: () => 'open' };
    const read = () => goals(deps, { goal: GOAL, pull: String(PULL) });
    const action = {
      kind: 'revise',
      goal: GOAL,
      pull: PULL,
      head: HEAD,
    } as const;
    return { gh, deps, read, action, pull: gh.world.pulls.get(PULL)! };
  }

  test('uses the CLI check at the full head and rejects a fork even by number', () => {
    const { read, pull } = dashboard();
    expect(read().body).toMatchObject({
      choices: [PULL],
      design: {
        head: HEAD,
        check: checkPlan(PLAN, { roles: ROLES }),
        estimate: { tasks: 3 },
      },
      ask: { slug: approvalAskSlug(GOAL, HEAD), state: 'open' },
    });
    pull.from = 'outsider/shop';
    expect(read()).toMatchObject({ status: 409, body: { choices: [] } });
  });

  test('direct revision checks reject forks, a different author and a merged design', () => {
    const { deps, action, pull, read } = dashboard();
    const task = checkPlan(PLAN, { roles: ROLES }).tasks[1]!;
    const text = JSON.stringify([{ ...task, line: undefined }]);
    const sent: string[] = [];
    const revise = () =>
      goalRequest(deps, action, text, (message) => {
        sent.push(message);
        return { code: 0 };
      });
    pull.from = 'outsider/shop';
    expect(revise().status).toBe(409);
    pull.from = REPO;
    pull.author = 'outsider';
    expect(revise().status).toBe(409);
    pull.author = LOGIN;
    pull.state = 'closed';
    pull.merged_at = '2026-12-25T09:00:00Z';
    expect(read().status).toBe(200);
    expect(revise().status).toBe(409);
    expect(sent).toEqual([]);
  });

  test('escaped private data reaches neither the preview nor delivery', () => {
    const { deps, action } = dashboard();
    const task = checkPlan(PLAN, { roles: ROLES }).tasks[1]!;
    const text = JSON.stringify([
      { ...task, title: 'MASKED', line: undefined },
    ]).replace('MASKED', '\\u0067hp_' + 'z'.repeat(24));
    const expected = {
      status: 400,
      body: { error: 'The goal request includes private data.' },
    };
    expect(goalRequest(deps, action, text)).toEqual(expected);
    expect(
      goalRequest(deps, action, text, () => {
        throw new Error('Unexpected delivery');
      }),
    ).toEqual(expected);
  });

  test('rechecks the proposed graph and the head before notifying the lead', () => {
    const { deps, action, pull } = dashboard();
    const base = checkPlan(PLAN, { roles: ROLES });
    const draft = base.tasks.map(
      ({ key, title, role, size, acceptance, depends }) => ({
        key,
        title,
        role,
        size,
        acceptance,
        depends,
      }),
    );
    draft[1]!.depends = ['settings-page'];
    const sent: string[] = [];
    const send = (text: string) => {
      sent.push(text);
      return { code: 0 };
    };
    expect(goalRequest(deps, action, JSON.stringify(draft), send).status).toBe(
      400,
    );
    draft[1]!.depends = [];
    draft[1]!.title = 'Read every setting';
    const text = JSON.stringify(draft);
    expect(goalRequest(deps, action, text).status).toBe(200);
    pull.head = NEXT_HEAD;
    pull.plans.set(NEXT_HEAD, PLAN);
    expect(goalRequest(deps, action, text, send).status).toBe(409);
    expect(sent).toEqual([]);
    expect(
      goalRequest(deps, { ...action, head: NEXT_HEAD }, text, send).status,
    ).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(NEXT_HEAD);
    const diff = JSON.parse(sent[0]!.split('\n').at(-1)!);
    expect(diff.before.tasks[1].title).toBe(base.tasks[1]!.title);
    expect(diff.after.tasks).toEqual(draft);
    expect(sent[0]).toContain(draft[1]!.title);
  });

  test('only requests the missing head-specific ask and leaves approval to the Inbox', () => {
    const { gh, deps, action, read } = dashboard();
    const request = { ...action, kind: 'request-approval' } as const;
    const sent: string[] = [];
    const send = (text: string) => {
      sent.push(text);
      return { code: 0 };
    };
    expect(goalRequest(deps, request, 'Request approval', send).status).toBe(
      409,
    );
    expect(
      goalRequest(
        { ...deps, askState: () => null },
        request,
        'Request approval',
        send,
      ).status,
    ).toBe(200);
    expect(sent).toEqual([expect.stringContaining(HEAD)]);
    expect(read().body).toMatchObject({ approved: false });
    expect(goalComments(gh)).toHaveLength(0);
  });

  test('recovers the first issue between creation and attachment, then the filed record', () => {
    const { gh, read } = dashboard();
    approve(gh);
    gh.world.loseCreate = true;
    expect(filing(gh).file()).toBe(1);
    expect(read().body).toMatchObject({
      approved: true,
      issues: [{ id: '42', key: 'read-model' }],
      records: { filed: null },
    });
    expect(filing(gh).file()).toBe(0);
    expect(read().body).toMatchObject({
      records: { filed: { head: HEAD, issues: ['43', '42', '44'] } },
    });
  });
});

describe('the records', () => {
  test('an approval, a filed record and a task marker read back exactly', () => {
    const approval = {
      pull: 7,
      head: HEAD,
      via: { kind: 'ask' as const, ask: approvalAskSlug('41', HEAD) },
    };
    expect(readApproval(`text\n${approvalMarker(approval)}\n`)).toEqual(
      approval,
    );
    expect(readApproval(`text ${approvalMarker(approval)}`)).toBeNull();
    expect(
      readApproval(approvalMarker(approval).replace(HEAD, HEAD.slice(1))),
    ).toBeNull();
    expect(
      readFiled(`<!-- crewmill-goal-filed: v1 head=${HEAD} issues=42,43 -->`),
    ).toEqual({ head: HEAD, issues: ['42', '43'] });
    expect(readTaskMarker(`${taskMarker('41', 'read-model')}\nbody`)).toEqual({
      goal: '41',
      key: 'read-model',
    });
    expect(readTaskMarker('no marker')).toBeNull();
    // A body quoting another task's marker below its first line is not that task.
    expect(
      readTaskMarker(`Quoted:\n${taskMarker('41', 'read-model')}`),
    ).toBeNull();
  });

  test("only the factory's login counts, and the newest filed record wins", () => {
    const marker = approvalMarker({
      pull: 7,
      head: HEAD,
      via: { kind: 'shell' },
    });
    const records = goalRecords(
      [
        { body: marker, authorLogin: 'someone-else' },
        { body: marker },
        {
          body: marker,
          authorLogin: 'Factory-Owner',
          createdAt: '2026-12-25T10:00:00Z',
        },
        {
          body: `<!-- crewmill-goal-filed: v1 head=${HEAD} issues=42 -->`,
          authorLogin: LOGIN,
        },
        {
          body: `<!-- crewmill-goal-filed: v1 head=${HEAD} issues=42,43 -->`,
          authorLogin: LOGIN,
        },
      ],
      LOGIN,
    );
    expect(records.approvals).toEqual([
      {
        pull: 7,
        head: HEAD,
        via: { kind: 'shell' },
        at: '2026-12-25T10:00:00Z',
      },
    ]);
    expect(records.filed).toEqual({ head: HEAD, issues: ['42', '43'] });
  });

  test('a plan may name the wave and epic its issues carry', () => {
    const check = checkPlan(PLAN.replace('epic: SET', 'wave: 2b\nepic: SET'), {
      roles: ROLES,
    });
    expect(check.errors).toEqual([]);
    expect(check).toMatchObject({ wave: '2b', epic: 'SET' });
    expect(
      checkPlan(PLAN.replace('epic: SET', 'epic: "role:x"')).errors,
    ).toEqual([
      {
        line: 7,
        message:
          'epic must be a label name without its prefix: a letter or digit, then letters, digits, dots, underscores or hyphens, at most 40',
      },
    ]);
  });

  test('tasks are filed after the tasks they depend on', () => {
    const { tasks } = checkPlan(PLAN, { roles: ROLES });
    expect(filingOrder(tasks).map((task) => task.key)).toEqual([
      'read-model',
      'settings-page',
      'docs',
    ]);
  });
});

describe('who approves and files', () => {
  test("the owner's shell, the current lead, and no other session", () => {
    expect(goalActor({}, 'lead-1', 'approve')).toEqual({ actor: 'owner' });
    expect(
      goalActor(
        { PASEO_AGENT_ID: 'lead-1', FACTORY_AGENT_ROLE: 'lead' },
        'lead-1',
        'file',
      ),
    ).toEqual({ actor: 'lead' });
    expect(
      goalActor(
        { CREWMILL_SESSION_ID: 'lead-1', FACTORY_AGENT_ROLE: 'lead' },
        'lead-1',
        'file',
      ),
    ).toEqual({ actor: 'lead' });
    // A lead session the roster no longer names, a builder, and a standalone
    // session with no role (issue 311) are refused.
    for (const env of [
      { CREWMILL_SESSION_ID: 'lead-1' },
      { PASEO_AGENT_ID: 'old-lead', FACTORY_AGENT_ROLE: 'lead' },
      { PASEO_AGENT_ID: 'b-1', FACTORY_AGENT_ROLE: 'backend-a' },
      { FACTORY_AGENT_ROLE: 'lead' },
    ])
      expect(goalActor(env, 'lead-1', 'approve')).toEqual({
        problem:
          "a goal is approved from the owner's shell, or by the current lead session asking the owner on the dashboard; from another session, ask the lead",
      });
  });
});

describe('crewmill goal approve', () => {
  test("from the owner's shell it records the approval with the exact head, once", () => {
    const a = approving();
    expect(approveGoal(a.deps, GOAL, null)).toBe(0);
    const [comment] = goalComments(a);
    expect(comment!.body).toContain(
      `https://github.com/${REPO}/pull/7 at \`${HEAD}\`: \`${PLAN_PATH}\`, 3 tasks.`,
    );
    expect(comment!.body).toContain("approved from the owner's own shell");
    expect(readApproval(comment!.body)).toEqual({
      pull: 7,
      head: HEAD,
      via: { kind: 'shell' },
    });
    expect(a.out).toEqual([
      `goal #41 "Goal: Owners see every setting on one page" planned in ${REPO}#7 at aaaaaaaa`,
      `  ${PLAN_PATH}: 3 tasks in the crewmill-tasks block on line 5`,
      '    settings-page  S  frontend  Show the settings on one page  (after read-model)',
      '    read-model     M  backend   Read the settings through one module',
      '    docs           S  backend   Document the settings page  (after settings-page, read-model)',
      '  3 tasks, estimated $19.50 (3 x median $6.50 over 6 tasks)',
      `recorded the owner's approval of ${REPO}#7 at aaaaaaaa on goal #41; file its tasks with crewmill goal file 41`,
    ]);
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, null)).toBe(0);
    expect(goalComments(a)).toHaveLength(1);
    expect(a.out.at(-1)).toBe(
      'already approved at aaaaaaaa; file its tasks with crewmill goal file 41',
    );
  });

  test('a dry run records nothing', () => {
    const a = approving();
    expect(approveGoal({ ...a.deps, dryRun: true }, GOAL, null)).toBe(0);
    expect(goalComments(a)).toEqual([]);
    expect(a.out.at(-1)).toBe(
      "would record the owner's approval of aaaaaaaa on goal #41",
    );
  });

  test('it finds the one open or merged design that names the goal, or asks for --design', () => {
    const a = approving();
    // A closed, unmerged pull request and one for another goal are not candidates.
    a.world.pulls.set(8, {
      number: 8,
      state: 'closed',
      merged_at: null,
      body: 'Refs: issue 41',
      head: NEXT_HEAD,
      plans: new Map(),
    });
    a.world.pulls.set(9, {
      number: 9,
      state: 'open',
      merged_at: null,
      body: 'Refs: issue 40',
      head: NEXT_HEAD,
      plans: new Map(),
    });
    expect(approveGoal({ ...a.deps, dryRun: true }, GOAL, null)).toBe(0);
    a.world.pulls.set(10, {
      number: 10,
      state: 'closed',
      merged_at: '2026-12-25T09:00:00Z',
      body: 'Refs: #41',
      head: NEXT_HEAD,
      plans: new Map([[NEXT_HEAD, PLAN]]),
    });
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, null)).toBe(1);
    expect(a.out).toEqual([
      'crewmill goal approve: 2 pull requests name goal #41 on a Refs line (#7, #10): name its design with --design <number>',
    ]);
    // A merged design is approved at its head.
    expect(approveGoal(a.deps, GOAL, 10)).toBe(0);
    expect(readApproval(goalComments(a)[0]!.body)).toMatchObject({
      pull: 10,
      head: NEXT_HEAD,
    });
    a.world.pulls.clear();
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, null)).toBe(1);
    expect(a.out[0]).toBe(
      "crewmill goal approve: no open or merged pull request of the factory's login among the 300 most recently updated names goal #41 on a Refs line: name its design with --design <number>",
    );
  });

  test("only the factory's own design is approved: not a fork's, nor another account's", () => {
    const a = approving();
    // An outsider's fork pull request that names the goal and checks.
    a.world.pulls.set(8, {
      number: 8,
      state: 'open',
      merged_at: null,
      body: 'Refs: issue 41',
      head: NEXT_HEAD,
      plans: new Map([[NEXT_HEAD, PLAN]]),
      author: 'outsider',
      from: 'outsider/shop',
    });
    a.world.pulls.set(9, {
      number: 9,
      state: 'open',
      merged_at: null,
      body: 'Refs: issue 41',
      head: NEXT_HEAD,
      plans: new Map([[NEXT_HEAD, PLAN]]),
      author: 'outsider',
    });
    // Discovery passes over both and takes the factory's design.
    expect(approveGoal({ ...a.deps, dryRun: true }, GOAL, null)).toBe(0);
    expect(a.out[0]).toContain(`planned in ${REPO}#7 at aaaaaaaa`);
    // Named, each is refused, and nothing is recorded.
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, 8)).toBe(1);
    expect(a.out).toEqual([
      `crewmill goal approve: ${REPO}#8 comes from the fork outsider/shop: a design is a branch of ${REPO}`,
    ]);
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, 9)).toBe(1);
    expect(a.out).toEqual([
      `crewmill goal approve: ${REPO}#9 was opened by outsider, not the factory's login ${LOGIN}`,
    ]);
    // With only the outsiders' left, discovery finds no design.
    a.world.pulls.delete(PULL);
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, null)).toBe(1);
    expect(a.out[0]).toMatch(
      /^crewmill goal approve: no open or merged pull request of the factory's login/,
    );
    expect(goalComments(a)).toEqual([]);
  });

  test('a design that does not check, another goal, or a closed one is not approved', () => {
    const a = approving();
    const pull = a.world.pulls.get(PULL)!;
    pull.plans.set(HEAD, PLAN.replace('role: frontend', 'role: design'));
    expect(approveGoal(a.deps, GOAL, PULL)).toBe(1);
    expect(a.out.at(-1)).toBe(
      `crewmill goal approve: ${REPO}#7 cannot be approved: its plan has 1 error: fix it and run crewmill goal check`,
    );
    pull.plans.set(HEAD, PLAN);
    pull.state = 'closed';
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, PULL)).toBe(1);
    expect(a.out).toEqual([`crewmill goal approve: ${REPO}#7 is closed`]);
    pull.state = 'open';
    a.world.issues.get(41)!.labels = [];
    a.out.length = 0;
    expect(approveGoal(a.deps, GOAL, PULL)).toBe(1);
    expect(a.out).toEqual([
      'crewmill goal approve: #41 is not a goal: it has no goal label',
    ]);
    expect(goalComments(a)).toEqual([]);
  });

  test("from the lead's session it asks the owner, and approves only on the owner's passkey yes", () => {
    const a = approving(github(), 'lead');
    const slug = approvalAskSlug('41', HEAD);
    expect(slug).toBe('goal-41-aaaaaaaaaaaa');
    expect(approveGoal(a.deps, GOAL, null)).toBe(0);
    expect(a.opened).toEqual([
      {
        slug,
        question:
          'Approve goal #41 "Goal: Owners see every setting on one page" as planned in pull request #7 at aaaaaaaa, and file its 3 tasks?',
        summary: `The lead planned goal #41 in pull request #7 (${PLAN_PATH}): 3 tasks, estimated $19.50 (3 x median $6.50 over 6 tasks). Approving lets the lead file one issue per task from head aaaaaaaa, and builders then start on them. A later push to the plan needs a new approval.`,
        options: [
          '1: Approve: file the 3 tasks',
          '2: Not yet: the plan needs changes',
        ],
        links: ['issue:41', 'pr:7'],
      },
    ]);
    expect(a.out.at(-1)).toBe(
      `asked the owner to approve aaaaaaaa on the dashboard (ask:${slug}); run crewmill goal approve 41 again once they answer`,
    );
    const again = (view: AskView) => {
      a.asks.set(slug, view);
      a.out.length = 0;
      return approveGoal(a.deps, GOAL, null);
    };
    expect(again({ state: 'open' })).toBe(1);
    expect(a.out.at(-1)).toBe(
      `crewmill goal approve: ask:${slug} waits for the owner's answer on the dashboard`,
    );
    expect(again({ state: 'resolved', answer: '1', via: 'desk' })).toBe(1);
    expect(a.out.at(-1)).toBe(
      `crewmill goal approve: ask:${slug} was answered by the desk, not with the owner's passkey: the owner answers it on the dashboard, or runs crewmill goal approve 41 in their own shell`,
    );
    expect(again({ state: 'resolved', answer: '2', via: 'passkey' })).toBe(1);
    expect(a.out.at(-1)).toBe(
      `crewmill goal approve: the owner answered ask:${slug} with "2": not approved`,
    );
    expect(again({ state: 'withdrawn' })).toBe(1);
    expect(goalComments(a)).toEqual([]);
    expect(a.opened).toHaveLength(1);

    expect(again({ state: 'resolved', answer: '1', via: 'passkey' })).toBe(0);
    const [comment] = goalComments(a);
    expect(readApproval(comment!.body)).toEqual({
      pull: 7,
      head: HEAD,
      via: { kind: 'ask', ask: slug },
    });
    expect(comment!.body).toContain(
      `approved by the owner's passkey answer to \`ask:${slug}\` on the dashboard`,
    );

    // A push after the approval is a new head: a new ask, not the old answer.
    const pull = a.world.pulls.get(PULL)!;
    pull.head = NEXT_HEAD;
    pull.plans.set(NEXT_HEAD, PLAN_MORE);
    expect(approveGoal(a.deps, GOAL, null)).toBe(0);
    expect(a.opened.map((ask) => ask.slug)).toEqual([
      slug,
      'goal-41-bbbbbbbbbbbb',
    ]);
    expect(a.opened[1]!.question).toContain('file its 4 tasks?');
  });
});

describe('crewmill goal file', () => {
  test('refuses without an approval of the current design head', () => {
    const gh = github();
    const f = filing(gh);
    expect(f.file()).toBe(1);
    expect(f.out).toEqual([
      'crewmill goal file: goal #41 has no owner approval: the owner approves its design with crewmill goal approve 41',
    ]);
    approve(gh);
    // A push after the approval: the approved head is no longer the design's.
    const pull = gh.world.pulls.get(PULL)!;
    pull.head = NEXT_HEAD;
    pull.plans.set(NEXT_HEAD, PLAN_MORE);
    f.out.length = 0;
    expect(f.file()).toBe(1);
    expect(f.out).toEqual([
      `crewmill goal file: ${REPO}#7 is at bbbbbbbb, not the aaaaaaaa the owner approved: the owner approves the new head with crewmill goal approve 41`,
    ]);
    expect(gh.world.creates).toBe(0);
    // A comment by any login but the factory's is no approval.
    gh.world.comments.get(41)!.forEach((one) => {
      one.user.login = 'someone-else';
    });
    pull.head = HEAD;
    f.out.length = 0;
    expect(f.file()).toBe(1);
    expect(f.out[0]).toMatch(/has no owner approval/);
    expect(gh.world.creates).toBe(0);
  });

  test("an issue another account opened with a task's marker is not the filed task", () => {
    const gh = github();
    approve(gh);
    // An outsider opens an issue with a valid marker before the run.
    gh.world.issues.set(42, {
      number: 42,
      id: 9042,
      title: 'Read the settings through one module',
      body: `${taskMarker('41', 'read-model')}\nAnything.`,
      labels: [],
      state: 'open',
      state_reason: null,
      parent: null,
      updated: gh.world.tick(),
      author: 'outsider',
    });
    gh.world.next = 43;
    const f = filing(gh);
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    expect(
      filedTasks(gh)
        .filter((issue) => readTaskMarker(issue.body)!.key === 'read-model')
        .map((issue) => issue.number),
    ).toEqual([42, 43]);
    // Not attached, not closed, not named in the record or a Depends on line.
    expect(gh.world.issues.get(42)).toMatchObject({
      parent: null,
      state: 'open',
    });
    expect(gh.world.issues.get(43)!.parent).toBe(41);
    expect(readFiled(goalComments(gh).at(-1)!.body)?.issues).toEqual([
      '44',
      '43',
      '45',
    ]);
    expect(issueBodyDependencies(gh.world.issues.get(44)!.body)).toEqual([
      '43',
    ]);
    // A second run still files nothing and leaves the outsider's issue alone.
    const again = filing(gh);
    expect(again.file()).toBe(0);
    expect(again.out.at(-1)).toBe(
      'nothing to file: every task of goal #41 is filed',
    );
    expect(gh.world.issues.get(42)!.state).toBe('open');
  });

  test('shows what it would file first, and files nothing without --yes', () => {
    const gh = github();
    approve(gh);
    const f = filing(gh, false);
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(0);
    expect(goalComments(gh)).toHaveLength(1);
    expect(f.out).toEqual([
      `goal #41: ${REPO}#7 at aaaaaaaa (${PLAN_PATH}), approved from the owner's shell`,
      '  new    read-model     role:backend size:M wave:factory epic:SET   Read the settings through one module',
      '  new    settings-page  role:frontend size:S wave:factory epic:SET  Show the settings on one page  (after read-model)',
      '  new    docs           role:backend size:S wave:factory epic:SET   Document the settings page  (after settings-page, read-model)',
      'run crewmill goal file 41 --yes to file 3 issues',
    ]);
  });

  test('files one issue per task under the goal, and a second run files nothing new', () => {
    const gh = github();
    approve(gh);
    const f = filing(gh);
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    const tasks = byKey(gh);
    const model = tasks.get('read-model')!;
    const page = tasks.get('settings-page')!;
    const docs = tasks.get('docs')!;
    expect([model.number, page.number, docs.number]).toEqual([42, 43, 44]);
    expect(model).toMatchObject({
      title: 'Read the settings through one module',
      labels: ['role:backend', 'size:M', 'wave:factory', 'epic:SET'].map(
        (name) => ({ name }),
      ),
      parent: 41,
      state: 'open',
    });
    expect(model.body).toBe(
      [
        taskMarker('41', 'read-model'),
        `A task of goal #41, planned in pull request #7 (\`${PLAN_PATH}\` at \`aaaaaaaa\`, task \`read-model\`).`,
        '',
        '## Acceptance criteria',
        '',
        '- Every settings read goes through the module.',
        '- The old readers are gone.',
        '',
      ].join('\n'),
    );
    expect(issueBodyDependencies(model.body)).toEqual([]);
    expect(issueBodyDependencies(page.body)).toEqual(['42']);
    expect(issueBodyDependencies(docs.body)).toEqual(['43', '42']);
    expect(page.labels.map((one) => one.name)).toEqual([
      'role:frontend',
      'size:S',
      'wave:factory',
      'epic:SET',
    ]);
    const record = goalComments(gh).at(-1)!.body;
    // The record lists the issues in the plan's order.
    expect(readFiled(record)).toEqual({
      head: HEAD,
      issues: ['43', '42', '44'],
    });
    expect(record).toContain('Goal #41 closes when its last task closes.');
    expect(f.out.slice(-4)).toEqual([
      'filed #42 read-model: Read the settings through one module',
      'filed #43 settings-page: Show the settings on one page',
      'filed #44 docs: Document the settings page',
      'goal #41: its 3 tasks are filed; it closes when its last task closes',
    ]);

    // The second run reads what the first filed and files nothing.
    const comments = goalComments(gh).length;
    f.out.length = 0;
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    expect(goalComments(gh)).toHaveLength(comments);
    expect(f.out.slice(1)).toEqual([
      '  #42    read-model     filed',
      '  #43    settings-page  filed',
      '  #44    docs           filed',
      'nothing to file: every task of goal #41 is filed',
    ]);
  });

  test('a rerun before the issue list catches up finds the tasks under the goal', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    // GitHub's issue list lags its writes by seconds; the sub-issues do not.
    for (const number of [42, 43, 44]) gh.world.unlisted.add(number);
    const f = filing(gh);
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    expect(f.out.at(-1)).toBe(
      'nothing to file: every task of goal #41 is filed',
    );
  });

  test('a second issue for a task is closed, so no second builder takes it', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const first = gh.world.issues.get(43)!;
    gh.world.issues.set(45, {
      ...structuredClone(first),
      number: 45,
      id: 9045,
      updated: gh.world.tick(),
    });
    gh.world.next = 46;
    const dry = filing(gh, false);
    expect(dry.file()).toBe(0);
    expect(dry.out.slice(-2)).toEqual([
      '  #45    settings-page  a second issue for the task, to close; #43 is the one filed',
      'run crewmill goal file 41 --yes to close 1 second issue',
    ]);
    expect(gh.world.issues.get(45)!.state).toBe('open');
    const f = filing(gh);
    expect(f.file()).toBe(0);
    expect(gh.world.issues.get(45)).toMatchObject({
      state: 'closed',
      state_reason: 'not planned',
    });
    expect(gh.world.comments.get(45)!.at(-1)!.body).toBe(
      'A second issue for task `settings-page` of goal #41; #43 is the one filed.',
    );
    expect(gh.world.creates).toBe(3);
    // The record still names the first, and a closed second issue is quiet.
    expect(readFiled(goalComments(gh).at(-1)!.body)?.issues).toEqual([
      '43',
      '42',
      '44',
    ]);
    const again = filing(gh);
    expect(again.file()).toBe(0);
    expect(again.out.at(-1)).toBe(
      'nothing to file: every task of goal #41 is filed',
    );
  });

  test('a create whose answer was lost is found again and the rest filed', () => {
    const gh = github();
    approve(gh);
    const f = filing(gh);
    gh.world.loseCreate = true;
    expect(f.file()).toBe(1);
    expect(f.out.at(-1)).toBe(
      'crewmill goal file: read-model could not be filed: could not create issue in ' +
        `${REPO}: timed out after 10000 ms; run the same command again, which files only what is missing`,
    );
    expect(gh.world.creates).toBe(1);
    expect(gh.world.issues.get(42)!.parent).toBeNull();

    f.out.length = 0;
    expect(f.file()).toBe(0);
    expect(f.out).toContain(
      '  #42    read-model     filed, not under the goal yet',
    );
    expect(f.out).toContain('#42 read-model: put under goal #41');
    expect(gh.world.creates).toBe(3);
    expect(gh.world.issues.get(42)!.parent).toBe(41);
    expect(
      filedTasks(gh)
        .map((issue) => `${issue.number}:${readTaskMarker(issue.body)!.key}`)
        .sort(),
    ).toEqual(['42:read-model', '43:settings-page', '44:docs']);
    expect(issueBodyDependencies(gh.world.issues.get(44)!.body)).toEqual([
      '43',
      '42',
    ]);
    expect(readFiled(goalComments(gh).at(-1)!.body)?.issues).toEqual([
      '43',
      '42',
      '44',
    ]);
  });

  test('a link that fails once is tried again, and every task is filed in one run', () => {
    const gh = github();
    approve(gh);
    const f = filing(gh);
    gh.world.failAttach = 1;
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    expect(
      [42, 43, 44].map((number) => gh.world.issues.get(number)!.parent),
    ).toEqual([41, 41, 41]);
    expect(readFiled(goalComments(gh).at(-1)!.body)?.issues).toEqual([
      '43',
      '42',
      '44',
    ]);
    expect(f.out.at(-1)).toBe(
      'goal #41: its 3 tasks are filed; it closes when its last task closes',
    );
  });

  test('a filed issue whose link keeps failing is put under the goal by its number, not filed again', () => {
    const gh = github();
    approve(gh);
    const f = filing(gh);
    // Both tries of the create's own link fail; the try at the end of the run takes.
    gh.world.failAttach = 2;
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    expect(f.out.slice(-5)).toEqual([
      'filed #42 read-model: Read the settings through one module (not under goal #41 yet: could not attach #42 to parent #41: HTTP 502: Bad Gateway)',
      'filed #43 settings-page: Show the settings on one page',
      'filed #44 docs: Document the settings page',
      '#42 read-model: put under goal #41',
      'goal #41: its 3 tasks are filed; it closes when its last task closes',
    ]);
    expect(gh.world.issues.get(42)!.parent).toBe(41);
    // The tasks that wait for it name the issue that was filed.
    expect(issueBodyDependencies(gh.world.issues.get(43)!.body)).toEqual([
      '42',
    ]);
    expect(readFiled(goalComments(gh).at(-1)!.body)?.issues).toEqual([
      '43',
      '42',
      '44',
    ]);
  });

  test('while links keep failing, the issues are filed once, nothing is recorded, and a rerun puts them under the goal', () => {
    const gh = github();
    approve(gh);
    const f = filing(gh);
    const comments = goalComments(gh).length;
    gh.world.failAttach = 1000;
    expect(f.file()).toBe(1);
    expect(gh.world.creates).toBe(3);
    expect(
      [42, 43, 44].map((number) => gh.world.issues.get(number)!.parent),
    ).toEqual([null, null, null]);
    expect(f.out.at(-1)).toBe(
      'crewmill goal file: #42 (read-model), #43 (settings-page) and #44 (docs) are filed but could not be put under goal #41; run the same command again, which puts them under the goal',
    );
    // No record names tasks that are not under the goal.
    expect(goalComments(gh)).toHaveLength(comments);
    // No issue was closed to undo the create: the filed issue is the task.
    expect(filedTasks(gh).every((issue) => issue.state === 'open')).toBe(true);

    gh.world.failAttach = 0;
    f.out.length = 0;
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(3);
    expect(f.out).toEqual(
      expect.arrayContaining([
        '#42 read-model: put under goal #41',
        '#43 settings-page: put under goal #41',
        '#44 docs: put under goal #41',
      ]),
    );
    expect(
      [42, 43, 44].map((number) => gh.world.issues.get(number)!.parent),
    ).toEqual([41, 41, 41]);
    expect(readFiled(goalComments(gh).at(-1)!.body)?.issues).toEqual([
      '43',
      '42',
      '44',
    ]);
  });

  test('a new approved head files only its new task and records every task', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const pull = gh.world.pulls.get(PULL)!;
    pull.head = NEXT_HEAD;
    pull.plans.set(NEXT_HEAD, PLAN_MORE);
    approve(gh);
    const f = filing(gh);
    expect(f.file()).toBe(0);
    expect(gh.world.creates).toBe(4);
    expect(byKey(gh).get('export')).toMatchObject({ number: 45, parent: 41 });
    expect(readFiled(goalComments(gh).at(-1)!.body)).toEqual({
      head: NEXT_HEAD,
      issues: ['43', '42', '44', '45'],
    });
  });

  test('a task a newer head drops stays as it was filed', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const pull = gh.world.pulls.get(PULL)!;
    pull.head = NEXT_HEAD;
    pull.plans.set(
      NEXT_HEAD,
      PLAN.slice(0, PLAN.indexOf('  - key: docs')) + '```\n',
    );
    approve(gh);
    const f = filing(gh);
    expect(f.file()).toBe(0);
    expect(f.out.slice(1)).toEqual([
      '  #42    read-model     filed',
      '  #43    settings-page  filed',
      '  #44    docs           filed from an earlier head and not in this plan; left as it is',
      'goal #41: its 2 tasks are filed; it closes when its last task closes',
    ]);
    expect(gh.world.issues.get(44)!.state).toBe('open');
    expect(readFiled(goalComments(gh).at(-1)!.body)).toEqual({
      head: NEXT_HEAD,
      issues: ['43', '42'],
    });
  });

  test("the plan's wave, else the first starting wave, and a note when the wave does not start", () => {
    const gh = github();
    approve(gh);
    const f = filing(gh, false, { ...LABELS, startWaves: ['alpha'] });
    expect(f.file()).toBe(0);
    expect(f.out[1]).toContain('wave:alpha');
    const pull = gh.world.pulls.get(PULL)!;
    pull.plans.set(HEAD, PLAN.replace('epic: SET', 'wave: later'));
    const g = filing(gh, false, { ...LABELS, startWaves: ['alpha'] });
    expect(g.file()).toBe(0);
    expect(g.out[1]).toBe(
      '  note: wave later is not in task.startWaves (alpha), so no builder starts on them until it is',
    );
    expect(g.out[2]).toBe(
      '  new    read-model     role:backend size:M wave:later   Read the settings through one module',
    );
  });
});

describe('the filed issues and the goal', () => {
  function collected(gh: World) {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('goal-file-') });
    const now = new Date('2026-12-25T12:00:00Z');
    let at = now.getTime();
    // Each pass is a later tick, as the collect schedule runs them.
    const sync = () => {
      const [result] = collect([backlog], {
        paths,
        run: gh.run,
        now: () => new Date((at += 10 * 60_000)),
      });
      expect(result?.ok).toBe(true);
      return current(paths);
    };
    return { paths, now, sync };
  }

  test('ignores an outsider marker and keeps the first issue from the factory login', () => {
    const gh = github();
    const { sync } = collected(gh);
    const marker = taskMarker('41', 'read-model');
    for (const number of [44, 43, 42]) {
      gh.world.issues.set(number, {
        ...gh.world.issues.get(41)!,
        number,
        id: 9000 + number,
        labels: [],
        body: marker,
        author: number === 42 ? 'outsider' : LOGIN.toUpperCase(),
      });
    }
    expect(sync().subjects['issue:41']?.fields.goal_plan).toMatchObject({
      steps: [[{ issue: '43' }], [{}], [{}]],
    });
    gh.world.issues.delete(43);
    gh.world.issues.delete(44);
    expect(sync().subjects['issue:41']?.fields.goal_plan).toMatchObject({
      steps: [[{ issue: null, state: 'planned' }], [{}], [{}]],
    });
  });

  test.each([{ from: 'other/shop' }, { author: 'outsider' }])(
    'ignores an untrusted design %o',
    (override) => {
      const gh = github();
      Object.assign(gh.world.pulls.get(PULL)!, override);
      expect(
        collected(gh).sync().subjects['issue:41']?.fields.goal_plan,
      ).toBeUndefined();
    },
  );

  test('rejects a design that moved after filing before the collector read it', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    gh.world.pulls.get(PULL)!.head = NEXT_HEAD;
    gh.world.pulls.get(PULL)!.plans.set(NEXT_HEAD, PLAN_MORE);
    expect(collected(gh).sync().subjects['issue:41']?.fields.goal_plan).toEqual(
      { error: 'The design head has changed since the tasks were filed.' },
    );
  });

  test('a builder can take the design until filing, then the goal waits through closure', () => {
    const gh = github();
    gh.world.issues.get(41)!.labels.push({ name: 'role:backend' });
    const { now, sync } = collected(gh);
    const offered = () =>
      candidates(sync(), 'backend-a', now).map(({ id }) => id);
    expect(offered()).toContain('41');
    approve(gh);
    expect(offered()).toContain('41');
    expect(filing(gh).file()).toBe(0);
    const report = () =>
      statusLines({
        state: sync(),
        now,
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      }).join('\n');
    expect(offered()).not.toContain('41');
    expect(report()).toContain('Goal #41 waiting for tasks (3 open)');
    for (const id of [42, 43, 44]) {
      gh.world.issues.get(id)!.state = 'closed';
      gh.world.issues.get(id)!.state_reason = 'completed';
      expect(report()).toContain(
        `Goal #41 waiting for tasks (${44 - id} open)`,
      );
    }
    expect(offered()).not.toContain('41');
    gh.world.issues.get(41)!.state = 'closed';
    expect(report()).not.toContain('Goal #41 waiting');
  });

  test('an outsider cannot stop design work by copying a filing marker', () => {
    const gh = github();
    gh.world.issues.get(41)!.labels.push({ name: 'role:backend' });
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const comment = goalComments(gh).at(-1)!;
    expect(readFiled(comment.body)).toBeTruthy();
    comment.user.login = 'someone-else';
    const { now, sync } = collected(gh);
    const state = sync();
    expect(state.subjects['issue:41']!.fields.goal_tasks).toBeUndefined();
    expect(candidates(state, 'backend-a', now).map(({ id }) => id)).toContain(
      '41',
    );
  });

  test('isolates an unreadable design from other backlog observations', () => {
    const gh = github();
    gh.world.issues.get(41)!.labels.push({ name: 'role:backend' });
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    gh.world.pulls.delete(PULL);
    const { now, sync } = collected(gh);
    const state = sync();
    expect(state.subjects['issue:41']!.fields.goal_tasks).toEqual([
      '43',
      '42',
      '44',
    ]);
    expect(
      candidates(state, 'backend-a', now).map(({ id }) => id),
    ).not.toContain('41');
    expect(state.subjects['issue:41']?.fields.goal_plan).toEqual({
      error: 'Could not refresh the goal plan.',
    });
    expect(state.subjects['issue:42']?.fields.backlog).toBe(true);
  });

  test('retains an immutable filed graph during a transient record failure and recovers its status', () => {
    const gh = github();
    gh.world.issues.get(41)!.labels.push({ name: 'role:backend' });
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const { sync, now } = collected(gh);
    const plan = () => sync().subjects['issue:41']?.fields.goal_plan;
    const original = plan();
    expect(original).toMatchObject({ filed: true, head: HEAD });
    gh.world.pulls.delete(PULL);
    const run = gh.run;
    gh.run = (command, args) =>
      args[1] === 'user' ? failed('unavailable') : run(command, args);
    expect(plan()).toEqual(original);
    const stale = sync();
    expect(stale.subjects['issue:41']!.fields.goal_tasks).toEqual([
      '43',
      '42',
      '44',
    ]);
    expect(
      candidates(stale, 'backend-a', now).map(({ id }) => id),
    ).not.toContain('41');
    gh.run = run;
    gh.world.issues.get(42)!.state = 'closed';
    gh.world.issues.get(42)!.state_reason = 'completed';
    expect(plan()).toMatchObject({ steps: [[{ state: 'done' }], [{}], [{}]] });
  });

  test('removes the graph when an open goal loses its label', () => {
    const gh = github();
    gh.world.issues.get(41)!.labels.push({ name: 'role:backend' });
    const { sync, now } = collected(gh);
    expect(sync().subjects['issue:41']?.fields.goal_plan).toMatchObject({
      pull: PULL,
    });
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    expect(sync().subjects['issue:41']!.fields.goal_tasks).toEqual([
      '43',
      '42',
      '44',
    ]);
    gh.world.issues.get(41)!.labels = [{ name: 'role:backend' }];
    const state = sync();
    const issue = state.subjects['issue:41']!;
    expect(issue.fields.goal_tasks).toBeUndefined();
    expect(candidates(state, 'backend-a', now).map(({ id }) => id)).toContain(
      '41',
    );
    expect(issue.state).toBe('open');
    expect(issue.fields.goal_plan).toBeUndefined();
  });

  test('checks the final diagnostic after truncation creates a credential-shaped suffix', () => {
    const gh = github();
    const plans = gh.world.pulls.get(PULL)!.plans;
    // The last missing key is 38 hex digits. Cropping it to 37 makes the
    // final text fail the event guard even though every line passed alone.
    const last = 'a'.repeat(38);
    const invalid = (width: number) =>
      PLAN.replace(
        'depends: [read-model]',
        'depends: [' +
          ['m', 'n', 'o', 'p']
            .map((key) => key.repeat(width))
            .concat(last)
            .join(', ') +
          ']',
      );
    const report = (width: number) =>
      checkPlan(invalid(width))
        .errors.map((e) => PLAN_PATH + ':' + e.line + ': ' + e.message)
        .join('\n');
    const gap = 500 - 37 - report(1).indexOf(last);
    const names = ['m', 'n', 'o', 'p'].map((key, i) =>
      key.repeat(1 + Math.floor(gap / 4) + (i < gap % 4 ? 1 : 0)),
    );
    const source = PLAN.replace(
      'depends: [read-model]',
      'depends: [' + [...names, last].join(', ') + ']',
    );
    const lines = checkPlan(source).errors.map(
      (e) => PLAN_PATH + ':' + e.line + ': ' + e.message,
    );
    expect(lines.join('\n').indexOf(last)).toBe(463);
    plans.set(HEAD, source);
    expect(collected(gh).sync().subjects['issue:41']?.fields.goal_plan).toEqual(
      { error: 'Invalid plan' },
    );
  });

  test('keeps credential-like titles and diagnostics out of the fold', () => {
    const gh = github();
    const { sync } = collected(gh);
    const graph = () => sync().subjects['issue:41']?.fields.goal_plan;
    const plans = gh.world.pulls.get(PULL)!.plans;
    const sample = 'a'.repeat(37);
    plans.set(HEAD, PLAN.replace('Show the settings on one page', sample));
    expect(graph()).toEqual({ error: 'A task title contains sensitive text.' });
    plans.set(
      HEAD,
      PLAN.replace('depends: [read-model]', 'depends: [' + sample + ']'),
    );
    expect(graph()).toEqual({ error: 'Invalid plan' });
  });

  test('shows a draft validation error and clears a removed plan', () => {
    const gh = github();
    const { sync } = collected(gh);
    const plan = () => sync().subjects['issue:41']?.fields.goal_plan;
    expect(plan()).toMatchObject({
      critical: ['read-model', 'settings-page', 'docs'],
    });
    const pull = gh.world.pulls.get(PULL)!;
    pull.plans.set(
      HEAD,
      PLAN.replace('depends: [read-model]', 'depends: [docs]'),
    );
    const error = checkPlan(pull.plans.get(HEAD)!).errors[0]!;
    expect(plan()).toMatchObject({
      error: PLAN_PATH + ':' + error.line + ': ' + error.message,
    });
    pull.plans.set(HEAD, 'Only prose.');
    expect(plan()).toBeUndefined();
  });

  test('matches the task PR by its issue and ignores a foreign head', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const { paths, sync } = collected(gh);
    sync();
    collect(
      [
        {
          name: 'github',
          collect: () => ({
            observations: [42, 43].map((n) => ({
              subject: 'pr:' + n,
              state: 'review',
              fields: { closes: [42], foreign_head: n === 43 },
            })),
          }),
        },
      ],
      { paths, run: gh.run, now: () => new Date('2026-12-25T12:15:00Z') },
    );
    expect(sync().subjects['issue:41']?.fields.goal_plan).toMatchObject({
      steps: [[{ pr: '42', state: 'running' }], [{ pr: null }], [{ pr: null }]],
    });
  });

  test('folds the filed goal and dependencies with the CLI critical path', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const { sync } = collected(gh);
    const graph = () => sync().subjects['issue:41']?.fields.goal_plan;
    expect(graph()).toMatchObject({
      critical: ['read-model', 'settings-page', 'docs'],
      steps: [
        [
          {
            key: 'read-model',
            role: 'backend',
            size: 'M',
            state: 'next',
            issue: '42',
          },
        ],
        [{ key: 'settings-page', depends: ['read-model'], issue: '43' }],
        [
          {
            key: 'docs',
            depends: ['settings-page', 'read-model'],
            issue: '44',
          },
        ],
      ],
    });
    gh.world.issues.get(42)!.state = 'closed';
    gh.world.issues.get(42)!.state_reason = 'completed';
    expect(graph()).toMatchObject({ steps: [[{ state: 'done' }], [{}], [{}]] });
  });

  test('are dispatched like any other task: the first by its role, the rest once their dependencies close', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const { now, sync } = collected(gh);
    const state = sync();
    expect(state.subjects['issue:42']?.fields).toMatchObject({
      task_role: 'backend',
      size: 'M',
      wave: 'factory',
      epic: 'SET',
      issue_parent: '41',
      backlog: true,
    });
    expect(state.subjects['issue:43']?.fields.waiting_for_issues).toEqual([
      '42',
    ]);
    // The goal is seen, outside the backlog, so no builder takes it.
    expect(state.subjects['issue:41']?.fields).toMatchObject({
      goal: true,
      backlog: false,
    });
    expect(state.subjects['issue:41']?.fields.task_role).toBeUndefined();
    // As for any task, a slot of any role may take it (its own role first),
    // and a task waits for the tasks its Depends on line names.
    for (const slot of ['backend-a', 'frontend-a'])
      expect(candidates(state, slot, now).map(({ id }) => id)).toEqual(['42']);

    gh.world.issues.get(42)!.state = 'closed';
    gh.world.issues.get(42)!.state_reason = 'completed';
    const next = sync();
    expect(next.subjects['issue:44']?.fields.waiting_for_issues).toEqual([
      '43',
    ]);
    for (const slot of ['backend-a', 'frontend-a'])
      expect(candidates(next, slot, now).map(({ id }) => id)).toEqual(['43']);
  });

  test('the goal closes when its last task closes', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    const { paths, now, sync } = collected(gh);
    sync();
    const close = () => {
      gh.world.calls.length = 0;
      return closeTasks({
        paths,
        run: gh.run,
        now,
        write: true,
        store: gh.store,
      });
    };
    for (const number of [42, 43]) {
      gh.world.issues.get(number)!.state = 'closed';
      gh.world.issues.get(number)!.state_reason = 'completed';
    }
    // The collector still sees #44 open: no goal is closable, and no call is made.
    expect(closableGoals(sync())).toEqual([]);
    expect(close()).toEqual({ lines: [], failed: false });
    expect(gh.world.calls).toEqual([]);

    gh.world.issues.get(44)!.state = 'closed';
    gh.world.issues.get(44)!.state_reason = 'not_planned';
    expect(closableGoals(sync()).map(({ id }) => id)).toEqual(['41']);
    expect(close()).toEqual({
      lines: ['close-tasks: goal #41 closed: #42, #43, #44'],
      failed: false,
    });
    expect(gh.world.issues.get(41)).toMatchObject({
      state: 'closed',
      state_reason: 'completed',
    });
    expect(goalComments(gh).at(-1)!.body).toBe(
      'The factory closed this goal because all its tasks are closed (#42, #43, #44).',
    );
    // Once the collector sees the goal closed it is not read again.
    expect(sync().subjects['issue:41']?.state).toBe('closed');
    expect(closableGoals(current(paths))).toEqual([]);
  });

  test('a goal is not closed while a filed task is open or its approved head is not filed', () => {
    const gh = github();
    approve(gh);
    expect(filing(gh).file()).toBe(0);
    for (const issue of gh.world.issues.values())
      if (issue.parent === 41) issue.state = 'closed';
    // A task filed and closed outside the sub-issues still counts.
    gh.world.issues.get(44)!.parent = null;
    gh.world.issues.get(44)!.state = 'open';
    expect(goalClosing(gh.store, GOAL, LOGIN)).toEqual({
      close: false,
      why: '#44 still open',
    });
    gh.world.issues.get(44)!.state = 'closed';
    expect(goalClosing(gh.store, GOAL, LOGIN)).toEqual({
      close: true,
      issues: ['42', '43', '44'],
    });
    // The owner approved a new head whose tasks are not filed yet.
    const pull = gh.world.pulls.get(PULL)!;
    pull.head = NEXT_HEAD;
    pull.plans.set(NEXT_HEAD, PLAN_MORE);
    approve(gh);
    expect(goalClosing(gh.store, GOAL, LOGIN)).toEqual({
      close: false,
      why: 'the tasks of its approved design are not all filed',
    });
  });
});

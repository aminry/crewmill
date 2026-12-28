// Goal mode's first half (goal/goal.ts): `crewmill goal` opens exactly one
// goal issue through the task store and tells the lead, and `crewmill goal
// check` checks a design pull request at its head and posts the result as a
// commit status. GitHub is a fake behind the real GitHub Issues task store, so
// every call the command makes is the one it makes against GitHub.
import { goalRequest } from '../dashboard/src/goals.ts';
import { describe, expect, test } from 'vitest';
import {
  checkDesignPull,
  goalBody,
  goalCallerProblem,
  goalMarker,
  goalMessage,
  goalTitle,
  GOAL_LABEL,
  GOAL_STATUS,
  openGoal,
  parsePullRef,
  planShape,
  type DesignCheckDeps,
} from '../goal/goal.ts';
import { checkPlan, MAX_PLAN } from '../goal/plan.ts';

const clipped = (text: string) =>
  text.length <= 140 ? text : `${text.slice(0, 137)}...`;
import type { PublicTextGuard } from '../public-text.ts';
import type { Runner } from '../runner.ts';
import { taskStore } from '../task-store/index.ts';

const REPO = 'acme/shop';
const HEAD = 'c'.repeat(40);
const GUARD: PublicTextGuard = { factoryRepo: undefined, terms: [] };
const ROLES = ['backend', 'frontend'];

interface Issue {
  number: number;
  id: number;
  title: string;
  body: string;
  labels: { name: string }[];
  state: 'open' | 'closed';
}

const ok = (data: unknown) => ({
  code: 0,
  stdout: typeof data === 'string' ? data : JSON.stringify(data),
  stderr: '',
});
const failed = (stderr: string) => ({ code: 1, stdout: '', stderr });
const field = (args: readonly string[], name: string) =>
  args
    .filter((_, at) => args[at - 1] === '-f')
    .find((one) => one.startsWith(`${name}=`))
    ?.slice(name.length + 1);

function github() {
  const world = {
    issues: new Map<number, Issue>(),
    next: 41,
    creates: 0,
    /** A create GitHub makes but whose answer times out. */
    createTimesOut: false,
    pull: {
      state: 'open',
      body: 'Refs: issue 41\n',
      head: { sha: HEAD },
    } as { state: string; body: string | null; head: { sha: string } },
    files: new Map<string, string>(),
    removed: [] as string[],
    statuses: [] as Record<string, string>[],
    statusFails: false,
    /** The head a later read of the pull request sees: a push while it was read. */
    movedTo: null as string | null,
    pullReads: 0,
    calls: [] as string[][],
  };
  const run: Runner = (command, args) => {
    expect(command).toBe('gh');
    world.calls.push(args);
    if (args[0] === 'issue' && args[1] === 'list') {
      const label = args[args.indexOf('--label') + 1];
      return ok(
        [...world.issues.values()]
          .filter(
            (issue) =>
              issue.state === 'open' &&
              issue.labels.some((one) => one.name === label),
          )
          .reverse(),
      );
    }
    const endpoint = args.find((one) => one.startsWith('repos/'))!;
    if (endpoint === `repos/${REPO}/issues` && args.includes('POST')) {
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
      };
      world.issues.set(number, issue);
      return world.createTimesOut
        ? failed('timed out after 10000 ms')
        : ok(issue);
    }
    const issue = /^repos\/acme\/shop\/issues\/(\d+)$/.exec(endpoint);
    if (issue) {
      const found = world.issues.get(Number(issue[1]));
      return found ? ok(found) : failed('HTTP 404: Not Found');
    }
    if (endpoint === `repos/${REPO}/pulls/7`) {
      world.pullReads += 1;
      return ok(
        world.pullReads > 1 && world.movedTo
          ? { ...world.pull, head: { sha: world.movedTo } }
          : world.pull,
      );
    }
    if (endpoint === `repos/${REPO}/pulls/7/files?per_page=100`) {
      expect(args).toContain('--paginate');
      return ok(
        [...world.files.keys()]
          .filter((path) => !world.removed.includes(path))
          .map((path) => `${path}\n`)
          .join(''),
      );
    }
    const content = new RegExp(
      `^repos/acme/shop/contents/(.+)\\?ref=${HEAD}$`,
    ).exec(endpoint);
    if (content) {
      expect(args).toContain('Accept: application/vnd.github.raw+json');
      const text = world.files.get(content[1]!);
      return text === undefined ? failed('HTTP 404') : ok(text);
    }
    if (endpoint === `repos/${REPO}/statuses/${HEAD}`) {
      expect(args.slice(0, 3)).toEqual(['api', '--method', 'POST']);
      if (world.statusFails) return failed('HTTP 403: Resource not accessible');
      world.statuses.push({
        state: field(args, 'state')!,
        context: field(args, 'context')!,
        description: field(args, 'description')!,
        target_url: field(args, 'target_url')!,
      });
      return ok({});
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const store = taskStore(run, { repo: REPO, guard: GUARD });
  return { world, run, store };
}

function opening(world = github()) {
  const out: string[] = [];
  const sent: string[] = [];
  let sendCode = 0;
  const deps = {
    store: world.store,
    roles: ROLES,
    send: (message: string) => {
      sent.push(message);
      return sendCode
        ? { code: 1, error: 'the lead is archived' }
        : { code: 0 };
    },
    out: (line: string) => out.push(line),
  };
  return {
    ...world,
    out,
    sent,
    deps,
    failSend: () => {
      sendCode = 1;
    },
  };
}

const OUTCOME =
  'Owners can see every setting and where it comes from on one page.\n\nToday they read three files.';

test('the dashboard retries a failed notification against the open issue', () => {
  const gh = opening();
  const deps = { ...gh.deps, run: gh.run, askState: () => null };
  const create = { kind: 'create' } as const;
  expect(goalRequest(deps, create, OUTCOME, () => ({ code: 1 }))).toMatchObject(
    { status: 502, body: { issue: '41' } },
  );
  expect(goalRequest(deps, create, OUTCOME, gh.deps.send)).toMatchObject({
    status: 200,
    body: { issue: '41' },
  });
  expect(gh.world.creates).toBe(1);
  expect(gh.sent).toEqual([goalMessage(REPO, gh.store.get('41')!)]);
});

describe('crewmill goal', () => {
  test('opens exactly one goal issue labelled goal and tells the lead', () => {
    const { world, store, out, sent, deps } = opening();
    expect(openGoal(deps, OUTCOME)).toBe(0);
    expect(world.creates).toBe(1);
    const [issue] = [...world.issues.values()];
    expect(issue).toMatchObject({
      number: 41,
      title:
        'Goal: Owners can see every setting and where it comes from on one page.',
      labels: [{ name: GOAL_LABEL }],
    });
    expect(issue!.body).toBe(goalBody(OUTCOME, REPO, ROLES));
    expect(issue!.body.startsWith(goalMarker(OUTCOME))).toBe(true);
    expect(issue!.body).toContain(`\n## Outcome\n\n${OUTCOME}\n`);
    expect(sent).toEqual([goalMessage(REPO, store.get('41')!)]);
    expect(sent[0]).toMatch(
      /^GOAL: issue #41 "Goal: Owners can see every setting/,
    );
    expect(sent[0]).toContain(`crewmill goal check '${REPO}#<pr>'`);
    expect(out).toEqual([
      'goal opened: #41 Goal: Owners can see every setting and where it comes from on one page.',
      `https://github.com/${REPO}/issues/41`,
    ]);
  });

  test('the format the goal issue shows is a valid task block for the project', () => {
    const body = goalBody(OUTCOME, REPO, ROLES);
    // The example sits inside a ````markdown fence; unwrapped, it checks.
    const example = /````markdown\n([\s\S]*?)\n````/.exec(body)![1]!;
    expect(checkPlan(example, { roles: ROLES }).errors).toEqual([]);
    expect(checkPlan(example).tasks.map((task) => task.role)).toEqual([
      'backend',
      'backend',
    ]);
    // And the goal issue itself carries no task block a check would read.
    expect(checkPlan(body).block).toBeNull();
    expect(body).not.toMatch(/^Depends on:/m);
  });

  test('a second run for the same outcome tells the lead again and opens nothing', () => {
    const { world, out, sent, deps } = opening();
    expect(openGoal(deps, OUTCOME)).toBe(0);
    out.length = 0;
    // The same outcome with other line endings and outer space is the same goal.
    expect(openGoal(deps, `\n${OUTCOME.replace(/\n/g, '\r\n')}  \n`)).toBe(0);
    expect(world.creates).toBe(1);
    expect(sent).toHaveLength(2);
    expect(out[0]).toBe(
      'goal already open: #41 Goal: Owners can see every setting and where it comes from on one page.',
    );
    // Another outcome is another goal.
    expect(openGoal(deps, 'A second outcome.')).toBe(0);
    expect(world.creates).toBe(2);
  });

  test('a create whose answer was lost finds the issue GitHub opened', () => {
    const { world, out, deps } = opening();
    world.createTimesOut = true;
    expect(openGoal(deps, OUTCOME)).toBe(0);
    expect(world.creates).toBe(1);
    expect(out[0]).toMatch(/^goal opened: #41 /);
  });

  test('a create that failed is reported, and nothing is sent', () => {
    const { world, run, out, sent, deps } = opening();
    const refused: Runner = (command, args) =>
      args.includes('POST')
        ? failed('HTTP 403: forbidden')
        : run(command, args);
    const store = taskStore(refused, { repo: REPO, guard: GUARD });
    expect(openGoal({ ...deps, store }, OUTCOME)).toBe(1);
    expect(world.creates).toBe(0);
    expect(sent).toEqual([]);
    expect(out).toEqual([
      `crewmill goal: the goal issue could not be opened in ${REPO}: could not create issue in ${REPO}: HTTP 403: forbidden`,
    ]);
  });

  test('a lead that was not told fails the run and says to run it again', () => {
    const { world, out, deps, failSend } = opening();
    failSend();
    expect(openGoal(deps, OUTCOME)).toBe(1);
    expect(world.creates).toBe(1);
    expect(out.at(-1)).toBe(
      'crewmill goal: #41 is open but the lead was not told (the lead is archived); run the same command again to tell it',
    );
  });

  test("the lead's own session opens the goal and sends nothing", () => {
    const { out, sent, deps } = opening();
    expect(openGoal({ ...deps, send: null }, OUTCOME)).toBe(0);
    expect(sent).toEqual([]);
    expect(out.at(-1)).toMatch(/^this is the lead's session: plan the goal/);
  });

  test('an empty, oversized or control-character outcome opens nothing', () => {
    const { world, out, deps } = opening();
    expect(openGoal(deps, ' \n\t\n')).toBe(1);
    expect(openGoal(deps, 'x'.repeat(20_001))).toBe(1);
    expect(openGoal(deps, 'ring \u0007 the bell')).toBe(1);
    // C1 controls (U+009B is a terminal's CSI) and Unicode line breaks too,
    // as the task block's text and printable() refuse them.
    expect(openGoal(deps, 'clear \u009b2J the screen')).toBe(1);
    expect(openGoal(deps, 'one\u2028line')).toBe(1);
    expect(openGoal(deps, 'one\u2029paragraph')).toBe(1);
    expect(world.calls).toEqual([]);
    expect(out).toEqual([
      'crewmill goal: the outcome is empty',
      'crewmill goal: the outcome has 20001 characters; a goal holds at most 20000',
      'crewmill goal: the outcome holds a control character',
      'crewmill goal: the outcome holds a control character',
      'crewmill goal: the outcome holds a control character',
      'crewmill goal: the outcome holds a control character',
    ]);
  });

  test("a file's leading heading is the title, and the body does not repeat it", () => {
    const file = '# Faster checkout\n\nThe checkout takes one step.\n';
    const { world, deps } = opening();
    expect(openGoal(deps, file)).toBe(0);
    const [issue] = [...world.issues.values()];
    expect(issue!.title).toBe('Goal: Faster checkout');
    expect(issue!.body).toContain(
      '\n## Outcome\n\nThe checkout takes one step.\n\n## How this goal is planned\n',
    );
    // The marker is still made from the whole outcome.
    expect(issue!.body.startsWith(goalMarker(file.trim()))).toBe(true);
    // A heading alone is the outcome itself.
    expect(goalBody('# Faster checkout', REPO, ROLES)).toContain(
      '\n## Outcome\n\n# Faster checkout\n',
    );
  });

  test("a title is the outcome's first line, a heading's text, cut at a word", () => {
    expect(goalTitle('# Faster checkout\n\nMore text')).toBe(
      'Goal: Faster checkout',
    );
    const long = goalTitle(`${'word '.repeat(40)}end`);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long).toMatch(/^Goal: (word )+\.\.\.$|^Goal: (word )*word\.\.\.$/);
  });
});

const PLAN = [
  '# Settings on one page',
  '',
  'Why and how.',
  '',
  '```crewmill-tasks',
  'version: 1',
  'tasks:',
  '  - key: read-model',
  '    title: Read the settings through one module',
  '    role: backend',
  '    size: M',
  '    acceptance: [Every settings read goes through the module.]',
  '  - key: page',
  '    title: Show the settings on one page',
  '    role: frontend',
  '    size: S',
  '    depends: [read-model]',
  '    acceptance: [The page lists every setting.]',
  '```',
  '',
].join('\n');

function design(options: Partial<DesignCheckDeps> = {}) {
  const world = github();
  world.world.issues.set(41, {
    number: 41,
    id: 9041,
    title: 'Goal: Settings on one page',
    body: goalBody('Settings on one page', REPO, ROLES),
    labels: [{ name: GOAL_LABEL }],
    state: 'open',
  });
  world.world.issues.set(12, {
    number: 12,
    id: 9012,
    title: 'An earlier task',
    body: '',
    labels: [{ name: 'role:backend' }],
    state: 'closed',
  });
  world.world.files.set('docs/plans/settings-page.md', PLAN);
  world.world.files.set('docs/guides/settings.md', '# Settings\n');
  const out: string[] = [];
  const deps: DesignCheckDeps = {
    run: world.run,
    store: world.store,
    roles: ROLES,
    median: { median: 6.5, count: 20 },
    samples: 5,
    dryRun: false,
    out: (line) => out.push(line),
    ...options,
  };
  return { ...world, out, deps };
}

describe('crewmill goal check', () => {
  test('a valid plan posts success with the estimated cost on the exact head', () => {
    const { world, out, deps } = design();
    world.pull.body = 'Refs: issue 12\nRefs: issue 41\n';
    expect(checkDesignPull(deps, REPO, 7)).toBe(0);
    expect(world.statuses).toEqual([
      {
        state: 'success',
        context: GOAL_STATUS,
        description:
          'goal #41: 2 tasks, estimated $13.00 (2 x median $6.50 over 20 tasks)',
        target_url: `https://github.com/${REPO}/blob/${HEAD}/docs/plans/settings-page.md#L5`,
      },
    ]);
    expect(out).toEqual([
      `${REPO}#7 at cccccccc, goal #41`,
      'docs/plans/settings-page.md: 2 tasks in the crewmill-tasks block on line 5',
      '  read-model  M  backend   Read the settings through one module',
      '  page        S  frontend  Show the settings on one page  (after read-model)',
      'Critical path (2 steps): read-model -> page',
      'Step 1: width 1, seats: 1 backend',
      'Step 2: width 1, seats: 1 frontend',
      'Warning: serial plan. Check whether page needs all of read-model or can start once its interface is defined.',
      '2 tasks, estimated $13.00 (2 x median $6.50 over 20 tasks)',
      `posted ${GOAL_STATUS} on cccccccc: success, goal #41: 2 tasks, estimated $13.00 (2 x median $6.50 over 20 tasks)`,
    ]);
    // Only the plan is read, at the head the status goes on.
    expect(
      world.calls.filter((args) =>
        args.some((one) => one.includes('/contents/')),
      ),
    ).toHaveLength(1);
  });

  test('shape rejects missing dependencies and cycles and handles empty input', () => {
    const [root, page] = checkPlan(PLAN).tasks;
    expect(planShape([])).toEqual([]);
    expect(() => planShape([page!])).toThrow('unknown dependency read-model');
    expect(() => planShape([{ ...root!, depends: ['page'] }, page!])).toThrow(
      'cycle',
    );
  });

  test('a single task needs one seat without a warning', () => {
    const { world, out, deps } = design();
    world.files.set(
      'docs/plans/settings-page.md',
      PLAN.split('  - key: page')[0] + '```\n',
    );
    expect(checkDesignPull(deps, REPO, 7)).toBe(0);
    expect(world.statuses[0]?.state).toBe('success');
    expect(out).toContain('Critical path (1 step): read-model');
    expect(out).toContain('Step 1: width 1, seats: 1 backend');
    expect(out.join('\n')).not.toContain('Warning:');
  });

  test('parallel work shares a step across roles before a join', () => {
    const { world, out, deps } = design();
    world.files.set(
      'docs/plans/settings-page.md',
      PLAN.replace('    depends: [read-model]', '').replace(
        '\n```\n',
        [
          '',
          '  - key: integrate',
          '    title: Connect the page to the model',
          '    role: backend',
          '    size: M',
          '    depends: [read-model, page]',
          '    acceptance: [The page reads settings.]',
          '```',
          '',
        ].join('\n'),
      ),
    );
    expect(checkDesignPull(deps, REPO, 7)).toBe(0);
    expect(world.statuses[0]?.state).toBe('success');
    expect(out).toContain('Critical path (2 steps): read-model -> integrate');
    expect(out).toContain('Step 1: width 2, seats: 1 backend, 1 frontend');
    expect(out).toContain('Step 2: width 1, seats: 1 backend');
    expect(out.join('\n')).not.toContain('Warning:');
  });

  test('an invalid block posts failure with its line, linked to that line', () => {
    const { world, out, deps } = design();
    world.files.set(
      'docs/plans/settings-page.md',
      PLAN.replace('    size: S', '    size: XL'),
    );
    expect(checkDesignPull(deps, REPO, 7)).toBe(1);
    expect(world.statuses).toEqual([
      {
        state: 'failure',
        context: GOAL_STATUS,
        description: 'line 16: tasks[1].size must be one of S, M, L',
        target_url: `https://github.com/${REPO}/blob/${HEAD}/docs/plans/settings-page.md#L16`,
      },
    ]);
    expect(out.join('\n')).not.toMatch(/Critical path|Warning:/);
    expect(out).toContain(
      'docs/plans/settings-page.md:16: tasks[1].size must be one of S, M, L',
    );
  });

  test("a role outside the project's builder seats fails", () => {
    const { world, deps } = design({ roles: ['backend'] });
    expect(checkDesignPull(deps, REPO, 7)).toBe(1);
    expect(world.statuses[0]!.description).toBe(
      'line 15: tasks[1].role frontend is not a builder role of the project (backend)',
    );
  });

  test('the cost is unknown, not zero, under the sample count', () => {
    const { world, deps } = design({ median: null });
    expect(checkDesignPull(deps, REPO, 7)).toBe(0);
    expect(world.statuses[0]!.description).toBe(
      'goal #41: 2 tasks, cost unknown until 5 finished tasks have a known cost',
    );
  });

  test.each([
    [
      'names no goal',
      (world: ReturnType<typeof github>['world']) => {
        world.pull.body = 'Refs: issue 12\n';
      },
      'the body names no open goal issue: add "Refs: issue <goal>" for the issue labelled goal',
    ],
    [
      'names a closed goal',
      (world: ReturnType<typeof github>['world']) => {
        world.issues.get(41)!.state = 'closed';
      },
      'goal #41 is closed',
    ],
    [
      'names an issue that cannot be read',
      (world: ReturnType<typeof github>['world']) => {
        world.pull.body = 'Refs: issue 99\n';
      },
      'the body names no goal issue that could be read (#99 could not be)',
    ],
    [
      'names two goals',
      (world: ReturnType<typeof github>['world']) => {
        world.issues.set(42, { ...world.issues.get(41)!, number: 42 });
        world.pull.body = 'Refs: issue 41\nRefs: issue 42\n';
      },
      'the body names 2 goals (#41, #42): a design pull request plans one',
    ],
    [
      'changes no plan with a block',
      (world: ReturnType<typeof github>['world']) => {
        world.files.set('docs/plans/settings-page.md', '# No tasks yet\n');
      },
      'no docs/plans/<slug>.md the pull request changes carries a crewmill-tasks block',
    ],
    [
      'only removes the plan',
      (world: ReturnType<typeof github>['world']) => {
        world.removed.push('docs/plans/settings-page.md');
      },
      'no docs/plans/<slug>.md the pull request changes carries a crewmill-tasks block',
    ],
    [
      'carries two plans with a block',
      (world: ReturnType<typeof github>['world']) => {
        world.files.set('docs/plans/other.md', PLAN);
      },
      '2 plans carry a crewmill-tasks block (docs/plans/settings-page.md, docs/plans/other.md): a design pull request has one',
    ],
  ])('a pull request that %s fails', (_, change, description) => {
    const { world, out, deps } = design();
    change(world);
    expect(checkDesignPull(deps, REPO, 7)).toBe(1);
    expect(world.statuses).toEqual([
      expect.objectContaining({ state: 'failure', description }),
    ]);
    expect(out).toContain(`  ${description}`);
  });

  test('an oversized plan counts as a plan and fails with its size', () => {
    const big = `${PLAN}${' '.repeat(MAX_PLAN)}`;
    const alone = design();
    alone.world.files.set('docs/plans/settings-page.md', big);
    expect(checkDesignPull(alone.deps, REPO, 7)).toBe(1);
    expect(alone.world.statuses).toEqual([
      expect.objectContaining({
        state: 'failure',
        description: `line 1: the plan has ${big.length} characters; a plan holds at most ${MAX_PLAN}`,
      }),
    ]);
    // Beside a valid plan it is a second plan, never a pass for the first.
    const beside = design();
    beside.world.files.set('docs/plans/notes.md', big);
    expect(checkDesignPull(beside.deps, REPO, 7)).toBe(1);
    expect(beside.world.statuses[0]!.description).toBe(
      clipped(
        '2 plans carry a crewmill-tasks block (docs/plans/settings-page.md, docs/plans/notes.md): a design pull request has one',
      ),
    );
  });

  test('a pull request that moved while it was read posts nothing', () => {
    const { world, out, deps } = design();
    world.movedTo = 'd'.repeat(40);
    expect(checkDesignPull(deps, REPO, 7)).toBe(1);
    expect(world.statuses).toEqual([]);
    expect(out).toEqual([
      `crewmill goal check: ${REPO}#7 moved from cccccccc while it was read; run the check again`,
    ]);
  });

  test('a body naming more than 10 issues fails, and reads only 10', () => {
    const { world, deps } = design();
    world.pull.body = Array.from(
      { length: 12 },
      (_, at) => `Refs: issue ${at + 30}`,
    ).join('\n');
    expect(checkDesignPull(deps, REPO, 7)).toBe(1);
    expect(world.statuses[0]!.description).toBe(
      clipped(
        'the body names 12 issues on Refs lines; a design pull request names its goal and at most 10 in all',
      ),
    );
    expect(
      world.calls.filter((args) =>
        /^repos\/acme\/shop\/issues\/\d+$/.test(args[1] ?? ''),
      ),
    ).toHaveLength(10);
  });

  test('--dry-run prints the status it would post and posts none', () => {
    const { world, out, deps } = design({ dryRun: true });
    expect(checkDesignPull(deps, REPO, 7)).toBe(0);
    expect(world.statuses).toEqual([]);
    expect(out.at(-1)).toBe(
      `would post ${GOAL_STATUS}: success, goal #41: 2 tasks, estimated $13.00 (2 x median $6.50 over 20 tasks)`,
    );
  });

  test('a closed pull request or a status GitHub refuses fails the run', () => {
    const closed = design();
    closed.world.pull.state = 'closed';
    expect(checkDesignPull(closed.deps, REPO, 7)).toBe(1);
    expect(closed.out).toEqual([`crewmill goal check: ${REPO}#7 is closed`]);
    expect(closed.world.statuses).toEqual([]);

    const refused = design();
    refused.world.statusFails = true;
    expect(checkDesignPull(refused.deps, REPO, 7)).toBe(1);
    expect(refused.out.at(-1)).toBe(
      `crewmill goal check: ${GOAL_STATUS} could not be posted on cccccccc: HTTP 403: Resource not accessible`,
    );
  });

  test('a pull request reference is owner/repo#number', () => {
    expect(parsePullRef('acme/shop#7')).toEqual({ repo: REPO, number: 7 });
    expect(parsePullRef('acme/shop#0')).toBeNull();
    expect(parsePullRef('acme/..#7')).toBeNull();
    expect(parsePullRef('docs/plans/settings.md')).toBeNull();
  });
});

describe('who opens a goal', () => {
  const LEAD = '11111111-2222-4333-8444-555555555555';
  test("the owner's shell and the current lead session may; any other session may not", () => {
    expect(goalCallerProblem({}, LEAD)).toBeNull();
    expect(
      goalCallerProblem(
        { PASEO_AGENT_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' },
        LEAD,
      ),
    ).toBeNull();
    const refusal =
      "a goal is opened from the owner's shell or by the current lead session; from another session, send the outcome to the lead";
    // A builder, a lead session the roster no longer names, a role with no
    // session identity, and a session with no roster.
    expect(
      goalCallerProblem(
        { PASEO_AGENT_ID: LEAD, FACTORY_AGENT_ROLE: 'backend-a' },
        LEAD,
      ),
    ).toBe(refusal);
    expect(
      goalCallerProblem(
        {
          PASEO_AGENT_ID: '99999999-2222-4333-8444-555555555555',
          FACTORY_AGENT_ROLE: 'lead',
        },
        LEAD,
      ),
    ).toBe(refusal);
    expect(goalCallerProblem({ FACTORY_AGENT_ROLE: 'g6' }, LEAD)).toBe(refusal);
    // The standalone runtime's lead may, and its session with no role is no
    // owner's shell (issue 311).
    expect(
      goalCallerProblem(
        { CREWMILL_SESSION_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' },
        LEAD,
      ),
    ).toBeNull();
    expect(goalCallerProblem({ CREWMILL_SESSION_ID: LEAD }, LEAD)).toBe(
      refusal,
    );
    expect(
      goalCallerProblem(
        { PASEO_AGENT_ID: LEAD, FACTORY_AGENT_ROLE: 'lead' },
        undefined,
      ),
    ).toBe(refusal);
  });
});

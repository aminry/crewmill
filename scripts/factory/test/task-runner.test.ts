// The task runner (Shop issue 3501): each builder slot runs at most one
// session, which works one task. The recycle job starts a fresh session for an
// empty slot beside a ready issue, and archives a slot's session once its task
// is finished. Everything runs through the job with a fake Paseo.
import { execFileSync } from 'node:child_process';
import { candidates } from '../claims.ts';
import { issueFacts } from '../collectors/backlog.ts';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BUILDER_SEATS, BUILDERS, SEATS } from '../builders.ts';
import {
  FACTORY,
  PRODUCT,
  PRODUCT_REPO,
  TASK_PROJECT,
  USAGE_POLICY,
  PROJECT,
} from '../project.ts';
import { defaultContextDirs } from '../context.ts';
import type { Entry, Routes } from '../capacity.ts';
import { emptyState, foldLines } from '../fold.ts';
import { appendLines, factoryPaths } from '../log.ts';
import {
  ownWorkspace,
  recycle,
  ROUTES,
  type Deps,
  type Inspected,
  type PaseoAgent,
  projectCapsOf,
  type ProjectCaps,
} from '../recycle.ts';
import { KEY, ROW } from '../roster.ts';
import type { RunResult } from '../runner.ts';
import { current, record } from '../state.ts';
import { statusLines } from '../status.ts';
import { run as drTask } from '../task-main.ts';
import { currentHandover, releaseTaskClaim } from '../task-idle.ts';
import {
  costNote,
  costOf,
  finished,
  handoffRefs,
  medianCost,
  parseCostBook,
  pinsSession,
  providerModel,
  slotPrompt,
  STARTS_PER_TICK,
  type CostBook,
} from '../task-runner.ts';
import { checkoutGit } from '../project-bootstrap.ts';
import { fixtureGit } from './project-fixture.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

import { saveSeatState } from '../seat-state.ts';
import { REVIEW_ROLLOUT } from '../review-request.ts';
import { collectUsage } from '../usage.ts';

vi.mock('../project.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../project.ts')>();
  return {
    ...actual,
    TASK_PROJECT: {
      ...actual.TASK_PROJECT,
      capabilities: [
        { name: 'ci-host-access', label: 'needs:host', slots: ['platform'] },
      ],
      get startWaves() {
        return actual.TASK_PROJECT.startWaves;
      },
      get maxBuilderSessionsWithoutAccount() {
        return undefined;
      },
    },
    USAGE_POLICY: {
      ...actual.USAGE_POLICY,
      get accounts() {
        return undefined;
      },
      get reserved() {
        return undefined;
      },
    },
  };
});

afterEach(() => vi.restoreAllMocks());

const NOW = '2026-12-10T10:00:00Z';
const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const OLD = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const NEW = 'aaaaaaaa-1111-4222-8333-444444444444';
const OLD_WORKSPACE = 'wks_00000000000000aa';
const NEW_WORKSPACE = 'wks_00000000000000bb';
const HEAD = 'c'.repeat(40);
/** `crewmill-task`'s name for the old backend-a session. */
const OLD_WRITER = 'backend-a:3c7d9fd3';

const SONNET: Entry = {
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  thinking: 'high',
  mode: 'auto',
};
const ONE_ENTRY: Routes = Object.fromEntries(
  BUILDERS.map((role) => [role, [SONNET]]),
);

type Event = {
  subject: string;
  state?: string;
  fields?: Record<string, unknown>;
  ts?: string;
  /** The end of its claim's TTL; 12:00, two hours after NOW, by default. */
  claimUntil?: string;
  sha?: string;
  /** The collector that writes it; `collector:test` by default. */
  by?: string;
};

/** An open backlog issue any builder may take. */
const ready = (id: number, fields: Record<string, unknown> = {}): Event => ({
  subject: `issue:${id}`,
  state: 'open',
  fields: { task_role: 'backend', ...fields },
});

interface Options {
  mode?: 'dry' | 'on';
  events?: Event[];
  /** The slot sessions Paseo lists, beside the lead's. */
  sessions?: {
    id: string;
    role: string;
    status?: string;
    task?: string;
    created?: string;
    updated?: string;
    messages?: { type: string; messageId: string; text: string }[];
    cost?: number;
    /** `vendor/model` Paseo lists; Claude Sonnet 5.5 by default. */
    provider?: string;
    archived?: boolean;
    /** The session's team label; the project's by default. */
    team?: string;
  }[];
  /** The caps of an installation with several projects (projects.ts). */
  projectCaps?: ProjectCaps;
  /** Legacy operator stops left in private state by an older version. */
  stopped?: string[];
  /** Starts under 30 minutes ago, to isolate tests to the slots under test. */
  cooldowns?: readonly string[];
  /** Roster rows: slot to session ID. */
  rows?: Record<string, string>;
  /** Roster sessions inspect answers as not archived. */
  unarchivedRows?: boolean;
  last?: Record<string, string>;
  /** No earlier tick saw any slot startable. By default one did, 10 minutes ago. */
  unseen?: boolean;
  startsPerTick?: number;
  /** The builder session cap; 3 here, so a few sessions reach it. */
  maxBuilderSessions?: number;
  /** A session the second listing shows that the first did not. */
  appearsLater?: { id: string; role: string };
  /** Paseo still lists the sessions this pass archived. */
  staleList?: boolean;
  liveIssue?: {
    state: 'open' | 'closed';
    labels: string[];
    body?: string;
    /** Open issues of this repository that GitHub's dependencies list as blockers. */
    blockedBy?: number[];
  };
  issueReadFails?: boolean;
  /** The owner's comments on every issue, oldest first (a builder's note to the lead). */
  ownerComments?: string[];
  /** When the owner's comments were posted; after every session here started by default. */
  ownerCommentAt?: string;
  /** A process of the old session is alive. */
  aliveProcess?: boolean;
  costs?: CostBook;
  /** Open pull requests GitHub lists, each on `HEAD`. */
  pulls?: {
    factory?: boolean;
    number: number;
    branch: string;
    owner: string;
    draft?: boolean;
  }[];
  /** The factory pull requests' required check. */
  factoryCheck?: 'success' | 'failure' | 'running';
  /** Comments of the reviewers on the factory pull requests. */
  factoryReviews?: string[];
  /** The read of a factory pull request that GitHub fails. */
  factoryReadFails?: RegExp;
  /** A session that the second listing shows in a turn. */
  runsLater?: string;
  /** The most seats that may run a second session; the project's by default. */
  maxSecondSessions?: number;
  /**
   * Where the old session's workspace is, as Paseo tells it: its own worktree
   * (the default); a folder outside the reviewed roots; the main checkout; or
   * with no cwd in the session list (inspect and the workspace list name it).
   */
  folder?: 'own' | 'outside' | 'checkout' | 'listOnly';
}

function setup(options: Options = {}) {
  const home = testTempDir('shop-tasks-');
  const paths = factoryPaths({ FACTORY_HOME: home });
  const program = testTempDir('shop-program-');
  mkdirSync(join(program, 'handover'));
  const main = join(program, 'main');
  mkdirSync(main);
  const ownTree = join(program, 'wt-old');
  const folder = options.folder ?? 'own';
  const outside = testTempDir('shop-outside-');
  const oldTree =
    folder === 'outside' ? outside : folder === 'checkout' ? main : ownTree;
  const sessionCwd = folder === 'listOnly' ? undefined : oldTree;
  mkdirSync(ownTree);
  const newTree = join(program, 'wt-new');
  mkdirSync(newTree);
  writeFileSync(
    join(home, 'roster.md'),
    [
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${LEAD} | Claude |`,
      ...Object.entries(options.rows ?? {}).map(
        ([slot, id]) => `| ${ROW[slot]} | ${id} | Claude |`,
      ),
      '',
    ].join('\n'),
  );

  saveSeatState(
    home,
    (options.stopped ?? []).map((label) => ({
      role: KEY[label]!,
      action: 'stop',
      at: new Date(NOW).toISOString(),
      reason: 'paused by the operator',
    })),
  );
  writeFileSync(
    join(program, 'team-brief.md'),
    'The roster moved. Run crewmill roster.\n',
  );
  if (!options.unseen)
    writeFileSync(
      join(home, 'recycle-seen.json'),
      JSON.stringify(
        Object.fromEntries(
          BUILDERS.map((slot) => [
            slot,
            { since: '2026-12-10T09:50:00Z', seen: '2026-12-10T09:50:00Z' },
          ]),
        ),
      ),
    );
  if (options.last || options.cooldowns)
    writeFileSync(
      join(home, 'recycle-last.json'),
      JSON.stringify({
        ...Object.fromEntries(
          (options.cooldowns ?? []).map((slot) => [slot, NOW]),
        ),
        ...options.last,
      }),
    );
  if (options.costs)
    writeFileSync(join(home, 'task-costs.json'), JSON.stringify(options.costs));
  const sessions = options.sessions ?? [];
  const listed: PaseoAgent[] = [
    {
      id: LEAD,
      name: 'lead',
      status: 'idle',
      labels: { team: PROJECT.team, role: 'lead' },
    },
    ...sessions.map((one) => ({
      id: one.id,
      name: `SHOP ${one.role}`,
      status: one.status ?? 'idle',
      createdAt: one.created ?? '2026-12-10T08:00:00Z',
      cwd: sessionCwd,
      workspaceId: OLD_WORKSPACE,
      provider: one.provider ?? 'claude/claude-sonnet-5-5',
      labels: {
        team: one.team ?? PROJECT.team,
        role: one.role,
        ...(one.task ? { task: one.task } : {}),
      },
    })),
  ];
  const calls: string[][] = [];
  const archived = new Set<string>();
  let lists = 0;
  const run = (command: string, args: string[]): RunResult => {
    calls.push([command, ...args]);
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
    if (command === 'gh' && args[0] === 'api') {
      const repo = args[1]?.startsWith(`repos/${FACTORY.repo}/`)
        ? FACTORY.repo
        : PRODUCT_REPO;
      const open = (options.pulls ?? []).filter(
        (pull) => (pull.factory ? FACTORY.repo : PRODUCT_REPO) === repo,
      );
      if (repo === FACTORY.repo && options.factoryReadFails?.test(args[1]!))
        return { code: 1, stdout: '', stderr: 'rate limited' };
      if (args[1]?.includes('/pulls?'))
        return ok(
          JSON.stringify(
            open.map((pull) => ({
              number: pull.number,
              draft: pull.draft ?? true,
              updated_at: '2026-12-10T09:30:00Z',
              head: {
                ref: pull.branch,
                sha: HEAD,
                repo: { full_name: repo },
              },
              // An empty owner is a pull request with no owner marker.
              body: pull.owner ? `<!-- factory-owner: ${pull.owner} -->` : '',
            })),
          ),
        );
      const own = open.find(
        (pull) => args[1] === `repos/${repo}/pulls/${pull.number}`,
      );
      if (own)
        return ok(
          JSON.stringify({
            number: own.number,
            state: 'open',
            head: { sha: HEAD },
            labels: [],
            mergeable: true,
          }),
        );
      if (args[1]?.includes(`/commits/${HEAD}/check-runs?`))
        return ok(
          JSON.stringify({
            check_runs: FACTORY.requiredChecks.map((check) => ({
              id: 1,
              name: check.name,
              head_sha: HEAD,
              app: check.app,
              ...(options.factoryCheck === 'running'
                ? { status: 'in_progress', conclusion: null }
                : {
                    status: 'completed',
                    conclusion: options.factoryCheck ?? 'success',
                  }),
            })),
          }),
        );
      if (/\/comments\?per_page=100&page=1$/.test(args[1]!))
        return ok(
          JSON.stringify(
            (options.factoryReviews ?? []).map((body, i) => ({
              id: 700 + i,
              body,
              user: { login: FACTORY.reviewerLogin },
              created_at: '2026-12-10T09:00:00Z',
            })),
          ),
        );
      if (/\/issues\/[1-9]\d*\/comments\?since=/.test(args[1]!))
        return ok('[]');
      if (args[1] === '--method' && args[2] === 'POST') return ok('{}');
      const pull = args[1]?.match(/\/pulls\/([1-9]\d*)$/)?.[1];
      if (pull)
        return ok(JSON.stringify({ number: Number(pull), state: 'open' }));
      if (/\/issues\/[1-9]\d*\/comments\?per_page=30&page=1$/.test(args[1]!))
        return ok(
          JSON.stringify(
            (options.ownerComments ?? []).map((body, i) => ({
              id: 900 + i,
              body,
              author_association: 'OWNER',
              created_at: options.ownerCommentAt ?? '2026-12-10T09:00:00Z',
              html_url: `https://github.com/${PRODUCT_REPO}/issues/4099#issuecomment-${900 + i}`,
            })),
          ),
        );
      const blockers = new RegExp(
        `^repos/${PRODUCT_REPO}/issues/([1-9]\\d*)/dependencies/blocked_by\\?per_page=100$`,
      ).exec(args[1]!);
      if (blockers)
        return ok(
          JSON.stringify(
            (options.liveIssue?.blockedBy ?? []).map((number) => ({
              number,
              state: 'open',
              state_reason: null,
              repository_url: `https://api.github.com/repos/${PRODUCT_REPO}`,
            })),
          ),
        );
      const path = new RegExp(`^repos/${PRODUCT_REPO}/issues/([1-9]\\d*)$`);
      const id = path.exec(args[1]!)?.[1];
      const event = options.events?.find(
        ({ subject }) => subject === `issue:${id}`,
      );
      if (!id || !event)
        throw new Error(`unexpected GitHub issue path ${args[1]}`);
      if (options.issueReadFails)
        return { code: 1, stdout: '', stderr: 'rate limited' };
      const fields = event.fields ?? {};
      const live = options.liveIssue ?? {
        state: 'open',
        body: '',
        labels: [
          `role:${String(fields.task_role)}`,
          ...['train-priority', 'release-critical', 'flaky', 'bug'].filter(
            (name) => fields[name.replaceAll('-', '_')],
          ),
          ...(fields.wave ? [`wave:${String(fields.wave)}`] : []),
          ...(fields.rank ? [`rank:${String(fields.rank)}`] : []),
          ...(fields.size ? [`size:${String(fields.size)}`] : []),
        ],
      };
      return ok(
        JSON.stringify({
          number: Number(id),
          title: `Item ${id}`,
          state: live.state,
          body: live.body ?? '',
          labels: live.labels.map((name) => ({ name })),
          ...(live.blockedBy
            ? {
                issue_dependencies_summary: {
                  total_blocked_by: live.blockedBy.length,
                },
              }
            : {}),
          ...(options.ownerComments
            ? { comments: options.ownerComments.length }
            : {}),
        }),
      );
    }
    if (command === process.execPath) return ok('roster rewritten');
    if (command === 'ps')
      return ok(
        [
          args[0]!.includes('E')
            ? `${process.pid} node factory recycle PATH=/bin`
            : `  ${process.pid}  1 node factory recycle`,
          ...(options.aliveProcess
            ? [
                args[0]!.includes('E')
                  ? `9999901 node vitest PASEO_AGENT_ID=${OLD}`
                  : `  9999901  1 node vitest`,
              ]
            : []),
        ].join('\n'),
      );
    if (args[0] === 'ls') {
      lists += 1;
      const later =
        lists > 1 && options.appearsLater
          ? [
              {
                id: options.appearsLater.id,
                name: 'later',
                status: 'idle',
                labels: {
                  team: PROJECT.team,
                  role: options.appearsLater.role,
                },
              },
            ]
          : [];
      return ok(
        JSON.stringify([
          ...listed
            .filter((one) => options.staleList || !archived.has(one.id))
            .map((one) =>
              lists > 1 && one.id === options.runsLater
                ? { ...one, status: 'running' }
                : one,
            ),
          ...later,
        ]),
      );
    }
    if (args[0] === 'inspect') {
      const id = args[1]!;
      const one = sessions.find((session) => session.id === id);
      const inspected: Inspected = {
        Id: id,
        Name: 'DR',
        Mode: 'auto',
        Model: 'claude-sonnet-5-5',
        Cwd: oldTree,
        Archived: one
          ? Boolean(one.archived) || archived.has(id)
          : !options.unarchivedRows || id === LEAD,
        CreatedAt: one?.created ?? '2026-12-10T08:00:00Z',
        UpdatedAt: one?.updated ?? '2026-12-10T09:31:00Z',
        LastUsage: one?.cost === undefined ? {} : { CostUsd: one.cost },
      };
      return ok(JSON.stringify(inspected));
    }
    if (args[0] === 'workspace' && args[1] === 'create')
      return ok(JSON.stringify({ workspaceId: NEW_WORKSPACE, cwd: newTree }));
    if (args[0] === 'workspace' && args[1] === 'ls')
      return ok(
        JSON.stringify([
          { workspaceId: OLD_WORKSPACE, cwd: oldTree },
          { workspaceId: NEW_WORKSPACE, cwd: newTree },
        ]),
      );
    if (args[0] === 'workspace' && args[1] === 'archive') return ok('');
    if (args[0] === 'run') return ok(JSON.stringify({ id: NEW }));
    if (args[0] === 'logs')
      return ok(
        JSON.stringify({
          agentId: args[1],
          items:
            sessions.find((session) => session.id === args[1])?.messages ?? [],
        }),
      );
    if (args[0] === 'send') return ok('');
    if (args[0] === 'archive') {
      archived.add(args[1]!);
      return ok('');
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const state = emptyState();
  // A claim is an agent's own word (schema.ts AGENT_FIELDS): it is written
  // as the claimant, the rest as a collector.
  const lines = (options.events ?? []).flatMap((event) => {
    const line = (by: string, fields: Record<string, unknown>, more = {}) =>
      JSON.stringify({
        v: 1,
        ts: event.ts ?? '2026-12-10T08:00:00Z',
        op: 'set',
        by,
        subject: event.subject,
        fields,
        ...more,
      });
    const { claimed_by: by, ...rest } = event.fields ?? {};
    return [
      line(event.by ?? 'collector:test', rest, {
        ...(event.state ? { state: event.state } : {}),
        ...(event.sha ? { sha: event.sha } : {}),
      }),
      ...(typeof by === 'string'
        ? [
            line(by, {
              claimed_by: by,
              claimed_at: '2026-12-10T08:00:00Z',
              claim_until: event.claimUntil ?? '2026-12-10T12:00:00Z',
            }),
          ]
        : []),
    ];
  });
  foldLines(state, lines);
  const out: string[] = [];
  const deps: Deps = {
    paths,
    run,
    taskUsageDirs: defaultContextDirs(home),
    now: () => new Date(NOW),
    mode: options.mode ?? 'on',
    program,
    roots: [program],
    scratch: join(program, 'scratch-root'),
    checkout: main,
    routes: ONE_ENTRY,
    roster: { command: process.execPath, args: ['roster', '--write'] },
    ...(options.startsPerTick === undefined
      ? {}
      : { startsPerTick: options.startsPerTick }),
    maxBuilderSessions: options.maxBuilderSessions ?? 3,
    ...(options.maxSecondSessions === undefined
      ? {}
      : { maxSecondSessions: options.maxSecondSessions }),
    ...(options.projectCaps ? { projectCaps: options.projectCaps } : {}),
    out: (line) => out.push(line),
  };
  return { deps, state, calls, out, program, home, newTree, lines };
}

const runs = (calls: string[][]) => calls.filter((call) => call[1] === 'run');
const archives = (calls: string[][]) =>
  calls.filter((call) => call[1] === 'archive');
const issueReads = (calls: string[][]) =>
  calls.filter((call) => call[0] === 'gh' && call[1] === 'api');
const text = (out: string[]) => out.join('\n');
/** The value after a flag in a `paseo` call. */
const flag = (call: string[], name: string) => call[call.indexOf(name) + 1];

describe('starts follow project account capacity', () => {
  const endsAt = '2026-12-10T10:01:00Z';
  const quotaStop = (account: string) => ({
    account,
    until: new Date('2026-12-10T12:00:00Z'),
    seen: new Date(NOW),
    session: OLD,
  });
  const reserveGemini = () =>
    vi.spyOn(USAGE_POLICY, 'reserved', 'get').mockReturnValue({
      'antigravity-gemini': ['reviewer', 'security'],
    });
  // The lower cap follows the builders' first account, Claude.
  const capacity = () => {
    vi.spyOn(USAGE_POLICY, 'accounts', 'get').mockReturnValue({
      claude: { endsAt },
    });
    vi.spyOn(
      TASK_PROJECT,
      'maxBuilderSessionsWithoutAccount',
      'get',
    ).mockReturnValue({
      account: 'claude',
      limit: 6,
    });
    reserveGemini();
  };
  const backlog = BUILDERS.map((_, i) => ready(4100 + i));

  test.each([
    {
      at: NOW,
      stopped: false,
      count: TASK_PROJECT.maxBuilderSessions,
      provider: 'claude/claude-opus-5-5',
    },
    { at: NOW, stopped: true, count: 6, provider: 'codex/gpt-6.2-sol' },
    {
      at: endsAt,
      stopped: false,
      count: 6,
      provider: 'codex/gpt-6.2-sol',
    },
  ])(
    'at $at with observed limit $stopped starts up to $count builders',
    ({ at, stopped, count, provider }) => {
      capacity();
      const t = setup({ events: backlog });
      delete t.deps.maxBuilderSessions;
      t.deps.routes = ROUTES;
      t.deps.now = () => new Date(at);
      if (stopped) t.deps.seenLimits = () => [quotaStop('claude')];
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls).map((call) => flag(call, '--provider'))).toEqual(
        Array.from(
          { length: Math.min(count, BUILDERS.length) },
          () => provider,
        ),
      );
    },
  );

  test('above the lower cap, running work drains without a stop or a fresh start', () => {
    capacity();
    const sessions = BUILDERS.slice(1, 8).map((role, i) => ({
      role,
      id: `aaaaaaaa-1111-4222-8333-${String(i).padStart(12, '0')}`,
      status: 'running',
      task: String(4090 - i),
      provider: 'claude/claude-opus-5-5',
    }));
    const t = setup({ events: backlog, sessions });
    delete t.deps.maxBuilderSessions;
    t.deps.routes = ROUTES;
    t.deps.now = () => new Date(endsAt);
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain('7 builder sessions run, the cap is 6');
    expect(
      t.calls.filter((call) => ['run', 'stop', 'archive'].includes(call[1]!)),
    ).toEqual([]);
  });

  test.each([
    { stopped: [], cutover: false, starts: false },
    { stopped: ['reviewer'], cutover: false, starts: false },
    { stopped: ['reviewer', 'security'], cutover: true, starts: false },
    { stopped: ['reviewer', 'security'], cutover: false, starts: true },
  ])(
    'protects reviewer capacity for seat stops $stopped and review cutover $cutover',
    ({ stopped, cutover, starts }) => {
      reserveGemini();
      const t = setup({ events: [ready(4100)], stopped });
      t.deps.routes = ROUTES;
      t.deps.seenLimits = () => [quotaStop('codex'), quotaStop('claude')];
      if (cutover) writeFileSync(join(t.home, REVIEW_ROLLOUT), '');
      recycle(t.deps, t.state);
      expect(runs(t.calls).map((call) => flag(call, '--provider'))).toEqual(
        starts ? ['antigravity/gemini-4-neon'] : [],
      );
      if (!starts)
        expect(text(t.out)).toContain(
          'not started: backend-a: no account has room',
        );
    },
  );

  test('retire the unused workspace if a subscription ends during its creation', () => {
    capacity();
    const t = setup({ events: [ready(4100)] });
    t.deps.routes = ROUTES;
    let at = NOW;
    const run = t.deps.run;
    t.deps.run = (command, args, options) => {
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      )
        at = endsAt;
      return run(command, args, options);
    };
    t.deps.now = () => new Date(at);
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(t.calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    expect(text(t.out)).toContain(
      'not started: backend-a: subscription ended at ' + endsAt,
    );
  });
});

describe('the task runner starts a session', () => {
  test('only starts work in a listed wave and reports the held issues', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue(['factory']);
    const t = setup({
      events: [
        ready(4099, { wave: 'alpha', release_critical: true }),
        ready(4100, { wave: 'alpha' }),
        ready(4101),
        ready(4102, { wave: 'factory' }),
        { ...ready(4103, { wave: '2b' }), state: 'closed' },
        ready(4104, { wave: '2b', backlog: false }),
        ready(4105, { wave: '2b' }),
      ],
    });

    expect(recycle(t.deps, t.state)).toBe('done');
    expect(issueReads(t.calls)).toEqual([
      ['gh', 'api', `repos/${PRODUCT_REPO}/issues/4102`],
    ]);
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain('task=4102');
    expect(
      statusLines({
        state: t.state,
        now: t.deps.now(),
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      }),
    ).toContain(
      'Task start wave hold: no wave label (1), wave:2b (1), wave:alpha (2)',
    );
  });

  test('an empty start wave list holds every fresh task', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    const t = setup({ events: [ready(4100, { wave: 'factory' })] });

    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(issueReads(t.calls)).toEqual([]);
    expect(runs(t.calls)).toEqual([]);
  });

  test('defers a fresh start if the live issue moved to a held wave', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue(['factory']);
    const t = setup({
      events: [ready(4100, { wave: 'factory' })],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      liveIssue: { state: 'open', labels: ['role:backend', 'wave:alpha'] },
    });

    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(issueReads(t.calls)).toEqual([
      ['gh', 'api', `repos/${PRODUCT_REPO}/issues/4100`],
    ]);
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'waiting: backend-a: issue 4100 changed since the last collect',
    );
  });

  test('a ready issue and a slot with no session: one fresh session for it, in its own worktree', () => {
    const t = setup({ events: [ready(4100)] });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(issueReads(t.calls)).toEqual([
      ['gh', 'api', `repos/${PRODUCT_REPO}/issues/4100`],
    ]);
    const create = t.calls.find(
      (call) => call[1] === 'workspace' && call[2] === 'create',
    )!;
    expect(t.calls.indexOf(issueReads(t.calls)[0]!)).toBeLessThan(
      t.calls.indexOf(create),
    );
    expect(flag(create, '--isolation')).toBe('worktree');
    expect(flag(create, '--path')).toBe(t.deps.checkout);
    expect(flag(create, '--base')).toBe('origin/main');
    expect(flag(create, '--new-branch')).toBe(
      'backend-a/issue-4100-20261210-1000',
    );
    expect(flag(create, '--worktree-slug')).toBe(
      'shop-backend-a-4100-20261210-1000',
    );
    const started = runs(t.calls);
    expect(started).toHaveLength(1);
    const call = started[0]!;
    expect(call).toContain('role=backend-a');
    expect(call).toContain('task=4100');
    expect(flag(call, '--workspace')).toBe(NEW_WORKSPACE);
    expect(call.join(' ')).toContain('SHOP backend-a #4100');
    const prompt = call.find((arg) => arg.startsWith('You are'))!;
    expect(prompt).toContain('Your task is issue #4100.');
    expect(prompt).toContain(
      'Read AGENTS.md at the root of your checkout, then docs/agents/README.md.',
    );
    expect(prompt).toContain(
      'Read your role notebook at docs/roles/backend.md.',
    );
    expect(prompt).toMatch(
      /For factory operations, see .*docs\/notes\/README\.md/,
    );
    expect(prompt).not.toContain('how-we-work.md');
    expect(prompt).not.toContain('/memory/');
    expect(prompt).toContain(
      'Your session ends when the pull request for issue 4100 has landed',
    );
    // The next slot finds no other ready issue: the one issue went to backend-a.
    expect(text(t.out)).toContain('started backend-a: aaaaaaaa for issue 4100');
    expect(text(t.out)).toMatch(/no ready issue for backend-b,/);
    const last = JSON.parse(
      readFileSync(join(t.home, 'recycle-last.json'), 'utf8'),
    ) as Record<string, string>;
    expect(last['backend-a']).toBe(new Date(NOW).toISOString());
  });

  function setupBundle(
    body = (id: number) => `## Done when\nAcceptance criterion of #${id}`,
  ) {
    const parent = ready(4100, {
      wave: 'ci-v2',
      bundle: true,
      bundle_total: 2,
      bundle_closed: 0,
    });
    const ids = [4101, 4102];
    const t = setup({
      events: [
        parent,
        ...ids.map((id) => ready(id, { wave: 'ci-v2', issue_parent: '4100' })),
      ],
    });
    appendLines(t.deps.paths, t.lines);
    const original = t.deps.run;
    const labels = [{ name: 'role:backend' }, { name: 'wave:ci-v2' }];
    const endpoint = `repos/${PRODUCT_REPO}/issues/4100`;
    t.deps.run = (command, args) => {
      if (command !== 'gh' || !args[1]?.startsWith(endpoint))
        return original(command, args);
      const result =
        args[1] === endpoint
          ? {
              number: 4100,
              title: 'Bundle',
              state: 'open',
              labels: [...labels, { name: 'bundle' }],
              sub_issues_summary: { total: 2, completed: 0 },
            }
          : ids.map((number) => ({
              number,
              title: `Title ${number}`,
              state: 'open',
              labels,
              body: body(number),
              parent_issue_url: `https://api.github.com/${endpoint}`,
              repository_url: `https://api.github.com/repos/${PRODUCT_REPO}`,
            }));
      return { code: 0, stdout: JSON.stringify(result), stderr: '' };
    };
    return { ...t, ids };
  }

  test('one bundle opens one slot with every member body and closing line', () => {
    const t = setupBundle();
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    const launched = runs(t.calls)[0]!;
    expect(launched).toContain('task=4100');
    const prompt = launched.find((arg) => arg.startsWith('You are'))!;
    for (const id of t.ids) {
      expect(prompt).toContain(`Title ${id}`);
      expect(prompt).toContain(`Acceptance criterion of #${id}`);
      expect(prompt).toContain(`Closes #${id}`);
    }
    expect(prompt).toContain('Closes #4100');
    expect(prompt).toContain('one commit or PR section per member');
  });

  test('defers a bundle whose fresh member labels require an unavailable capability', () => {
    const t = setupBundle();
    const original = t.deps.run;
    t.deps.run = (command, args, options) => {
      const result = original(command, args, options);
      if (command !== 'gh' || !args[1]?.includes('/sub_issues?per_page='))
        return result;
      const [first, ...rest] = JSON.parse(result.stdout) as {
        labels: { name: string }[];
      }[];
      first!.labels.push({ name: 'needs:host' });
      return { ...result, stdout: JSON.stringify([first, ...rest]) };
    };

    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.some((call) => call[1] === 'workspace' && call[2] === 'create'),
    ).toBe(false);
    expect(text(t.out)).toContain(
      'waiting: backend-a: issue 4100 changed since the last collect',
    );
  });

  test.each(['add', 'replace'])(
    'aborts a launch when membership changes while opening the workspace (%s)',
    (change) => {
      const t = setupBundle();
      const original = t.deps.run;
      t.deps.run = (command, args, options) => {
        if (
          command === 'paseo' &&
          args[0] === 'workspace' &&
          args[1] === 'create'
        ) {
          const add = change === 'add';
          record(
            t.deps.paths,
            () => ({
              by: 'collector:backlog',
              op: 'set',
              subject: add ? 'issue:4100' : 'issue:4101',
              fields: add ? { bundle_total: 3 } : { issue_parent: null },
            }),
            { now: t.deps.now },
          );
          record(
            t.deps.paths,
            () => ({
              by: 'collector:backlog',
              op: 'set',
              subject: 'issue:4103',
              state: 'open',
              fields: {
                task_role: 'backend',
                wave: 'ci-v2',
                issue_parent: '4100',
              },
            }),
            { now: t.deps.now },
          );
        }
        return original(command, args, options);
      };
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toEqual([]);
      expect(t.calls).toContainEqual([
        'paseo',
        'workspace',
        'archive',
        NEW_WORKSPACE,
      ]);
    },
  );

  test('long member bodies use a private scratch file without truncation', () => {
    const fullBody = '## Done when\n' + 'x'.repeat(33_000);
    const t = setupBundle(() => fullBody);
    expect(recycle(t.deps, t.state)).toBe('done');
    const prompt = runs(t.calls)[0]?.find((arg) => arg.startsWith('You are'));
    const file = prompt?.match(/Read the member issue JSON at "([^"]+)"/)?.[1];
    expect(file).toBeDefined();
    expect(statSync(file!).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file!, 'utf8'))).toEqual(
      t.ids.map((number) => ({
        number,
        title: `Title ${number}`,
        body: fullBody,
      })),
    );
  });

  test('a long member briefing without approved scratch stops the launch', () => {
    const t = setupBundle(() => 'x'.repeat(33_000));
    t.deps.scratch = '/';
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(t.calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
  });

  test.each([
    ['2026-12-10T10:00:00Z', 'claude/claude-sonnet-5-5'],
    ['2026-12-10T10:00:01Z', 'codex/gpt-6.2-sol'],
  ])(
    'a new task at %s routes around 90%% usage only until reset',
    (at, provider) => {
      const t = setup({
        events: [ready(4100)],
        sessions: [
          {
            id: OLD,
            role: 'frontend-a',
            status: 'running',
            task: '4099',
            provider: 'codex/gpt-6.2-sol',
          },
        ],
      });
      t.deps.routes = {
        ...ONE_ENTRY,
        'backend-a': [
          {
            provider: 'codex',
            model: 'gpt-6.2-sol',
            thinking: 'high',
            mode: 'auto-review',
          },
          SONNET,
        ],
      };
      t.deps.now = () => new Date(at);
      collectUsage(
        t.home,
        () => ({
          code: 0,
          stdout: JSON.stringify([
            {
              sourceId: 'codex',
              successfulAt: '2026-12-10T09:59:00Z',
              report: {
                status: 'available',
                windows: [
                  {
                    id: 'session',
                    usedPct: 90,
                    durationSeconds: 18000,
                    resetsAt: '2026-12-10T10:00:01Z',
                  },
                ],
              },
            },
          ]),
          stderr: '',
        }),
        () => new Date(NOW),
        () => false,
        t.deps.out,
      );
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(flag(runs(t.calls)[0]!, '--provider')).toBe(provider);
      expect(
        t.calls.filter(
          (call) =>
            call.includes(OLD) && ['archive', 'stop'].includes(call[1]!),
        ),
      ).toEqual([]);
    },
  );

  test('each slot takes the head of its own candidates, and no issue twice', () => {
    const t = setup({
      events: [
        ready(4100, { task_role: 'frontend' }),
        ready(4101, { task_role: 'backend' }),
        ready(4102, { task_role: 'design' }),
      ],
    });
    recycle(t.deps, t.state);
    const given = runs(t.calls).map((call) => [
      call.find((arg) => arg.startsWith('role='))!,
      call.find((arg) => arg.startsWith('task='))!,
    ]);
    // backend-a ranks its own label first, backend-b takes the next, the
    // frontend slot is left the design issue, and the rest find none.
    expect(given).toEqual([
      ['role=backend-a', 'task=4101'],
      ['role=backend-b', 'task=4100'],
      ['role=frontend-a', 'task=4102'],
    ]);
    const unassigned = SEATS.map(({ role }) => role).filter(
      (slot) => !given.some(([role]) => role === `role=${slot}`),
    );
    expect(t.out).toContain(`no ready issue for ${unassigned.join(',')}`);
  });

  test('starts a builder that can claim a flaky issue after a fresh read with no role label', () => {
    const t = setup({
      events: [ready(4100, { task_role: null, flaky: true })],
      liveIssue: { state: 'open', labels: ['flaky'] },
    });
    appendLines(t.deps.paths, t.lines);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(issueReads(t.calls)).toEqual([
      ['gh', 'api', `repos/${PRODUCT_REPO}/issues/4100`],
    ]);
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toEqual(
      expect.arrayContaining(['role=backend-a', 'task=4100']),
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = drTask(['claim', '4100'], {
      ...t.deps,
      env: { FACTORY_AGENT_ROLE: 'backend-a', PASEO_AGENT_ID: NEW },
      runner: () => ({
        code: 0,
        stdout: JSON.stringify([
          {
            id: NEW,
            labels: {
              team: TASK_PROJECT.team,
              role: 'backend-a',
              task: '4100',
            },
          },
        ]),
        stderr: '',
      }),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(text(out)).toContain('issue:4100: claimed until');
  });

  test('starts a free seat on an issue whose pull request no session owns, though its branch names another busy seat (issue 4400)', () => {
    const t = setup({
      events: [
        ready(4099),
        {
          subject: 'pr:4010',
          state: 'draft',
          by: 'collector:github',
          fields: {
            refs: ['issue:4099'],
            branch: 'backend-b/issue-4099-20261214-0916',
            owner: null,
            owner_role: 'backend-b',
          },
        },
      ],
    });
    appendLines(t.deps.paths, t.lines);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    const prompt = runs(t.calls)[0]!.find((arg) => arg.startsWith('You are'))!;
    expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
    expect(prompt).toContain('Claim it first with `crewmill-task claim 4099`.');
    expect(prompt).toContain('run `crewmill-task adopt pr:4010`');
  });

  test('an owned pull request keeps its issue from every seat', () => {
    const t = setup({
      events: [
        ready(4099),
        {
          subject: 'pr:4010',
          state: 'draft',
          by: 'collector:github',
          fields: {
            refs: ['issue:4099'],
            branch: 'backend-b/issue-4099-20261214-0916',
            owner: OLD,
            owner_role: 'backend-b',
          },
        },
      ],
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
  });

  test('two sessions started in the same tick claim their own issues in reverse launch order', () => {
    const t = setup({ events: [ready(4100), ready(4101)] });
    appendLines(t.deps.paths, t.lines);
    expect(recycle(t.deps, t.state)).toBe('done');
    const launches = runs(t.calls);
    expect(launches).toHaveLength(2);
    const sessions = launches.map((call, index) => ({
      id: [OLD, NEW][index]!,
      labels: {
        team: PROJECT.team,
        role: call.find((arg) => arg.startsWith('role='))!.slice(5),
        task: call.find((arg) => arg.startsWith('task='))!.slice(5),
      },
    }));
    expect(sessions.map(({ labels }) => labels.task)).toEqual(['4100', '4101']);
    for (const index of [1, 0]) {
      const { id, labels } = sessions[index]!;
      const prompt = launches[index]!.find((arg) => arg.startsWith('You are'))!;
      const command = /Claim it first with `crewmill-task ([^`]+)`/.exec(
        prompt,
      )?.[1];
      expect(command).toBeDefined();
      const out: string[] = [];
      const err: string[] = [];
      const code = drTask(command!.split(' '), {
        ...t.deps,
        env: { FACTORY_AGENT_ROLE: labels.role, PASEO_AGENT_ID: id },
        runner: () => ({
          code: 0,
          stdout: JSON.stringify(sessions),
          stderr: '',
        }),
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
      expect(err).toEqual([]);
      expect(code).toBe(0);
      expect(text(out)).toContain(`issue:${labels.task}: claimed until`);
    }
    const subjects = current(t.deps.paths).subjects;
    expect(subjects['issue:4100']?.fields.claimed_by).toBe(OLD_WRITER);
    expect(subjects['issue:4101']?.fields.claimed_by).toBe(
      'backend-b:aaaaaaaa',
    );
  });

  test('a session that claimed another issue frees its labelled issue for the next slot', () => {
    const t = setup({
      events: [ready(4100, { claimed_by: OLD_WRITER }), ready(4101)],
      sessions: [
        { id: OLD, role: 'backend-a', status: 'running', task: '4101' },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toEqual(
      expect.arrayContaining(['role=backend-b', 'task=4101']),
    );
    expect(archives(t.calls)).toEqual([]);
  });

  test('the last opening goes to the first slot whose issue has train priority', () => {
    const platform = BUILDER_SEATS.find(({ label }) => label === 'platform');
    expect(platform).toBeDefined();
    const t = setup({
      events: [
        ready(4100),
        ready(4101, { task_role: 'platform', train_priority: true }),
      ],
      sessions: [
        { id: OLD, role: 'frontend-a', status: 'running', task: '4099' },
        {
          id: 'bbbbbbbb-1111-4222-8333-444444444444',
          role: 'realtime',
          status: 'running',
          task: '4098',
        },
        { id: 'cccccccc-1111-4222-8333-444444444444', role: 'reviewer' },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toEqual(
      expect.arrayContaining([`role=${platform!.role}`, 'task=4101']),
    );
    expect(text(t.out)).toContain(
      'not started: backend-a: 3 builder sessions run, the cap is 3',
    );
  });

  test('a train-priority host issue waits for a capable slot', () => {
    const liveIssue = {
      state: 'open' as const,
      labels: ['role:platform', 'train-priority', 'needs:host'],
    };
    const issue = issueFacts({
      number: 4080,
      title: 'Diagnose the CI runner on its host',
      labels: liveIssue.labels.map((name) => ({ name })),
    });
    const frontendOnly = setup({
      events: [issue],
      cooldowns: BUILDERS.filter((slot) => slot !== 'frontend-b'),
      liveIssue,
    });

    expect(recycle(frontendOnly.deps, frontendOnly.state)).toBe('idle');
    expect(issueReads(frontendOnly.calls)).toEqual([]);
    expect(runs(frontendOnly.calls)).toEqual([]);
    expect(
      frontendOnly.calls.some(
        (call) => call[1] === 'workspace' && call[2] === 'create',
      ),
    ).toBe(false);

    const frontendWork = setup({
      events: [issue, ready(4081, { task_role: 'frontend' })],
      cooldowns: BUILDERS.filter((slot) => slot !== 'frontend-b'),
    });

    expect(recycle(frontendWork.deps, frontendWork.state)).toBe('done');
    expect(runs(frontendWork.calls)).toEqual([
      expect.arrayContaining(['role=frontend-b', 'task=4081']),
    ]);

    const platformFree = setup({
      events: [issue],
      cooldowns: BUILDERS.filter(
        (slot) => slot !== 'platform' && slot !== 'frontend-b',
      ),
      liveIssue,
    });

    expect(recycle(platformFree.deps, platformFree.state)).toBe('done');
    expect(runs(platformFree.calls)).toEqual([
      expect.arrayContaining(['role=platform', 'task=4080']),
    ]);
  });

  test('dry mode prints the start and changes nothing', () => {
    const t = setup({ mode: 'dry', events: [ready(4100)] });
    expect(recycle(t.deps, t.state)).toBe('dry');
    expect(issueReads(t.calls)).toEqual([]);
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.some((call) => call[1] === 'workspace' && call[2] === 'create'),
    ).toBe(false);
    expect(text(t.out)).toContain(
      'DRY: would start a fresh backend-a session for issue 4100, open a workspace (paseo workspace create --isolation worktree',
    );
    expect(existsSync(join(t.home, 'recycle-last.json'))).toBe(false);
  });

  test('the builder session cap stays within one of the configured seat count', () => {
    const cap = TASK_PROJECT.maxBuilderSessions;
    expect(Number.isInteger(cap)).toBe(true);
    expect(cap).toBeGreaterThanOrEqual(Math.max(1, SEATS.length - 1));
    expect(cap).toBeLessThanOrEqual(SEATS.length + 1);
  });

  test('the cap per tick is one per slot by default, and holds a backlog back', () => {
    expect(STARTS_PER_TICK).toBe(SEATS.length);
    expect(TASK_PROJECT.startsPerTick).toBe(SEATS.length);
    const t = setup({
      startsPerTick: 2,
      events: [ready(4100), ready(4101), ready(4102), ready(4103)],
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toHaveLength(2);
    expect(text(t.out)).toContain(
      'not started: frontend-a: 2 sessions were started this tick, the most one tick starts',
    );
  });
});

describe('the session caps of an installation with several projects', () => {
  const builder = (n: number, team?: string, role?: string) => ({
    id: `dddddddd-1111-4222-8333-${String(n).padStart(12, '0')}`,
    role: role ?? ['realtime', 'design', 'platform', 'backend-b'][n]!,
    status: 'running',
    task: String(4090 - n),
    ...(team ? { team } : {}),
  });
  // Another project, whose seats are named as it likes, not as this one's are.
  const other = { team: 'other', roles: ['other-a', 'other-b'] };
  const foreign = (n: number) => builder(n, 'other', other.roles[n % 2]);

  test("a project's own cap holds below the project file's", () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 3,
      sessions: [builder(0)],
      projectCaps: { project: 1, siblings: [] },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      "not started: backend-a: 1 builder sessions run, the cap is 1 (this project's)",
    );
  });

  test("a project's own cap above the project file's changes nothing", () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 3,
      sessions: [builder(0), builder(1), builder(2)],
      projectCaps: { project: 9, siblings: [] },
    });
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain('3 builder sessions run, the cap is 3');
    expect(text(t.out)).not.toContain("this project's");
  });

  test("the other projects' builders count towards the installation's cap, whatever their seats are called", () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [builder(0), foreign(1), foreign(2)],
      projectCaps: { installation: 3, siblings: [other] },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      "not started: backend-a: 3 builder sessions run in all projects (2 in the others), the installation's cap is 3",
    );
  });

  test('a session of the other project that is not a builder seat of it is not counted', () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [
        builder(0),
        builder(1, 'other', 'reviewer'),
        builder(2, 'other', 'lead'),
      ],
      projectCaps: { installation: 3, siblings: [other] },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toHaveLength(1);
  });

  test('a session of a team that is not a project of the installation is not counted', () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [
        builder(0),
        builder(1, 'stranger', 'other-a'),
        builder(2, 'stranger', 'other-b'),
      ],
      projectCaps: { installation: 3, siblings: [other] },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toHaveLength(1);
  });

  test("this project's own sessions are never counted twice, even when a sibling carries its team label", () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [builder(0), builder(1), builder(2)],
      projectCaps: {
        installation: 4,
        siblings: [
          { team: PROJECT.team, roles: ['realtime', 'design', 'platform'] },
        ],
      },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toHaveLength(1);
  });

  test('the others do not count when the installation has no cap', () => {
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [builder(0), foreign(1), foreign(2)],
      projectCaps: { siblings: [other] },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toHaveLength(1);
  });

  test('reads the caps from the environment a project run is started with', () => {
    expect(
      projectCapsOf({
        FACTORY_PROJECT_MAX_SESSIONS: '2',
        FACTORY_INSTALLATION_MAX_SESSIONS: '6',
        FACTORY_SIBLING_BUILDERS: JSON.stringify([other]),
      }),
    ).toEqual({ project: 2, installation: 6, siblings: [other] });
    const none = {
      project: undefined,
      installation: undefined,
      siblings: [],
    };
    expect(projectCapsOf({ FACTORY_PROJECT_MAX_SESSIONS: 'x' })).toEqual(none);
    for (const bad of ['nope', '{}', '[{"team":1}]', '[{"team":"a"}]'])
      expect(projectCapsOf({ FACTORY_SIBLING_BUILDERS: bad })).toEqual(none);
  });
});

describe('the task runner starts nothing', () => {
  test('records a lead handoff in the last issue comment before opening a workspace', () => {
    const t = setup({ events: [ready(3643)] });
    appendLines(t.deps.paths, t.lines);
    const original = t.deps.run;
    t.deps.run = (command, args, options) => {
      if (command !== 'gh') return original(command, args, options);
      if (args[1]?.includes('/issues/3643/comments?')) {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            {
              id: 810,
              created_at: '2026-12-10T09:55:00Z',
              author_association: 'OWNER',
              body: '### Handoff to the release lead\n\nBlocked reason: hosted staging run',
            },
          ]),
        };
      }
      const response = original(command, args, options);
      if (args[1]?.endsWith('/issues/3643') && response.code === 0)
        return {
          ...response,
          stdout: JSON.stringify({
            ...JSON.parse(response.stdout),
            comments: 4,
          }),
        };
      return response;
    };
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.some((call) => call[1] === 'workspace' && call[2] === 'create'),
    ).toBe(false);
    expect(
      current(t.deps.paths).subjects['issue:3643']!.fields.desk_handoff,
    ).toBe('hosted staging run');
  });

  test('tells the lead once, with the PR and head, when the runner records a handoff before a start', () => {
    const t = setup({
      events: [
        ready(3643),
        {
          subject: 'pr:3700',
          state: 'landed',
          fields: { fixedIssues: [], refs: ['issue:3643'] },
        },
        {
          subject: 'pr:3999',
          state: 'landed',
          fields: { fixedIssues: [3000], owner_role: 'backend-a' },
        },
      ],
    });
    appendLines(t.deps.paths, t.lines);
    const original = t.deps.run;
    t.deps.run = (command, args, options) => {
      if (command !== 'gh') return original(command, args, options);
      if (args[1]?.includes('/issues/3643/comments?'))
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([
            {
              id: 810,
              created_at: '2026-12-10T09:55:00Z',
              author_association: 'OWNER',
              html_url: 'https://github.com/o/r/issues/3643#issuecomment-810',
              body: '### Handoff to the release lead\n\nBlocked reason: hosted staging run',
            },
          ]),
        };
      const response = original(command, args, options);
      if (args[1]?.endsWith('/issues/3643') && response.code === 0)
        return {
          ...response,
          stdout: JSON.stringify({
            ...JSON.parse(response.stdout),
            comments: 1,
          }),
        };
      return response;
    };
    expect(recycle(t.deps, t.state)).toBe('idle');
    const toLead = t.calls.filter(
      (call) => call[1] === 'send' && call[2] === LEAD,
    );
    expect(toLead).toHaveLength(1);
    expect(toLead[0]![3]).toContain('BLOCKED: backend-a handed issue #3643');
    expect(toLead[0]![3]).toContain('(PR #3700');
    expect(toLead[0]![3]).not.toContain('#3999');
    expect(toLead[0]![3]).toContain('Next step: hosted staging run');
    recycle(t.deps, current(t.deps.paths));
    expect(
      t.calls.filter((call) => call[1] === 'send' && call[2] === LEAD),
    ).toHaveLength(1);
  });

  test('defers when an ask opens while Paseo creates the workspace', () => {
    const t = setup({ events: [ready(4100)] });
    const original = t.deps.run;
    t.deps.run = (command, args, options) => {
      if (
        command === 'paseo' &&
        args[0] === 'workspace' &&
        args[1] === 'create'
      )
        expect(
          record(
            t.deps.paths,
            () => ({
              by: 'lead:db9944b3',
              op: 'ask',
              subject: 'ask:wait-for-owner',
              fields: {
                for: 'owner',
                question: 'Accept the evidence?',
                answer_kind: 'text',
              },
              links: ['issue:4100'],
            }),
            { now: t.deps.now },
          ).written,
        ).toBe(true);
      return original(command, args, options);
    };
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.some((call) => call[1] === 'workspace' && call[2] === 'archive'),
    ).toBe(true);
  });
  test.each([
    { state: 'closed', labels: ['role:backend', 'train-priority', 'rank:1'] },
    {
      state: 'open',
      labels: ['role:backend', 'train-priority', 'rank:1', 'needs:host'],
    },
    { state: 'open', labels: ['train-priority', 'rank:1'] },
    {
      state: 'open',
      labels: ['role:backend', 'type:epic', 'train-priority', 'rank:1'],
    },
    {
      state: 'open',
      labels: ['role:backend', 'train-priority', 'rank:1', 'parked'],
    },
    { state: 'open', labels: ['role:backend', 'rank:1'] },
    { state: 'open', labels: ['role:backend', 'train-priority'] },
    {
      state: 'open',
      labels: ['role:backend', 'train-priority', 'rank:1'],
      body: 'Depends on: #3564',
    },
    {
      state: 'open',
      labels: ['role:backend', 'train-priority', 'rank:1'],
      blockedBy: [3564],
    },
  ] as const)('defers a stale head until the next tick (%j)', (liveIssue) => {
    const t = setup({
      events: [
        ready(4100, { train_priority: true, rank: 1 }),
        ready(4101, { train_priority: true, rank: 2 }),
      ],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      liveIssue: {
        ...liveIssue,
        labels: [...liveIssue.labels],
        blockedBy: [
          ...((liveIssue as { blockedBy?: number[] }).blockedBy ?? []),
        ],
      },
    });
    // The collected rank put 4100 ahead of the other urgent issue.
    expect(recycle(t.deps, t.state)).toBe('idle');
    // The issue itself, then its GitHub blockers when it has any.
    expect(
      issueReads(t.calls).filter(
        (call) => !call[2]!.includes('/dependencies/blocked_by'),
      ),
    ).toEqual([['gh', 'api', `repos/${PRODUCT_REPO}/issues/4100`]]);
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.some((call) => call[1] === 'workspace' && call[2] === 'create'),
    ).toBe(false);
    expect(text(t.out)).toContain(
      'waiting: backend-a: issue 4100 changed since the last collect',
    );
  });

  test('defers a start when a blocker the collector knew as done was reopened', () => {
    const t = setup({
      events: [
        ready(4100, {
          issue_dependencies: ['3564'],
          waiting_for_issues: [],
        }),
      ],
      liveIssue: {
        state: 'open',
        labels: ['role:backend'],
        blockedBy: [3564],
      },
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
  });

  test('defers a start on an unavailable issue read', () => {
    const t = setup({ events: [ready(4100)], issueReadFails: true });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(issueReads(t.calls)).toHaveLength(1);
    expect(runs(t.calls)).toEqual([]);
  });

  test('logs unmet dependencies and makes no issue GET without a start', () => {
    const t = setup({
      events: [
        ready(3568, {
          issue_dependencies: ['3566', '3567'],
          waiting_for_issues: ['3567'],
        }),
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(issueReads(t.calls)).toEqual([]);
    expect(text(t.out)).toContain('issue 3568 waits for #3567');
  });

  test('at the session cap, counts closed and legacy builder sessions and starts nothing', () => {
    const t = setup({
      events: [ready(4100)],
      sessions: [
        { id: OLD, role: 'backend-b', status: 'running' },
        {
          id: 'bbbbbbbb-1111-4222-8333-444444444444',
          role: 'frontend-a',
          status: 'closed',
          task: '4099',
          created: '2026-12-10T09:55:00Z',
        },
        {
          id: 'cccccccc-1111-4222-8333-444444444444',
          role: 'realtime',
          status: 'running',
          task: '4098',
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.some((call) => call[1] === 'workspace' && call[2] === 'create'),
    ).toBe(false);
    expect(text(t.out)).toContain(
      'not started: backend-a: 3 builder sessions run, the cap is 3',
    );
  });

  test('a legacy builder stop does not prevent its slot from taking work', () => {
    const t = setup({ events: [ready(4100)], stopped: ['backend-a'] });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain('role=backend-a');
  });

  test('a builder in another slot appearing in the fresh list takes the last opening', () => {
    const t = setup({
      events: [ready(4100)],
      sessions: [
        { id: OLD, role: 'realtime', status: 'running', task: '4099' },
        {
          id: 'bbbbbbbb-1111-4222-8333-444444444444',
          role: 'design',
          status: 'running',
          task: '4098',
        },
      ],
      appearsLater: { id: NEW, role: 'platform' },
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'not started: backend-a: 3 builder sessions run, the cap is 3',
    );
  });

  test('with no candidates: no open issue, or only claimed, blocked or closed ones', () => {
    const t = setup({
      events: [
        ready(4100, {
          claimed_by: 'platform:12345678',
          claimed_at: '2026-12-10T09:00:00Z',
        }),
        ready(4101, { blocked_label: true }),
        {
          subject: 'issue:4102',
          state: 'closed',
          fields: { task_role: 'backend' },
        },
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      `no ready issue for ${SEATS.map(({ role }) => role).join(',')}`,
    );
  });

  test('for a slot with a live session', () => {
    const t = setup({
      events: [
        ready(4100),
        ready(4099, {
          claimed_by: OLD_WRITER,
          claimed_at: '2026-12-10T09:00:00Z',
        }),
      ],
      sessions: [
        { id: OLD, role: 'backend-a', status: 'running', task: '4099' },
      ],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'working: backend-a (3c7d9fd3): status is running',
    );
  });

  test('for a slot with a closed, unarchived session (a message resumes it)', () => {
    const t = setup({
      events: [
        ready(4100),
        ready(4099, {
          claimed_by: OLD_WRITER,
          claimed_at: '2026-12-10T09:00:00Z',
        }),
      ],
      sessions: [
        { id: OLD, role: 'backend-a', status: 'closed', task: '4099' },
      ],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    recycle(t.deps, t.state);
    expect(
      runs(t.calls).filter((call) => call.includes('role=backend-a')),
    ).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
  });

  test('for a slot whose roster session is unarchived and unlisted (a message resumes it)', () => {
    const t = setup({
      events: [ready(4100)],
      rows: { 'backend-a': OLD },
      unarchivedRows: true,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      "DOUBT: the session list leaves out the roster's backend-a session 3c7d9fd3, which paseo inspect shows unarchived: nothing is done this tick",
    );
  });

  test('within 30 minutes of the last start of the slot (MIN_GAP)', () => {
    const t = setup({
      events: [ready(4100)],
      last: { 'backend-a': '2026-12-10T09:45:00Z' },
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'not started: backend-a: a session of it started under 30 minutes ago',
    );
  });

  test('slots waiting for a second tick are each named their own issue', () => {
    const t = setup({
      events: [ready(4100), ready(4101)],
      unseen: true,
      cooldowns: BUILDERS.filter(
        (slot) => slot !== 'backend-a' && slot !== 'backend-b',
      ),
    });
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain(
      'waiting: backend-a: it has no session and issue 4100 is ready',
    );
    expect(text(t.out)).toContain(
      'waiting: backend-b: it has no session and issue 4101 is ready',
    );
  });

  test('a session that claimed another issue than it was started for leaves that one free', () => {
    const t = setup({
      events: [ready(4100), ready(4101, { claimed_by: 'backend-b:3c7d9fd3' })],
      sessions: [
        { id: OLD, role: 'backend-b', status: 'running', task: '4100' },
      ],
      cooldowns: BUILDERS.filter(
        (slot) => slot !== 'backend-a' && slot !== 'backend-b',
      ),
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain('role=backend-a');
    expect(runs(t.calls)[0]).toContain('task=4100');
  });

  test('until a second tick agrees', () => {
    const t = setup({
      events: [ready(4100)],
      unseen: true,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'waiting: backend-a: it has no session and issue 4100 is ready; it is started only if the next tick agrees',
    );
    const seen = JSON.parse(
      readFileSync(join(t.home, 'recycle-seen.json'), 'utf8'),
    ) as Record<string, { since: string }>;
    expect(seen['backend-a']?.since).toBe(new Date(NOW).toISOString());
  });

  test('when another session of the slot appears before the start', () => {
    const t = setup({
      events: [ready(4100)],
      appearsLater: { id: NEW, role: 'backend-a' },
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'REFUSED: backend-a: an unarchived backend-a session aaaaaaaa exists',
    );
  });

  test('for an issue a listed session was started for and has not claimed yet', () => {
    const t = setup({
      events: [ready(4100)],
      sessions: [
        {
          id: OLD,
          role: 'backend-b',
          status: 'running',
          task: '4100',
          created: '2026-12-10T09:55:00Z',
        },
      ],
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
  });
});

describe('the task runner archives a finished session', () => {
  const only = BUILDERS.filter((slot) => slot !== 'backend-a');
  type Session = NonNullable<Options['sessions']>[number];
  const idle = (extra: Partial<Session> = {}): Session => ({
    id: OLD,
    role: 'backend-a',
    status: 'idle',
    task: '4099',
    ...extra,
  });

  const closedClaim: Event = {
    subject: 'issue:4099',
    state: 'closed',
    fields: { task_role: 'backend', claimed_by: OLD_WRITER },
  };

  test.each([
    ['2026-12-10T09:45:01Z', false],
    ['2026-12-10T09:45:00Z', true],
  ])(
    'holds the owner of a factory landing at %s through the revert window',
    (landed, archive) => {
      const t = setup({
        events: [closedClaim],
        sessions: [idle()],
        cooldowns: only,
      });
      writeFileSync(
        join(t.deps.paths.root, 'factory-merge.json'),
        JSON.stringify({
          followups: {
            [FACTORY.repo]: {
              83: { landing: { owner: OLD, at: Date.parse(landed) } },
            },
          },
        }),
      );
      recycle(t.deps, t.state);
      expect(
        t.calls.some((call) => call.join(' ') === 'paseo archive ' + OLD),
      ).toBe(archive);
      if (!archive)
        expect(t.out.join('\n')).toContain(
          'factory PR #83 landed under 15 minutes ago',
        );
    },
  );

  describe('and tells the lead what the builder left', () => {
    const leadSends = (calls: string[][]) =>
      calls.filter((call) => call[1] === 'send' && call[2] === LEAD);
    const measurement =
      '### Measurement for the lead\n\nMeasure the share of landed tasks that end without a desk hold.';
    const handoff =
      '### Handoff to the lead\n\nBlocked reason: run the staging check';

    function withTracker<T>(tracker: number | null, body: () => T): T {
      const project = TASK_PROJECT as { verificationIssue: number | null };
      const before = project.verificationIssue;
      project.verificationIssue = tracker;
      try {
        return body();
      } finally {
        project.verificationIssue = before;
      }
    }

    test('a measurement goes to the lead once, then the slot is freed', () => {
      withTracker(3878, () => {
        const t = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(t.deps, t.state);
        expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
        const told = leadSends(t.calls);
        expect(told).toHaveLength(1);
        expect(told[0]![3]).toContain(
          'MEASUREMENT: backend-a finished issue #4099',
        );
        expect(told[0]![3]).toContain('verification tracker #3878');
        expect(told[0]![3]).toContain('issuecomment-900');
      });
    });

    test('a handoff goes to the lead with its next step, even with no tracker', () => {
      withTracker(null, () => {
        const t = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [
            handoff,
            'The pull request landed; the issue is held.',
          ],
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(t.deps, t.state);
        expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
        expect(leadSends(t.calls)).toHaveLength(1);
        expect(leadSends(t.calls)[0]![3]).toContain(
          'BLOCKED: backend-a handed issue #4099',
        );
        expect(leadSends(t.calls)[0]![3]).toContain(
          'Next step: run the staging check',
        );
      });
    });

    test('names the PR of this issue, never a newer one the slot opened for another', () => {
      withTracker(3878, () => {
        const t = setup({
          events: [
            closedClaim,
            {
              subject: 'pr:4150',
              state: 'landed',
              fields: { fixedIssues: [4099], owner_role: 'backend-a' },
            },
            {
              subject: 'pr:4200',
              state: 'landed',
              fields: { fixedIssues: [4120], owner_role: 'backend-a' },
            },
          ],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(t.deps, t.state);
        const told = leadSends(t.calls);
        expect(told).toHaveLength(1);
        expect(told[0]![3]).toContain('(PR #4150');
        expect(told[0]![3]).not.toContain('#4200');
      });
    });

    test('a note from before the session started is not told', () => {
      withTracker(3878, () => {
        const t = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
          ownerCommentAt: '2026-12-09T08:00:00Z',
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(t.deps, t.state);
        expect(archives(t.calls)).toHaveLength(1);
        expect(leadSends(t.calls)).toEqual([]);
      });
    });

    test('a handoff the lead answered, or already holds, is not told again', () => {
      withTracker(null, () => {
        const answered = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [handoff, 'Lead: accepted the handoff.'],
        });
        answered.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(answered.deps, answered.state);
        expect(leadSends(answered.calls)).toEqual([]);
        const held = setup({
          events: [
            {
              ...closedClaim,
            },
            {
              subject: 'issue:4099',
              by: 'lead:db9944b3',
              fields: { desk_handoff: 'run the check' },
            },
          ],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [handoff],
        });
        held.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(held.deps, held.state);
        expect(leadSends(held.calls)).toEqual([]);
      });
    });

    test('a finished task with no note tells nobody even with a tracker', () => {
      withTracker(3878, () => {
        const t = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: ['The pull request landed.'],
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(t.deps, t.state);
        expect(archives(t.calls)).toHaveLength(1);
        expect(leadSends(t.calls)).toEqual([]);
      });
    });

    test('a measurement is not told where the project has no tracker, and a finished task with no note tells nobody', () => {
      withTracker(null, () => {
        const t = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(t.deps, t.state);
        expect(archives(t.calls)).toHaveLength(1);
        expect(leadSends(t.calls)).toEqual([]);
      });
    });

    test('a desk that cannot be reached does not keep the slot, and the notice is retried next tick', () => {
      withTracker(3878, () => {
        const t = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
        });
        t.deps.now = () => new Date('2026-12-10T10:00:00Z');
        const run = t.deps.run;
        let down = true;
        t.deps.run = (command, args) =>
          down && command === 'paseo' && args[0] === 'send'
            ? { code: 1, stdout: '', stderr: 'offline' }
            : run(command, args);
        recycle(t.deps, t.state);
        expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
        // The refused send never reached the fake; the book keeps it for the next tick.
        expect(leadSends(t.calls)).toEqual([]);
        down = false;
        recycle(t.deps, current(t.deps.paths));
        expect(
          leadSends(t.calls).filter((call) =>
            call[3]?.startsWith('MEASUREMENT'),
          ),
        ).toHaveLength(1);
        recycle(t.deps, current(t.deps.paths));
        expect(
          leadSends(t.calls).filter((call) =>
            call[3]?.startsWith('MEASUREMENT'),
          ),
        ).toHaveLength(1);
      });
    });
  });

  test('a partial bundle landing reopens the parent with a hold before freeing its slot', () => {
    const t = setup({
      events: [
        {
          ...ready(4099, {
            bundle: true,
            wave: 'ci-v2',
            bundle_total: 2,
            bundle_closed: 1,
            issue_closed_as: 'completed',
            claimed_by: OLD_WRITER,
          }),
          state: 'closed',
        },
        { ...ready(4101, { issue_parent: '4099' }), state: 'closed' },
        ready(4102, { issue_parent: '4099' }),
        {
          subject: 'pr:4200',
          state: 'landed',
          fields: {
            owner: OLD,
            fixedIssues: [4099, 4101],
            landed_at: '2026-12-10T09:40:00Z',
          },
        },
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    appendLines(t.deps.paths, t.lines);
    const original = t.deps.run;
    const endpoint = `repos/${PRODUCT_REPO}/issues/4099`;
    const labels = [
      { name: 'bundle' },
      { name: 'role:backend' },
      { name: 'wave:ci-v2' },
    ];
    const writes: string[] = [];
    t.deps.run = (command, args) => {
      const ok = (data: unknown) => ({
        code: 0,
        stdout: JSON.stringify(data),
        stderr: '',
      });
      if (command === 'gh') {
        if (args[1] === endpoint)
          return ok({
            number: 4099,
            title: 'Bundle',
            state: 'closed',
            state_reason: 'completed',
            labels,
            sub_issues_summary: { total: 2, completed: 1 },
          });
        if (args[1] === `${endpoint}/sub_issues?per_page=6`)
          return ok(
            [4101, 4102].map((number) => ({
              number,
              title: `#${number}`,
              state: number === 4101 ? 'closed' : 'open',
              labels: [],
              parent_issue_url: `https://api.github.com/${endpoint}`,
              repository_url: `https://api.github.com/repos/${PRODUCT_REPO}`,
            })),
          );
        if (args[1] === '--method' && args[3] === endpoint) {
          expect(args).toEqual([
            'api',
            '--method',
            'PATCH',
            endpoint,
            '-f',
            'state=open',
          ]);
          writes.push('reopen');
          return ok({});
        }
        if (args[3] === `${endpoint}/labels`) writes.push('block');
      }
      return original(command, args);
    };
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(writes).toEqual(['block', 'reopen']);
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    const live = current(t.deps.paths);
    expect(live.subjects['issue:4099']).toMatchObject({
      state: 'open',
      fields: { blocked_label: true },
    });
    expect(live.subjects['issue:4099'].fields.claimed_by).toBeUndefined();
    expect(candidates(live, 'backend-a', new Date(NOW))).toEqual([]);
  });

  test('its claimed issue is closed: the session and its workspace are archived', () => {
    const t = setup({
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    expect(t.calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      OLD_WORKSPACE,
    ]);
    expect(text(t.out)).toContain(
      'archived backend-a (3c7d9fd3): its task is finished: issue 4099 is closed',
    );
    // The roster is regenerated, so it names no archived session.
    expect(t.calls).toContainEqual([process.execPath, 'roster', '--write']);
  });

  test('its pull request landed over 15 minutes ago', () => {
    const t = setup({
      events: [
        ready(4099, {
          claimed_by: OLD_WRITER,
          claimed_at: '2026-12-10T08:00:00Z',
        }),
        {
          subject: 'pr:4200',
          state: 'landed',
          fields: {
            owner_role: 'backend-a',
            refs: ['issue:4099'],
            fixedIssues: [4099],
            landed_at: '2026-12-10T09:40:00Z',
          },
        },
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(text(t.out)).toContain(
      'its task is finished: #4200 for issue 4099 landed',
    );
  });

  test('a landing that merely mentions the claimed issue keeps its session running', () => {
    const t = setup({
      events: [
        ready(4099, { claimed_by: OLD_WRITER }),
        {
          subject: 'pr:4200',
          state: 'landed',
          fields: {
            refs: ['issue:4099'],
            fixedIssues: [],
            landed_at: '2026-12-10T09:40:00Z',
          },
        },
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toContain('it holds the claim on issue 4099');
  });

  test('only a landing after the session started finishes it (an earlier pull request on the issue does not)', () => {
    const landing = (at: string): Event => ({
      subject: 'pr:4150',
      state: 'landed',
      fields: { fixedIssues: [4099], landed_at: at },
    });
    const claim = ready(4099, { claimed_by: OLD_WRITER });
    // The session started at 09:00; #4150 landed at 08:30, before it.
    const old = setup({
      events: [claim, landing('2026-12-10T08:30:00Z')],
      sessions: [idle({ created: '2026-12-10T09:00:00Z' })],
      cooldowns: only,
    });
    recycle(old.deps, old.state);
    expect(archives(old.calls)).toEqual([]);
    expect(text(old.out)).toContain(
      'working: backend-a (3c7d9fd3): it holds the claim on issue 4099',
    );
    // The same pull request landing at 09:30, after it started, does.
    const fresh = setup({
      events: [claim, landing('2026-12-10T09:30:00Z')],
      sessions: [idle({ created: '2026-12-10T09:00:00Z' })],
      cooldowns: only,
    });
    expect(recycle(fresh.deps, fresh.state)).toBe('done');
    expect(text(fresh.out)).toContain(
      'its task is finished: #4150 for issue 4099 landed',
    );
  });

  test.each(['idle', 'closed'])(
    'a session %s with its claim past its TTL is finished, not wedged',
    (status) => {
      const t = setup({
        events: [
          {
            ...ready(4099, { claimed_by: OLD_WRITER }),
            claimUntil: '2026-12-10T09:00:00Z',
          },
        ],
        sessions: [idle({ status })],
        cooldowns: only,
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(text(t.out)).toContain(
        'archived backend-a (3c7d9fd3): its task is finished: it holds no claim on issue 4099 (handed back, never taken, or past its TTL)',
      );
    },
  );

  test('a claim past its TTL still holds while its claimant works (the same rule as crewmill-task)', () => {
    const state = emptyState();
    foldLines(
      state,
      [
        {
          by: 'collector:test',
          subject: 'issue:4099',
          state: 'open',
          fields: { task_role: 'backend' },
        },
        {
          by: OLD_WRITER,
          subject: 'issue:4099',
          fields: {
            claimed_by: OLD_WRITER,
            claim_until: '2026-12-10T09:00:00Z',
          },
        },
        {
          by: 'collector:paseo',
          subject: 'agent:backend-a',
          state: 'working',
          fields: { agent: OLD },
        },
      ].map((event) =>
        JSON.stringify({
          v: 1,
          ts: '2026-12-10T08:00:00Z',
          op: 'set',
          ...event,
        }),
      ),
    );
    expect(
      finished(
        state,
        'backend-a',
        { id: OLD },
        Date.parse('2026-12-10T08:00:00Z'),
        new Date(NOW),
      ),
    ).toEqual({
      done: false,
      waiting: 'claim',
      why: 'it holds the claim on issue 4099',
    });
  });

  test('it released its claim (handed back)', () => {
    const t = setup({
      events: [ready(4099)],
      sessions: [idle()],
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(text(t.out)).toContain(
      'its task is finished: it holds no claim on issue 4099 (handed back, never taken, or past its TTL)',
    );
  });

  test('then the slot gets a fresh session for the next issue in the same tick', () => {
    const t = setup({
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
        ready(4100),
      ],
      sessions: [idle()],
      // Its last start was 10 minutes ago and no earlier tick saw it empty:
      // a finished task skips both the 30-minute gap and the second tick.
      last: { 'backend-a': '2026-12-10T09:50:00Z' },
      unseen: true,
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toHaveLength(1);
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain('role=backend-a');
    expect(runs(t.calls)[0]).toContain('task=4100');
    const order = t.calls.map((call) => call.slice(0, 2).join(' '));
    expect(order.indexOf('paseo archive')).toBeLessThan(
      order.indexOf('paseo run'),
    );
  });

  test('a freed slot waits a tick while the list still shows its archived session', () => {
    const t = setup({
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
        ready(4100),
      ],
      sessions: [idle()],
      staleList: true,
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(archives(t.calls)).toHaveLength(1);
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'waiting: backend-a: the list still shows its archived session 3c7d9fd3; the next tick starts it',
    );
  });

  test('a product landing a minute ago frees the slot at once (no revert-window hold)', () => {
    const landed = (at: string) => ({
      subject: 'pr:4200',
      state: 'landed',
      fields: {
        owner_role: 'backend-a',
        refs: ['issue:4099'],
        fixedIssues: [4099],
        landed_at: at,
      },
    });
    const t = setup({
      events: [
        ready(4099, {
          claimed_by: OLD_WRITER,
          claimed_at: '2026-12-10T08:00:00Z',
        }),
        landed('2026-12-10T09:59:00Z'),
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(text(t.out)).toContain(
      'its task is finished: #4200 for issue 4099 landed',
    );
  });

  test('dry mode prints the archive and changes nothing', () => {
    const t = setup({
      mode: 'dry',
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('dry');
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      `DRY: would archive backend-a (3c7d9fd3): issue 4099 is closed; and its workspace (paseo workspace archive ${OLD_WORKSPACE})`,
    );
  });

  test.each([
    ['outside', 'its folder is outside the reviewed roots'],
    ['checkout', 'it is the main checkout'],
  ] as const)(
    'its workspace stays when its folder is %s: archiving would remove the worktree',
    (folder, why) => {
      const t = setup({
        events: [closedClaim],
        sessions: [idle()],
        folder,
        cooldowns: only,
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(
        t.calls.filter(
          (call) => call[1] === 'workspace' && call[2] === 'archive',
        ),
      ).toEqual([]);
      expect(text(t.out)).toContain(`the workspace of 3c7d9fd3 stays: ${why}`);
    },
  );

  test('ownWorkspace fails closed: no known folder, the main checkout, or outside the roots', () => {
    const roots = [testTempDir('shop-roots-')];
    const inside = join(roots[0]!, 'wt');
    mkdirSync(inside);
    const checkout = join(roots[0]!, 'main');
    mkdirSync(checkout);
    const elsewhere = testTempDir('shop-elsewhere-');
    const old: PaseoAgent = {
      id: OLD,
      name: 'SHOP backend-a',
      status: 'idle',
      workspaceId: OLD_WORKSPACE,
    };
    const place = (folders: (string | undefined)[]) => ({
      checkout,
      roots,
      folders,
    });
    expect(ownWorkspace(old, [old], place([undefined, '']))).toEqual({
      stays: 'its folder is not known',
    });
    expect(ownWorkspace(old, [old], place([inside, checkout]))).toEqual({
      stays: 'it is the main checkout',
    });
    expect(ownWorkspace(old, [old], place([inside, elsewhere]))).toEqual({
      stays: 'its folder is outside the reviewed roots',
    });
    // A folder that is gone cannot be placed under the roots either.
    expect(ownWorkspace(old, [old], place([join(roots[0]!, 'gone')]))).toEqual({
      stays: 'its folder is outside the reviewed roots',
    });
    expect(ownWorkspace(old, [old], place([undefined, inside]))).toEqual({
      id: OLD_WORKSPACE,
    });
  });

  test('a workspace the session list gives no folder for, placed under the roots by inspect and the workspace list, goes with it', () => {
    const t = setup({
      events: [closedClaim],
      sessions: [idle()],
      folder: 'listOnly',
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(t.calls).toContainEqual([
      'paseo',
      'workspace',
      'archive',
      OLD_WORKSPACE,
    ]);
  });

  test.each([
    ['running a turn', { status: 'running' }, [], 'status is running'],
    [
      'with its pull request open',
      {},
      [
        {
          subject: 'pr:4200',
          state: 'review',
          fields: { owner_role: 'backend-a' },
        },
      ],
      'its pull request #4200 is still open (review)',
    ],
    [
      'with its pull request in the merge queue',
      {},
      [
        {
          subject: 'pr:4200',
          state: 'queued',
          by: 'collector:slots',
          fields: { refs: ['issue:4099'] },
        },
      ],
      'its pull request #4200 is still open (queued)',
    ],
    [
      'while it holds the claim on an open issue',
      {},
      [],
      'it holds the claim on issue 4099',
    ],
    [
      'in its first 15 minutes with no claim yet',
      { created: '2026-12-10T09:50:00Z' },
      'unclaimed',
      'it started under 15 minutes ago and holds no claim yet',
    ],
  ] as const)('never %s', (_name, session, extra, why) => {
    const issue =
      extra === 'unclaimed'
        ? ready(4099)
        : {
            subject: 'issue:4099',
            state: 'open',
            fields: {
              task_role: 'backend',
              claimed_by: OLD_WRITER,
              claimed_at: '2026-12-10T09:00:00Z',
            },
          };
    const t = setup({
      events: [issue, ...(extra === 'unclaimed' ? [] : extra)],
      sessions: [idle(session)],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(`working: backend-a (3c7d9fd3): ${why}`);
  });

  describe('a pull request that does not pin the slot (issue 4131)', () => {
    const OTHER = 'dddddddd-1111-4222-8333-444444444444';
    const pr = (fields: Record<string, unknown>): Event => ({
      subject: 'pr:4200',
      state: 'review',
      fields: { owner_role: 'backend-a', owner: OLD, ...fields },
    });
    const held: Event = {
      ...ready(4099, { desk_handoff: 'the desk owns the landing' }),
      by: 'collector:desk-issues',
    };
    const archived = (t: ReturnType<typeof setup>) =>
      t.calls.some((call) => call.join(' ') === `paseo archive ${OLD}`);

    test('a pull request whose every issue the desk holds does not keep the session working', () => {
      const t = setup({
        events: [held, pr({ refs: ['issue:4099'] })],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(true);
    });

    test('the same pull request keeps it working while the desk holds nothing', () => {
      const t = setup({
        events: [ready(4099), pr({ refs: ['issue:4099'] })],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
      expect(text(t.out)).toContain(
        'its pull request #4200 is still open (review)',
      );
    });

    test('a pull request that also names an issue the desk does not hold keeps it working', () => {
      const t = setup({
        events: [held, ready(4300), pr({ refs: ['issue:4099', 'issue:4300'] })],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
    });

    test('a pull request that closes an issue no desk holds keeps the session working, though a ref names a held one', () => {
      const t = setup({
        events: [
          held,
          ready(4300),
          pr({ refs: ['issue:4099'], closes: [4300] }),
        ],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
    });

    test("a pull request that closes the session's own closed task keeps it working though a ref names an earlier one", () => {
      const t = setup({
        events: [
          closedClaim,
          ready(4000),
          pr({ owner: OTHER, refs: ['issue:4000'], closes: [4099] }),
        ],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
    });

    describe('a closed bundle', () => {
      const bundle: Event = {
        ...ready(4099, { bundle: true, claimed_by: OLD_WRITER }),
        state: 'closed',
      };
      const member = ready(4101, { issue_parent: '4099' });

      test('a pull request naming one of its members keeps the session working', () => {
        const t = setup({
          events: [
            bundle,
            member,
            ready(4000),
            pr({ owner: OTHER, refs: ['issue:4101'] }),
          ],
          sessions: [idle()],
          cooldowns: only,
        });
        recycle(t.deps, t.state);
        expect(archived(t)).toBe(false);
      });

      test('one naming only an unrelated earlier issue does not', () => {
        const t = setup({
          events: [
            bundle,
            member,
            ready(4000),
            pr({ owner: OTHER, refs: ['issue:4000'] }),
          ],
          sessions: [idle()],
          cooldowns: only,
        });
        recycle(t.deps, t.state);
        expect(archived(t)).toBe(true);
      });
    });

    test("without the session's ID the pull request pins", () => {
      const state = setup({
        events: [closedClaim, ready(4000)],
      }).state;
      const facts = { issues: ['4000'], owner: OTHER };
      expect(pinsSession(state, facts, '4099', undefined)).toBe(true);
      expect(pinsSession(state, facts, '4099', OLD)).toBe(false);
    });

    test('a pull request of an earlier task, left by another session, does not hold a session whose own task is closed', () => {
      const t = setup({
        events: [
          closedClaim,
          ready(4000),
          pr({ owner: OTHER, refs: ['issue:4000'] }),
        ],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(true);
    });

    test.each([
      ['it owns the pull request itself', { owner: OLD, refs: ['issue:4000'] }],
      [
        'the pull request names its own task',
        { owner: OTHER, refs: ['issue:4099'] },
      ],
      ['the pull request names no issue', { owner: OTHER }],
    ])(
      'a closed task still keeps the session working when %s',
      (_why, fields) => {
        const t = setup({
          events: [closedClaim, ready(4000), pr(fields)],
          sessions: [idle()],
          cooldowns: only,
        });
        recycle(t.deps, t.state);
        expect(archived(t)).toBe(false);
      },
    );

    test('a pull request of an earlier task still holds a session whose own task is open', () => {
      const t = setup({
        events: [
          ready(4099, {
            claimed_by: OLD_WRITER,
            claimed_at: '2026-12-10T09:00:00Z',
          }),
          ready(4000),
          pr({ owner: OTHER, refs: ['issue:4000'] }),
        ],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
      expect(text(t.out)).toContain('its pull request #4200 is still open');
    });

    const livePull = (body: string, t: ReturnType<typeof setup>) => {
      const run = t.deps.run;
      t.deps.run = (command, args, ...rest) =>
        command === 'gh' && args[1]?.includes('/comments?')
          ? { code: 0, stderr: '', stdout: '[]' }
          : command === 'gh' &&
              args[1] === `repos/${PRODUCT_REPO}/pulls?state=open&per_page=100`
            ? {
                code: 0,
                stderr: '',
                stdout: JSON.stringify([
                  {
                    number: 4201,
                    state: 'open',
                    draft: true,
                    body,
                    head: {
                      sha: 'a9818cd41fd3f09d2a3629c189c282c2a028504b',
                      ref: 'backend-a/issue-4000',
                      repo: { full_name: PRODUCT_REPO },
                    },
                    updated_at: NOW,
                  },
                ]),
              }
            : run(command, args, ...rest);
    };
    const body = (issue: number) =>
      `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue ${issue}\n`;

    test('a live pull request the desk holds does not keep a session with no claim', () => {
      const t = setup({
        events: [held],
        sessions: [idle()],
        cooldowns: only,
      });
      livePull(body(4099), t);
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(true);
    });

    test('a live pull request of a task nobody holds keeps it working', () => {
      const t = setup({
        events: [ready(4099)],
        sessions: [idle()],
        cooldowns: only,
      });
      livePull(body(4099), t);
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
      expect(text(t.out)).toContain('its pull request is still open');
    });

    test('a failed read of the open pull requests keeps the session and says why', () => {
      const t = setup({
        events: [ready(4099)],
        sessions: [idle()],
        cooldowns: only,
      });
      const run = t.deps.run;
      t.deps.run = (command, args, ...rest) =>
        command === 'gh' && args[1]?.includes('/pulls?')
          ? { code: 1, stderr: 'rate limited', stdout: '' }
          : run(command, args, ...rest);
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(false);
      expect(text(t.out)).toContain(
        'its open pull requests could not be checked',
      );
    });

    test('freeing the session frees its place under the builder cap within the same tick', () => {
      const running = (role: string, id: string, task: string) => ({
        id,
        role,
        status: 'running',
        task,
      });
      const t = setup({
        events: [held, ready(4101), pr({ refs: ['issue:4099'] })],
        sessions: [
          idle(),
          running('backend-b', 'bbbbbbbb-1111-4222-8333-444444444444', '4098'),
          running('realtime', 'cccccccc-1111-4222-8333-444444444444', '4097'),
        ],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(true);
      expect(text(t.out)).not.toContain('builder sessions run, the cap is');
      expect(runs(t.calls)).toHaveLength(1);
    });
  });

  test('never while a process of its own is alive', () => {
    const t = setup({
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
      ],
      sessions: [idle()],
      aliveProcess: true,
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toMatch(
      /working: backend-a \(3c7d9fd3\): .* of its own is alive/,
    );
  });

  test('archives a finished session even if its slot has a legacy stop', () => {
    const t = setup({
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
      ],
      sessions: [idle()],
      stopped: [...BUILDERS],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
  });

  test('a pending heartbeat keeps it', () => {
    const now = new Date(NOW);
    const state = emptyState();
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-10T08:00:00Z',
        op: 'set',
        by: 'collector:paseo',
        subject: 'agent:backend-a',
        state: 'working',
        fields: { agent: OLD, heartbeats: 2 },
      }),
    ]);
    expect(
      finished(
        state,
        'backend-a',
        { id: OLD },
        Date.parse('2026-12-10T08:00:00Z'),
        now,
      ),
    ).toEqual({ done: false, why: 'it has 2 pending heartbeats' });
  });
});

describe('a closed session that holds no claim frees its slot (issue 4967)', () => {
  const only = BUILDERS.filter((slot) => slot !== 'backend-a');
  /** Claimed by the old session, past its TTL: a closed session renews nothing. */
  const lapsed: Event = {
    subject: 'issue:4099',
    state: 'open',
    fields: { task_role: 'backend', claimed_by: OLD_WRITER },
    claimUntil: '2026-12-10T09:00:00Z',
  };
  const review: Event = {
    subject: 'pr:4200',
    state: 'review',
    fields: { owner_role: 'backend-a', owner: OLD, refs: ['issue:4099'] },
  };
  /** The Paseo collector saw the roster's session closed at `since`. */
  const seen = (since: string): Event => ({
    subject: 'agent:backend-a',
    state: 'gone',
    by: 'collector:paseo',
    fields: { status: 'closed', agent: OLD, closed_since: since },
  });
  /** The collector saw it closed at `since`, outside the roster. */
  const listedClosed = (since: string): Event => ({
    subject: 'agent:backend-a',
    by: 'collector:paseo',
    fields: { closed_sessions: [{ id: OLD, since }] },
  });
  const closed = (updated: string) => ({
    id: OLD,
    role: 'backend-a',
    status: 'closed',
    task: '4099',
    updated,
  });
  const archivedOld = (t: ReturnType<typeof setup>) =>
    t.calls.some((call) => call.join(' ') === `paseo archive ${OLD}`);
  const workspaceArchives = (t: ReturnType<typeof setup>) =>
    t.calls.filter((call) => call[1] === 'workspace' && call[2] === 'archive');

  test('recycle archives a closed, unclaimed, unarchived session and starts its slot in the same pass', () => {
    const t = setup({
      events: [lapsed, review, ready(4100), seen('2026-12-10T09:30:00Z')],
      // Quiet for 30 minutes, and still the roster's session of the slot.
      sessions: [closed('2026-12-10T09:30:00Z')],
      rows: { 'backend-a': OLD },
      last: { 'backend-a': '2026-12-10T09:50:00Z' },
      unseen: true,
      cooldowns: only,
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(archivedOld(t)).toBe(true);
    expect(text(t.out)).toContain(
      'archived backend-a (3c7d9fd3): its task is finished: it closed holding no claim on issue 4099 and left its pull request #4200 (review) open, its owner marker still naming it',
    );
    // Its worktree may hold work for whoever takes the pull request over.
    expect(workspaceArchives(t)).toEqual([]);
    expect(text(t.out)).toContain(
      'the workspace of 3c7d9fd3 stays: it left pull request #4200 open',
    );
    // The seat is free in the same pass: a fresh session starts on it.
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain('role=backend-a');
    const order = t.calls.map((call) => call.slice(0, 2).join(' '));
    expect(order.indexOf('paseo archive')).toBeLessThan(
      order.indexOf('paseo run'),
    );
  });

  test('a session outside the roster counts its grace from its closed_sessions entry', () => {
    for (const [since, archive] of [
      ['2026-12-10T09:46:00Z', false],
      ['2026-12-10T09:44:00Z', true],
    ] as const) {
      const t = setup({
        events: [lapsed, review, listedClosed(since)],
        sessions: [closed('2026-12-10T09:30:00Z')],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archivedOld(t)).toBe(archive);
    }
  });

  test('one the collector has not seen closed yet stays, however old its last update', () => {
    const t = setup({
      events: [lapsed, review],
      sessions: [closed('2026-12-10T08:00:00Z')],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain(
      'working: backend-a (3c7d9fd3): its pull request #4200 is still open (review)',
    );
  });

  test('a factory pull request the fold does not hold no longer keeps it either', () => {
    const t = setup({
      events: [lapsed, seen('2026-12-10T09:30:00Z')],
      sessions: [closed('2026-12-10T09:30:00Z')],
      pulls: [
        {
          factory: true,
          number: 245,
          branch: 'backend-a/issue-4099-factory',
          owner: OLD,
          draft: false,
        },
      ],
      cooldowns: only,
    });
    // On the collected state, which the resume below re-reads (issue 4977).
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, current(t.deps.paths));
    expect(archivedOld(t)).toBe(true);
    expect(text(t.out)).toContain(
      `it closed holding no claim on issue 4099 and left its pull request ${FACTORY.repo}#245 open, its owner marker still naming it`,
    );
    expect(workspaceArchives(t)).toEqual([]);
  });

  test('a failed read of the open pull requests keeps it', () => {
    const t = setup({
      events: [lapsed, seen('2026-12-10T09:30:00Z')],
      sessions: [closed('2026-12-10T09:30:00Z')],
      factoryReadFails: /\/pulls\?/,
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain(
      'working: backend-a (3c7d9fd3): its open pull requests could not be checked',
    );
  });

  test('within the grace it stays, by Paseo time and by when the collector saw it close', () => {
    for (const [updated, closedSince] of [
      ['2026-12-10T09:46:00Z', '2026-12-10T09:30:00Z'],
      ['2026-12-10T09:30:00Z', '2026-12-10T09:46:00Z'],
    ] as const) {
      const t = setup({
        events: [lapsed, review, seen(closedSince)],
        sessions: [closed(updated)],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archivedOld(t)).toBe(false);
      expect(text(t.out)).toContain(
        'working: backend-a (3c7d9fd3): its pull request #4200 is still open (review)',
      );
    }
  });

  test('a closed session that still holds its claim is left alone', () => {
    const t = setup({
      events: [
        { ...lapsed, claimUntil: '2026-12-10T12:00:00Z' },
        review,
        seen('2026-12-10T08:30:00Z'),
      ],
      sessions: [closed('2026-12-10T08:30:00Z')],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain('closed, holding #4099');
  });

  test('an idle session with no claim is still kept by its open pull request', () => {
    const t = setup({
      events: [lapsed, review],
      sessions: [{ ...closed('2026-12-10T08:30:00Z'), status: 'idle' }],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain('its pull request #4200 is still open');
  });

  test('a session that wakes before the archive stays', () => {
    const t = setup({
      events: [lapsed, review, seen('2026-12-10T09:30:00Z')],
      sessions: [closed('2026-12-10T09:30:00Z')],
      runsLater: OLD,
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain('status is running again');
  });

  test('a session that changes before the archive stays', () => {
    const t = setup({
      events: [lapsed, review, seen('2026-12-10T09:30:00Z')],
      sessions: [closed('2026-12-10T09:30:00Z')],
      cooldowns: only,
    });
    const run = t.deps.run;
    let inspects = 0;
    t.deps.run = (command, args) => {
      const result = run(command, args);
      if (args[0] !== 'inspect' || args[1] !== OLD || ++inspects < 2)
        return result;
      return {
        ...result,
        stdout: JSON.stringify({
          ...JSON.parse(result.stdout),
          UpdatedAt: '2026-12-10T09:59:00Z',
        }),
      };
    };
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain('the session changed before archiving');
  });

  test('a dry pass names the archive and does not make it', () => {
    const t = setup({
      mode: 'dry',
      events: [lapsed, review, seen('2026-12-10T09:30:00Z')],
      sessions: [closed('2026-12-10T09:30:00Z')],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(archivedOld(t)).toBe(false);
    expect(text(t.out)).toContain(
      'DRY: would archive backend-a (3c7d9fd3): it closed holding no claim on issue 4099',
    );
  });

  // The next session of the slot takes the pull request over itself, on the
  // left session's worktree, instead of the lead restamping its owner marker
  // (issue 4977).
  describe('its task goes on in a fresh session of the slot, which adopts the pull request (issue 4977)', () => {
    const kept = (home: string) =>
      JSON.parse(
        readFileSync(join(home, 'task-costs.json'), 'utf8'),
      ) as CostBook;
    const prompt = (calls: string[][]) => runs(calls)[0]!.at(-2)!;
    const toLead = (calls: string[][]) =>
      calls.filter((call) => call[1] === 'send' && call[2] === LEAD);
    const toLeadText = (calls: string[][]) => toLead(calls)[0]?.[3];
    const saved = (home: string) =>
      join(home, 'task-handovers', `issue-4099-${OLD}.md`);
    const productPull = {
      number: 4200,
      branch: 'backend-a/issue-4099-20261210-0800',
      owner: OLD,
      draft: false,
    };
    const factoryPull = {
      factory: true,
      number: 245,
      branch: 'backend-a/issue-4099-factory',
      owner: OLD,
      draft: false,
    };
    /** A left-behind stop recycle recorded at 09:00 for the factory PR. */
    const leftStop = (extra: Record<string, unknown> = {}) => ({
      slot: 'backend-a' as const,
      issue: '4099',
      kind: 'left' as const,
      pull: 'factory-pr:245',
      startedAt: '2026-12-10T02:00:00Z',
      checkedAt: '2026-12-10T09:00:00Z',
      archivedAt: '2026-12-10T09:00:00Z',
      ...extra,
    });
    const costs = (stops: Record<string, unknown>): CostBook =>
      ({ finished: {}, told: {}, hardStops: stops }) as CostBook;
    /** One recycle pass on the collected state, as the factory runs it. */
    const pass = (t: ReturnType<typeof setup>) => {
      appendLines(t.deps.paths, t.lines);
      return recycle(t.deps, current(t.deps.paths));
    };

    test('a product pull request: archived, recorded and resumed in the same pass with the adopt prompt', () => {
      const t = setup({
        events: [lapsed, review, ready(4100), seen('2026-12-10T09:30:00Z')],
        sessions: [closed('2026-12-10T09:30:00Z')],
        rows: { 'backend-a': OLD },
        pulls: [productPull],
        unseen: true,
        cooldowns: only,
      });
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        '# Current\nTwo review findings left on #4200.\n## History\n',
      );
      expect(pass(t)).toBe('done');
      expect(archivedOld(t)).toBe(true);
      expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
        slot: 'backend-a',
        issue: '4099',
        kind: 'left',
        pull: 'pr:4200',
        archivedAt: NOW.replace('Z', '.000Z'),
        resumedAt: NOW.replace('Z', '.000Z'),
        resumedBy: NEW,
      });
      expect(readFileSync(saved(t.home), 'utf8')).toContain(
        'Two review findings left on #4200.',
      );
      expect(runs(t.calls)).toHaveLength(1);
      const args = runs(t.calls)[0]!;
      expect(args).toContain(`${PRODUCT.labels.taskSession}=4099`);
      expect(args).toContain('role=backend-a');
      expect(prompt(t.calls)).toContain(
        'a fresh session continuing a task whose previous session closed without its claim while its pull request was still open, and was archived.',
      );
      expect(prompt(t.calls)).toContain(
        'Your task is issue #4099, and its open pull request is #4200: continue it. First run `crewmill-task adopt pr:4200`',
      );
      expect(prompt(t.calls)).toContain(saved(t.home));
      expect(prompt(t.calls)).not.toContain('crewmill-task claim');
      expect(prompt(t.calls)).not.toContain('eight-hour stop, the lead');
      // On the left session's own worktree, which may hold unpushed work.
      expect(
        t.calls.find((call) => call[1] === 'workspace' && call[2] === 'create'),
      ).toContain(join(t.program, 'wt-old'));
      expect(text(t.out)).toContain(
        `started backend-a: aaaaaaaa for issue 4099 (resumed after the left-behind archive of 3c7d9fd3)`,
      );
      expect(toLead(t.calls)).toEqual([]);
    });

    test('a factory pull request: the same, with the factory PR to adopt', () => {
      const t = setup({
        events: [lapsed, ready(4100), seen('2026-12-10T09:30:00Z')],
        sessions: [closed('2026-12-10T09:30:00Z')],
        rows: { 'backend-a': OLD },
        pulls: [factoryPull],
        unseen: true,
        cooldowns: only,
      });
      expect(pass(t)).toBe('done');
      expect(archivedOld(t)).toBe(true);
      expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
        kind: 'left',
        pull: 'factory-pr:245',
        resumedBy: NEW,
      });
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
      expect(prompt(t.calls)).toContain(
        `Your task is issue #4099, and its open pull request is ${FACTORY.repo}#245: continue it. First run \`crewmill-task adopt factory-pr:245\``,
      );
    });

    test('no other slot starts the issue while it waits for its own slot', () => {
      // backend-a is busy on another task; backend-b is free, and issue 4099
      // (its pull request the factory's) is first in backend-b's list too.
      const run = (costsBook?: CostBook) =>
        setup({
          events: [lapsed, ready(4101)],
          sessions: [
            {
              id: NEW,
              role: 'backend-a',
              task: '4100',
              status: 'running',
              created: '2026-12-10T09:30:00Z',
            },
          ],
          pulls: [factoryPull],
          cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
          costs: costsBook,
        });
      const without = run();
      pass(without);
      expect(runs(without.calls)[0]).toContain(
        `${PRODUCT.labels.taskSession}=4099`,
      );
      const t = run(costs({ [OLD]: leftStop() }));
      pass(t);
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain('role=backend-b');
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4101`);
      expect(toLead(t.calls)).toEqual([]);
    });

    test('the desk hears of it only when it is not resumed within two hours, in its own words', () => {
      const busy = {
        id: NEW,
        role: 'backend-a',
        task: '4100',
        status: 'running',
        created: '2026-12-10T09:30:00Z',
      };
      const early = setup({
        events: [lapsed],
        sessions: [busy],
        pulls: [factoryPull],
        cooldowns: only,
        costs: costs({ [OLD]: leftStop() }),
      });
      pass(early);
      expect(toLead(early.calls)).toEqual([]);
      const late = setup({
        events: [lapsed],
        sessions: [busy],
        pulls: [factoryPull],
        cooldowns: only,
        costs: costs({
          [OLD]: leftStop({
            checkedAt: '2026-12-10T07:30:00Z',
            archivedAt: '2026-12-10T07:30:00Z',
          }),
        }),
      });
      pass(late);
      expect(toLead(late.calls)).toHaveLength(1);
      expect(toLeadText(late.calls)).toContain(
        'BLOCKED: backend-a on issue 4099 closed holding no claim and was archived after 5h 30m, leaving its pull request factory-pr:245 open.',
      );
      expect(kept(late.home).hardStops?.[OLD]?.deskAt).toBe(
        NOW.replace('Z', '.000Z'),
      );
    });

    test('a second stop of a resumed task is not resumed again and goes to the desk', () => {
      const first = 'bbbbbbbb-1111-4222-8333-444444444444';
      const t = setup({
        events: [lapsed],
        pulls: [factoryPull],
        cooldowns: only,
        costs: costs({
          [first]: leftStop({
            startedAt: '2026-12-09T20:00:00Z',
            resumedAt: '2026-12-10T02:00:00Z',
            resumedBy: OLD,
          }),
          [OLD]: leftStop(),
        }),
      });
      pass(t);
      expect(runs(t.calls).flat()).not.toContain(
        `${PRODUCT.labels.taskSession}=4099`,
      );
      expect(toLead(t.calls)).toHaveLength(1);
      expect(toLeadText(t.calls)).toContain(
        'Its task was already resumed once after a stop, and it is not resumed again.',
      );
    });

    // G6 on #256: the pull request recorded, and so named for adoption, is the
    // left session's own (its marker) and names its task.
    test.each([
      ['its marker names another session', { owner: LEAD }],
      ['it has no owner marker', { owner: '' }],
      [
        'the session owns it but it names another issue',
        { number: 246, branch: 'backend-a/issue-4111-flake' },
      ],
    ])(
      'a left session is archived without a stop to resume when %s',
      (_why, change) => {
        const t = setup({
          events: [lapsed, ready(4100), seen('2026-12-10T09:30:00Z')],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [{ ...factoryPull, ...change }],
          unseen: true,
          cooldowns: only,
        });
        pass(t);
        expect(archivedOld(t)).toBe(true);
        expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();
        for (const call of runs(t.calls))
          expect(call.at(-2)).not.toContain('First run `crewmill-task adopt');
      },
    );

    test('a session that left two pull requests open on its task records one and logs the other', () => {
      const t = setup({
        events: [lapsed, review, ready(4100), seen('2026-12-10T09:30:00Z')],
        sessions: [closed('2026-12-10T09:30:00Z')],
        rows: { 'backend-a': OLD },
        pulls: [productPull, factoryPull],
        unseen: true,
        cooldowns: only,
      });
      pass(t);
      expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
        pull: 'pr:4200',
      });
      expect(text(t.out)).toContain(
        'backend-a (3c7d9fd3) also left factory-pr:245 open on issue 4099: its marker still names the archived session; adopt it by hand',
      );
    });

    test('a closed pull request drops the stop without telling the desk', () => {
      const t = setup({
        events: [lapsed],
        pulls: [],
        cooldowns: only,
        costs: costs({ [OLD]: leftStop() }),
      });
      pass(t);
      expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();
      expect(text(t.out)).toContain(
        "dropped the left-behind backend-a session's stop on issue 4099: its pull request factory-pr:245 is closed or another session's",
      );
      expect(toLead(t.calls)).toEqual([]);
    });

    test('a cleared marker keeps the stop until the desk is told, then hands the issue back', () => {
      const unowned = { ...factoryPull, owner: '' };
      const before = setup({
        events: [lapsed],
        pulls: [unowned],
        cooldowns: only,
        // Started when Paseo's inspect says, so the resume confirms it.
        costs: costs({
          [OLD]: leftStop({ startedAt: '2026-12-10T08:00:00Z' }),
        }),
      });
      pass(before);
      // Still resumed: adopt takes a pull request with no marker.
      expect(prompt(before.calls)).toContain(
        'First run `crewmill-task adopt factory-pr:245`',
      );
      const after = setup({
        events: [lapsed],
        pulls: [unowned],
        cooldowns: BUILDERS,
        costs: costs({
          [OLD]: leftStop({ deskAt: '2026-12-10T09:30:00Z' }),
        }),
      });
      pass(after);
      expect(kept(after.home).hardStops?.[OLD]).toBeUndefined();
      expect(text(after.out)).toContain(
        "dropped the left-behind backend-a session's stop on issue 4099: the lead cleared the owner marker of its pull request factory-pr:245 after the desk was told",
      );
      expect(toLead(after.calls)).toEqual([]);
    });

    test('a pull request another session adopted drops the stop without telling the desk', () => {
      const t = setup({
        // Adopting moved the claim too.
        events: [
          {
            ...lapsed,
            fields: { ...lapsed.fields, claimed_by: 'backend-b:9cf01db2' },
            claimUntil: '2026-12-10T12:00:00Z',
          },
        ],
        pulls: [{ ...factoryPull, owner: LEAD }],
        cooldowns: only,
        costs: costs({ [OLD]: leftStop() }),
      });
      pass(t);
      expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();
      expect(text(t.out)).toContain(
        "dropped the left-behind backend-a session's stop on issue 4099: its pull request factory-pr:245 is closed or another session's",
      );
      expect(runs(t.calls).flat()).not.toContain(
        `${PRODUCT.labels.taskSession}=4099`,
      );
      expect(toLead(t.calls)).toEqual([]);
    });

    test('an unread pull request list neither resumes nor tells the desk', () => {
      const t = setup({
        events: [lapsed],
        pulls: [factoryPull],
        factoryReadFails: /\/pulls\?/,
        cooldowns: only,
        costs: costs({
          [OLD]: leftStop({
            checkedAt: '2026-12-10T07:30:00Z',
            archivedAt: '2026-12-10T07:30:00Z',
          }),
        }),
      });
      pass(t);
      expect(runs(t.calls).flat()).not.toContain(
        `${PRODUCT.labels.taskSession}=4099`,
      );
      expect(toLead(t.calls)).toEqual([]);
      expect(kept(t.home).hardStops?.[OLD]).toMatchObject({ kind: 'left' });
    });

    test('a dry pass says it would resume and starts nothing', () => {
      const t = setup({
        mode: 'dry',
        events: [lapsed],
        pulls: [factoryPull],
        cooldowns: only,
        costs: costs({ [OLD]: leftStop() }),
      });
      pass(t);
      expect(text(t.out)).toContain(
        'DRY: would resume backend-a on issue 4099 after its left-behind archive',
      );
      expect(runs(t.calls)).toEqual([]);
    });

    test.each([
      ['no pull request', { pull: undefined }],
      ['a pull request of no kind', { pull: '245' }],
      ['an unknown kind', { kind: 'other' }],
      ['a pull request on a hard stop', { kind: undefined }],
    ])('a cost record whose stop has %s is not one', (_why, change) => {
      const stop = { ...leftStop(), ...change };
      expect(parseCostBook(costs({ [OLD]: stop }))).toBeNull();
      expect(parseCostBook(costs({ [OLD]: leftStop() }))).not.toBeNull();
    });
  });
});

describe('the task runner handles an idle claim without activity', () => {
  const claim = ready(4099, { claimed_by: OLD_WRITER });
  const claimant = (
    extra: Partial<NonNullable<Options['sessions']>[number]> = {},
  ) => ({
    id: OLD,
    role: 'backend-a',
    task: '4099',
    updated: '2026-12-10T09:30:00Z',
    ...extra,
  });
  const sendsTo = (calls: string[][], id: string) =>
    calls.filter((call) => call[1] === 'send' && call[2] === id);
  const handoverPath = (program: string) =>
    join(program, 'handover', 'backend-a.md');
  const sha = 'a'.repeat(40);
  const pull = {
    number: 94,
    draft: false,
    head: {
      sha,
      ref: 'backend-a/issue-4099',
      repo: { full_name: FACTORY.repo },
    },
    updated_at: '2026-12-10T09:00:00Z',
  };

  const openPulls = (
    t: ReturnType<typeof setup>,
    repo: string,
    rows: unknown[],
  ) => {
    const run = t.deps.run;
    t.deps.run = (command, args) => {
      if (command !== 'gh' || !args[1]?.startsWith(`repos/${repo}/pulls?`))
        return run(command, args);
      t.calls.push([command, ...args]);
      return { code: 0, stderr: '', stdout: JSON.stringify(rows) };
    };
  };

  const closedAt = '2026-12-10T09:30:00Z';
  const closedAgent: Event = {
    subject: 'agent:backend-a',
    state: 'gone',
    by: 'collector:paseo',
    fields: { status: 'closed', agent: OLD, closed_since: closedAt },
  };

  const setupClosedClaim = () => {
    const t = setup({
      events: [claim, closedAgent],
      sessions: [claimant({ status: 'closed' })],
      rows: { 'backend-a': OLD },
    });
    appendLines(t.deps.paths, t.lines);
    return t;
  };

  const factoryActivity = (
    t: ReturnType<typeof setup>,
    {
      checks = [],
      comments = [],
    }: {
      checks?: readonly unknown[] | null;
      comments?: readonly unknown[] | null;
    } = {},
  ) => {
    const run = t.deps.run;
    t.deps.run = (command, args) => {
      if (command !== 'gh' || args[0] !== 'api') return run(command, args);
      const endpoint = args[1];
      const data = endpoint?.includes('/check-runs?')
        ? checks === null
          ? null
          : { check_runs: checks }
        : endpoint?.includes('/issues/94/comments?')
          ? comments
          : undefined;
      if (data === undefined) return run(command, args);
      t.calls.push([command, ...args]);
      return data === null
        ? { code: 1, stderr: 'GitHub read failed', stdout: '' }
        : { code: 0, stderr: '', stdout: JSON.stringify(data) };
    };
  };

  const activityAt = '2026-12-10T09:41:00Z';
  const factoryCheck = {
    ...FACTORY.requiredChecks[0]!,
    status: 'completed',
    head_sha: sha,
    completed_at: activityAt,
  };
  const factoryVerdict = {
    body: `g6-approved ${sha}`,
    user: { login: FACTORY.reviewerLogin },
    updated_at: activityAt,
  };

  const moveClaim = (t: ReturnType<typeof setup>, claimedAt: unknown) => {
    appendLines(t.deps.paths, [
      JSON.stringify({
        v: 1,
        op: 'set',
        ts: NOW,
        by: 'backend-a:aaaaaaaa',
        subject: 'issue:4099',
        fields: {
          claimed_by: 'backend-a:aaaaaaaa',
          claimed_at: claimedAt,
          claim_until: '2026-12-10T14:00:00Z',
        },
      }),
    ]);
  };

  test('takes handoff references from PR prose, including qualified factory references', () => {
    expect(
      handoffRefs(
        'Refs: issue 3643\n\n```md\nRefs: issue 3618\n```\n\n> Refs: issue 3614\n',
      ),
    ).toEqual(['3643']);
    expect(
      handoffRefs(
        `Refs: ${PRODUCT_REPO}#3643\nRefs: elsewhere/Shop#3614\n`,
        PRODUCT_REPO,
      ),
    ).toEqual(['3643']);
  });

  test.each([
    'quiet again',
    'explicit dependency wait',
    'handover progress',
    'session changed',
    'activity unreadable',
  ] as const)(
    'revives a closed claimant once and reconciles the next closure (%s)',
    (scenario) => {
      const original = claimant({
        status: 'closed',
        updated: '2026-12-10T08:40:00Z',
      });
      const replacement = claimant({
        id: NEW,
        status: 'closed',
        created: NOW,
        updated: '2026-12-10T10:05:00Z',
      });
      const t = setup({
        events: [claim, closedAgent],
        sessions: [original, replacement],
        rows: { 'backend-a': OLD },
      });
      appendLines(t.deps.paths, t.lines);
      const handover = 'Reproduced the issue. The factory draft is open.';
      writeFileSync(
        handoverPath(t.program),
        handover + '\n\n## History\nOld work.\n',
      );
      openPulls(t, FACTORY.repo, [{ ...pull, draft: true }]);
      factoryActivity(t);
      const run = t.deps.run;
      const next = 'bbbbbbbb-1111-4222-8333-444444444444';
      let replaced = false;
      let handoffObserved = false;
      t.deps.run = (command, args) => {
        const result = run(command, args);
        if (command !== 'paseo') return result;
        if (replaced && args[0] === 'run')
          return { ...result, stdout: JSON.stringify({ id: next }) };
        if (scenario === 'session changed' && args[1] === NEW) {
          if (args[0] === 'logs') handoffObserved = true;
          if (args[0] === 'inspect' && handoffObserved) {
            const inspected = JSON.parse(result.stdout) as Inspected;
            inspected.UpdatedAt = '2026-12-10T10:35:00Z';
            return { ...result, stdout: JSON.stringify(inspected) };
          }
        }
        if (args[0] !== 'ls') return result;
        const hidden = replaced ? OLD : NEW;
        const rows = (JSON.parse(result.stdout) as PaseoAgent[]).filter(
          (row) => row.id !== hidden,
        );
        return { ...result, stdout: JSON.stringify(rows) };
      };
      let now = '2026-12-10T09:59:59Z';
      t.deps.now = () => new Date(now);
      const pass = () => recycle(t.deps, current(t.deps.paths));
      pass();
      expect(runs(t.calls)).toHaveLength(0);
      now = NOW;
      pass();
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]?.at(-2)).toContain(handoverPath(t.program));
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
      ).toBe('backend-a:aaaaaaaa');

      replaced = true;
      const roster = join(t.home, 'roster.md');
      writeFileSync(roster, readFileSync(roster, 'utf8').replace(OLD, NEW));
      appendLines(t.deps.paths, [
        JSON.stringify({
          v: 1,
          ts: '2026-12-10T10:05:00Z',
          op: 'set',
          by: 'collector:paseo',
          subject: 'agent:backend-a',
          fields: {
            status: 'closed',
            agent: NEW,
            closed_since: '2026-12-10T10:05:00Z',
          },
        }),
      ]);
      now = '2026-12-10T10:34:59Z';
      pass();
      expect(archives(t.calls)).toHaveLength(1);
      now = '2026-12-10T10:35:00Z';
      if (scenario === 'activity unreadable')
        factoryActivity(t, { checks: null });
      if (scenario === 'handover progress')
        writeFileSync(
          handoverPath(t.program),
          'Fixed the first failure and recorded a new reproduction.',
        );
      if (scenario === 'explicit dependency wait') {
        const writeWait = (by: string, fields: Record<string, unknown>) =>
          appendLines(t.deps.paths, [
            JSON.stringify({
              v: 1,
              ts: now,
              op: 'set',
              by,
              subject: 'issue:4099',
              fields,
            }),
          ]);
        writeWait('backend-a:aaaaaaaa', {
          waiting_on: 'issue:4072',
          waiting_role: 'backend-a',
        });
        pass();
        expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
        expect(sendsTo(t.calls, LEAD)).toEqual([]);
        writeWait('collector:dependency-notices', {
          waiting_on: null,
          waiting_role: null,
        });
      }
      pass();
      if (
        scenario !== 'quiet again' &&
        scenario !== 'explicit dependency wait'
      ) {
        const progressed = scenario === 'handover progress';
        expect(runs(t.calls)).toHaveLength(progressed ? 2 : 1);
        expect(archives(t.calls)).toHaveLength(progressed ? 2 : 1);
        const issue = current(t.deps.paths).subjects['issue:4099'];
        expect(issue?.fields.claimed_by).toBe(
          progressed ? 'backend-a:bbbbbbbb' : 'backend-a:aaaaaaaa',
        );
        expect(issue?.fields.blocked_label).toBeUndefined();
        expect(sendsTo(t.calls, LEAD)).toEqual([]);
        expect(
          t.calls.filter((call) => call.includes('labels[]=blocked')),
        ).toEqual([]);
        return;
      }
      pass();
      expect(runs(t.calls)).toHaveLength(1);
      expect(archives(t.calls)).toEqual([
        ['paseo', 'archive', OLD],
        ['paseo', 'archive', NEW],
      ]);
      expect(sendsTo(t.calls, LEAD)).toHaveLength(1);
      expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain(
        'BLOCKED: backend-a issue #4099',
      );
      expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain(handover);
      expect(sendsTo(t.calls, LEAD)[0]?.[3]).not.toContain('Old work.');
      const issue = current(t.deps.paths).subjects['issue:4099'];
      expect(issue?.fields.claimed_by).toBeUndefined();
      expect(issue?.fields.blocked_label).toBe(true);
      expect(
        t.calls.filter((call) => call.includes('labels[]=blocked')),
      ).toHaveLength(1);
    },
  );

  test.each(['review', 'checks'])(
    'wakes on factory %s activity before the quiet timeout',
    (kind) => {
      const t = setupClosedClaim();
      openPulls(t, FACTORY.repo, [
        {
          ...pull,
          draft: true,
          head: { ...pull.head, ref: 'previous-branch' },
          body: `Fixes: ${PRODUCT_REPO}#4099`,
          updated_at: kind === 'checks' ? pull.updated_at : activityAt,
        },
      ]);
      factoryActivity(
        t,
        kind === 'checks'
          ? { checks: [factoryCheck] }
          : { comments: [factoryVerdict] },
      );
      t.deps.now = () => new Date('2026-12-10T09:42:00Z');
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]?.at(-2)).toContain(
        `https://github.com/${FACTORY.repo}/pull/94 has new activity (${kind})`,
      );
    },
  );

  test.each([
    [
      'wrong check head',
      { checks: [{ ...factoryCheck, head_sha: 'b'.repeat(40) }] },
    ],
    [
      'wrong check app ID',
      { checks: [{ ...factoryCheck, app: { ...factoryCheck.app, id: 1 } }] },
    ],
    [
      'wrong check app slug',
      {
        checks: [
          { ...factoryCheck, app: { ...factoryCheck.app, slug: 'other-app' } },
        ],
      },
    ],
    [
      'wrong check name',
      { checks: [{ ...factoryCheck, name: 'Unrelated check' }] },
    ],
    [
      'non-reviewer comment',
      { comments: [{ ...factoryVerdict, user: { login: 'another-login' } }] },
    ],
    [
      'old-head verdict',
      {
        comments: [
          { ...factoryVerdict, body: `g6-approved ${'b'.repeat(40)}` },
        ],
      },
    ],
    [
      'unrelated edit',
      { comments: [{ ...factoryVerdict, body: 'Updated title' }] },
    ],
  ] as const)('does not wake for factory %s', (_name, data) => {
    const t = setupClosedClaim();
    openPulls(t, FACTORY.repo, [
      { ...pull, draft: true, updated_at: activityAt },
    ]);
    factoryActivity(t, data);
    t.deps.now = () => new Date('2026-12-10T09:42:00Z');
    recycle(t.deps, current(t.deps.paths));
    expect(runs(t.calls)).toEqual([]);
  });

  test.each([
    { name: 'missing head', sha: undefined, draft: true },
    { name: 'malformed head', sha: 'invalid', draft: true },
    { name: 'failed check read', sha, draft: true, checks: null },
    {
      name: 'truncated checks',
      sha,
      draft: true,
      checks: Array.from({ length: 100 }, () => ({})),
    },
    { name: 'failed comment read', sha, draft: true, comments: null },
    {
      name: 'truncated comments',
      sha,
      draft: true,
      comments: Array.from({ length: 100 }, () => ({})),
    },
    { name: 'ready PR', sha, draft: false },
  ])(
    'leaves the closed claim alone past the timeout with $name',
    ({ sha: head, draft, checks, comments }) => {
      const t = setupClosedClaim();
      openPulls(t, FACTORY.repo, [
        {
          ...pull,
          head: { ...pull.head, sha: head },
          draft,
          updated_at: activityAt,
        },
      ]);
      factoryActivity(t, { checks, comments });
      t.deps.now = () => new Date('2026-12-10T10:15:00Z');
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(archives(t.calls)).toEqual([]);
      expect(sendsTo(t.calls, LEAD)).toEqual([]);
      expect(t.calls.filter((call) => call.includes('POST'))).toEqual([]);
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
      ).toBe(OLD_WRITER);
    },
  );

  test('does not overwrite a claim changed before the quiet-retry transfer', () => {
    const t = setupClosedClaim();
    openPulls(t, FACTORY.repo, [{ ...pull, draft: true }]);
    factoryActivity(t);
    const run = t.deps.run;
    const movedAt = '2026-12-10T09:59:59Z';
    t.deps.run = (command, args) => {
      if (command === 'paseo' && args[0] === 'archive' && args[1] === OLD)
        moveClaim(t, movedAt);
      return run(command, args);
    };
    recycle(t.deps, current(t.deps.paths));
    expect(runs(t.calls)).toHaveLength(1);
    const fields = current(t.deps.paths).subjects['issue:4099']?.fields;
    expect(fields?.claimed_by).toBe('backend-a:aaaaaaaa');
    expect(fields?.claimed_at).toBe(movedAt);
    expect(fields?.quiet_retry).toBeUndefined();
    expect(text(t.out)).toContain('the claim changed before the handover');
  });

  test('an explicit dependency wait suppresses the idle wake until delivery clears it', () => {
    const t = setup({
      events: [claim],
      sessions: [claimant()],
      rows: { 'backend-a': OLD },
    });
    appendLines(t.deps.paths, t.lines);
    const writeWait = (by: string, fields: Record<string, unknown>) =>
      appendLines(t.deps.paths, [
        JSON.stringify({
          v: 1,
          ts: NOW,
          op: 'set',
          by,
          subject: 'issue:4099',
          fields,
        }),
      ]);
    writeWait(OLD_WRITER, {
      waiting_on: 'issue:4072',
      waiting_role: 'backend-a',
    });
    const pass = () => recycle(t.deps, current(t.deps.paths));
    pass();
    expect(sendsTo(t.calls, OLD)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
    writeWait('collector:dependency-notices', {
      waiting_on: null,
      waiting_role: null,
    });
    pass();
    expect(sendsTo(t.calls, OLD)[0]?.[3]).toContain(
      'Your claim on issue #4099 is idle',
    );
  });

  test('wakes an idle claimant once and frees its slot after another 30 minutes', () => {
    const t = setup({
      events: [claim],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'idle',
          updated: '2026-12-10T09:30:00Z',
        },
      ],
      rows: { 'backend-a': OLD },
    });
    appendLines(t.deps.paths, t.lines);
    writeFileSync(
      join(t.program, 'handover', 'backend-a.md'),
      'Waiting for the reproduction.\n\n## History\nOld work.\n',
    );
    let now = '2026-12-10T09:59:59Z';
    t.deps.now = () => new Date(now);
    const pass = () => recycle(t.deps, current(t.deps.paths));
    pass();
    expect(sendsTo(t.calls, OLD)).toHaveLength(0);
    now = NOW;
    pass();
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    expect(sendsTo(t.calls, OLD)[0]?.[3]).toContain(
      'crewmill-task release 4099',
    );
    now = '2026-12-10T10:29:59Z';
    pass();
    expect(archives(t.calls)).toHaveLength(0);
    now = '2026-12-10T10:30:00Z';
    pass();
    pass();
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    expect(sendsTo(t.calls, LEAD)).toHaveLength(1);
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain(
      'BLOCKED: backend-a issue #4099',
    );
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain('idle for 60 minutes');
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain(
      'Waiting for the reproduction.',
    );
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).not.toContain('Old work.');
    const fields = current(t.deps.paths).subjects['issue:4099']?.fields;
    expect(fields?.claimed_by).toBeUndefined();
    expect(fields?.blocked_label).toBe(true);
    expect(
      candidates(current(t.deps.paths), 'backend-a', new Date(now)),
    ).toEqual([]);
    expect(
      t.calls.filter((call) => call.includes('labels[]=blocked')),
    ).toHaveLength(1);
  });

  describe.each([
    ['the desk holds its issue', true, 1],
    ['nobody holds its issue', false, 0],
  ])(
    'a non-draft product pull request of the slot when %s (issue 4131)',
    (_why, held, wakes) => {
      test(`the idle wake goes to the claimant ${wakes} time(s)`, () => {
        const old: Event = {
          ...ready(4098, held ? { desk_handoff: 'the desk owns it' } : {}),
          by: 'collector:desk-issues',
        };
        const t = setup({
          events: [claim, old],
          sessions: [
            {
              id: OLD,
              role: 'backend-a',
              task: '4099',
              status: 'idle',
              updated: '2026-12-10T09:30:00Z',
            },
          ],
          rows: { 'backend-a': OLD },
        });
        appendLines(t.deps.paths, t.lines);
        writeFileSync(
          join(t.program, 'handover', 'backend-a.md'),
          'Waiting for the reproduction.\n\n## History\nOld work.\n',
        );
        openPulls(t, PRODUCT_REPO, [
          {
            number: 3912,
            draft: false,
            body: `<!-- factory-owner: ${NEW} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4098\n`,
            head: {
              sha,
              ref: 'backend-a/issue-4098',
              repo: { full_name: PRODUCT_REPO },
            },
            updated_at: '2026-12-10T09:00:00Z',
          },
        ]);
        t.deps.now = () => new Date(NOW);
        recycle(t.deps, current(t.deps.paths));
        expect(sendsTo(t.calls, OLD)).toHaveLength(wakes);
      });
    },
  );

  test('escalates an unanswered idle wake that includes a current draft verdict', () => {
    const session = claimant();
    const t = setup({ events: [claim], sessions: [session] });
    appendLines(t.deps.paths, t.lines);
    const draft = { ...pull, state: 'open', draft: true };
    openPulls(t, FACTORY.repo, [draft]);
    const run = t.deps.run;
    t.deps.run = (command, args) => {
      if (
        command === 'gh' &&
        args[1] === `repos/${FACTORY.repo}/pulls/${draft.number}`
      )
        return { code: 0, stdout: JSON.stringify(draft), stderr: '' };
      if (
        command === 'gh' &&
        args[1] ===
          `repos/${FACTORY.repo}/issues/${draft.number}/comments?per_page=100&page=1`
      )
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              id: 7656453776,
              user: { login: FACTORY.reviewerLogin },
              created_at: draft.updated_at,
              body: `### G5 review of #${draft.number} at ${draft.head.sha}\n\n**CHANGES**`,
            },
          ]),
          stderr: '',
        };
      return run(command, args);
    };
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    const wake = sendsTo(t.calls, OLD)[0]![3]!;
    expect(wake).toContain('G5 CHANGES');
    session.updated = '2026-12-10T10:00:01Z';
    session.messages = [
      { type: 'user_message', messageId: 'factory-wake', text: wake },
    ];

    t.deps.now = () => new Date('2026-12-10T10:30:00Z');
    recycle(t.deps, current(t.deps.paths));
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, LEAD)).toHaveLength(1);
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain(
      'no progress after a wake',
    );
    expect(archives(t.calls)).toEqual([]);
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBe(OLD_WRITER);
  });

  test.each(['review', 'queued', 'draft'])(
    'treats an idle PR in %s according to its state',
    (state) => {
      const t = setup({
        events: [
          claim,
          {
            subject: 'pr:3681',
            state,
            by: 'collector:slots',
            fields: { refs: ['issue:4099'], owner_role: 'backend-a' },
          },
        ],
        sessions: [claimant()],
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      t.deps.now = () => new Date('2026-12-10T10:30:00Z');
      recycle(t.deps, current(t.deps.paths));
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(state === 'draft' ? 1 : 0);
      expect(sendsTo(t.calls, LEAD)).toHaveLength(state === 'draft' ? 1 : 0);
      expect(archives(t.calls)).toEqual([]);
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
      ).toBe(OLD_WRITER);
      expect(t.calls.filter((call) => call.includes('POST'))).toEqual([]);
    },
  );

  test('frees a slot that voluntarily blocked and released its issue with a draft', () => {
    const t = setup({
      events: [
        ready(4099, { blocked_label: true }),
        {
          subject: 'pr:3681',
          state: 'draft',
          fields: { refs: ['issue:4099'] },
        },
      ],
      sessions: [claimant()],
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    expect(t.calls.filter((call) => call.includes('POST'))).toEqual([]);
  });

  test('an elapsed-time check-in leaves an idle wake reply window open', () => {
    const t = setup({
      events: [claim],
      sessions: [claimant({ created: '2026-12-10T07:20:00Z' })],
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    expect(sendsTo(t.calls, OLD)[0]?.[3]).toContain(
      'crewmill-task release 4099',
    );
    t.deps.now = () => new Date('2026-12-10T10:20:00Z');
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    expect(archives(t.calls)).toEqual([]);
    t.deps.now = () => new Date('2026-12-10T10:30:00Z');
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
  });

  test('a factory PR in review protects its sleeping claimant before the fold knows of it', () => {
    const t = setup({ events: [claim], sessions: [claimant()] });
    appendLines(t.deps.paths, t.lines);
    openPulls(t, FACTORY.repo, [pull]);
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
  });

  test.each([{ full_name: 'fork/Shop' }, null, {}])(
    'a PR without product repository provenance cannot suppress the wake (%j)',
    (repo) => {
      const t = setup({ events: [claim], sessions: [claimant()] });
      appendLines(t.deps.paths, t.lines);
      openPulls(t, PRODUCT_REPO, [
        {
          ...pull,
          head: { ...pull.head, repo },
          body: '<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4099',
        },
      ]);
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(1);
    },
  );

  test('a full PR page is insufficient to decide that an idle claim can be woken', () => {
    const t = setup({ events: [claim], sessions: [claimant()] });
    appendLines(t.deps.paths, t.lines);
    openPulls(
      t,
      FACTORY.repo,
      Array.from({ length: 100 }, (_, i) => ({
        ...pull,
        number: i + 1,
        head: { ...pull.head, ref: `unrelated/work-${i}` },
      })),
    );
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
  });

  test('a collected fork PR with ownership markers cannot suppress the wake', () => {
    const t = setup({
      events: [
        claim,
        {
          subject: 'pr:4100',
          state: 'review',
          fields: {
            foreign_head: true,
            owner_role: 'backend-a',
            refs: ['issue:4099'],
          },
        },
      ],
      sessions: [claimant()],
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toHaveLength(1);
  });

  test('a dependency list over the limit triggers no GitHub reads', () => {
    const t = setup({
      events: [claim],
      sessions: [claimant({ updated: '2026-12-10T09:55:00Z' })],
    });
    appendLines(t.deps.paths, t.lines);
    const refs = Array.from({ length: 9 }, (_, i) => `PR #${100 + i}`).join(
      ', ',
    );
    writeFileSync(handoverPath(t.program), `Depends on: ${refs}\n`);
    recycle(t.deps, current(t.deps.paths));
    expect(t.calls.filter(([command]) => command === 'gh')).toEqual([]);
    expect(sendsTo(t.calls, OLD)).toEqual([]);
  });

  test.each(['symlink', 'oversized file'])(
    'rejects a handover that is a %s',
    (kind) => {
      const t = setup();
      const path = handoverPath(t.program);
      if (kind === 'symlink') {
        const target = join(t.program, 'other.md');
        writeFileSync(target, 'Unrelated handover text.');
        symlinkSync(target, path);
      } else {
        writeFileSync(path, 'é'.repeat(32 * 1024 + 1));
      }
      expect(currentHandover(t.program, 'backend-a', 0)).toBe('');
    },
  );

  test('new activity after the initial read prevents the idle wake', () => {
    const session = claimant();
    const t = setup({ events: [claim], sessions: [session] });
    appendLines(t.deps.paths, t.lines);
    const run = t.deps.run;
    t.deps.run = (command, args) => {
      if (
        command === 'gh' &&
        args[1]?.startsWith(`repos/${FACTORY.repo}/pulls?`)
      )
        session.updated = NOW;
      return run(command, args);
    };
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, OLD)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'the session changed before the idle action',
    );
  });

  test('a reassigned claim with an open draft prevents the old builder from being woken', () => {
    const t = setup({
      events: [
        claim,
        {
          subject: 'pr:3681',
          state: 'draft',
          fields: { refs: ['issue:4099'] },
        },
      ],
      sessions: [claimant()],
    });
    appendLines(t.deps.paths, t.lines);
    const snapshot = current(t.deps.paths);
    const claimedAt = snapshot.subjects['issue:4099']?.fields.claimed_at;
    const run = t.deps.run;
    t.deps.run = (command, args) => {
      if (
        command === 'gh' &&
        args[1]?.startsWith(`repos/${FACTORY.repo}/pulls?`)
      )
        moveClaim(t, claimedAt);
      return run(command, args);
    };
    recycle(t.deps, snapshot);
    expect(sendsTo(t.calls, OLD)).toEqual([]);
    expect(t.out.join('\n')).toContain(
      'the claim changed before the idle action',
    );
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBe('backend-a:aaaaaaaa');
  });

  test('a late claim release skips a successor who holds the same issue', () => {
    const t = setup({ events: [claim] });
    appendLines(t.deps.paths, t.lines);
    const claimedAt = String(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_at,
    );
    moveClaim(t, claimedAt);
    expect(
      releaseTaskClaim(t.deps, 'backend-a', {
        issue: '4099',
        session: OLD,
        claimedAt,
      }),
    ).toEqual({
      written: false,
      refused: false,
      reason: 'the session no longer holds this claim',
    });
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBe('backend-a:aaaaaaaa');
  });

  test.each(['activity during handoff', 'unreadable issue'])(
    'keeps the slot and claim after %s',
    (change) => {
      const session = claimant();
      const t = setup({
        events: [claim],
        sessions: [session],
        issueReadFails: change === 'unreadable issue',
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(1);
      const run = t.deps.run;
      t.deps.run = (command, args) => {
        const result = run(command, args);
        if (command === 'gh' && args.includes('labels[]=blocked'))
          session.updated = '2026-12-10T10:30:00Z';
        return result;
      };
      t.deps.now = () => new Date('2026-12-10T10:30:00Z');
      recycle(t.deps, current(t.deps.paths));
      expect(archives(t.calls)).toEqual([]);
      expect(sendsTo(t.calls, LEAD)).toEqual([]);
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
      ).toBe(OLD_WRITER);
      if (change === 'activity during handoff') {
        expect(t.calls.some((call) => call.includes('labels[]=blocked'))).toBe(
          true,
        );
        expect(t.out.join('\n')).toContain(
          'the session changed before archiving',
        );
      } else {
        expect(t.calls.filter((call) => call.includes('POST'))).toEqual([]);
        expect(
          current(t.deps.paths).subjects['issue:4099']?.fields.blocked_label,
        ).toBeUndefined();
      }
    },
  );

  test('a desk outage leaves the slot free and retries the notice once the desk is back', () => {
    const t = setup({ events: [claim], sessions: [claimant()] });
    appendLines(t.deps.paths, t.lines);
    writeFileSync(handoverPath(t.program), 'The original task handover.');
    recycle(t.deps, current(t.deps.paths));
    const run = t.deps.run;
    let deskAvailable = false;
    t.deps.run = (command, args) =>
      command === 'paseo' &&
      args[0] === 'send' &&
      args[1] === LEAD &&
      !deskAvailable
        ? { code: 1, stderr: 'unavailable', stdout: '' }
        : run(command, args);
    t.deps.now = () => new Date('2026-12-10T10:30:00Z');
    recycle(t.deps, current(t.deps.paths));
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    expect(sendsTo(t.calls, LEAD)).toEqual([]);
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBeUndefined();
    writeFileSync(handoverPath(t.program), 'A successor has a different task.');
    deskAvailable = true;
    recycle(t.deps, current(t.deps.paths));
    recycle(t.deps, current(t.deps.paths));
    expect(sendsTo(t.calls, LEAD)).toHaveLength(1);
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).toContain(
      '(handover has since changed)',
    );
    expect(sendsTo(t.calls, LEAD)[0]?.[3]).not.toContain(
      'A successor has a different task.',
    );
  });

  test.each(['reply', 'release', 'heartbeat', 'handover', 'activity'])(
    'honors %s after a wake',
    (change) => {
      const session = claimant({ messages: [] });
      const t = setup({ events: [claim], sessions: [session] });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      const wake = sendsTo(t.calls, OLD)[0]?.[3] ?? '';
      expect(wake).toContain('crewmill-task release 4099');
      session.messages = [
        { type: 'user_message', messageId: 'wake', text: wake },
      ];
      session.updated = '2026-12-10T10:00:01Z';
      if (change === 'reply')
        session.messages.push({
          type: 'assistant_message',
          messageId: 'answer',
          text: 'I will finish this.',
        });
      if (change === 'activity') {
        session.messages = [
          {
            type: 'user_message',
            messageId: 'new',
            text: 'A new review is available.',
          },
        ];
        session.updated = '2026-12-10T10:28:00Z';
      }
      if (change === 'handover')
        writeFileSync(
          join(t.program, 'handover', 'backend-a.md'),
          'Updated handover.',
        );
      const line =
        change === 'release'
          ? {
              by: OLD_WRITER,
              subject: 'issue:4099',
              fields: { claimed_by: null, claimed_at: null, claim_until: null },
            }
          : change === 'heartbeat'
            ? {
                by: 'collector:paseo',
                subject: 'agent:backend-a',
                fields: { agent: OLD, heartbeats: 1 },
              }
            : null;
      if (line)
        appendLines(t.deps.paths, [
          JSON.stringify({
            v: 1,
            op: 'set',
            ts: '2026-12-10T10:10:00Z',
            ...line,
          }),
        ]);
      t.deps.now = () => new Date('2026-12-10T10:30:05Z');
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(1);
      expect(sendsTo(t.calls, LEAD)).toHaveLength(0);
      expect(t.calls.filter((call) => call.includes('POST'))).toEqual([]);
      // A voluntary release uses the ordinary finished-session cleanup.
      expect(archives(t.calls)).toHaveLength(change === 'release' ? 1 : 0);
    },
  );

  test.each(['handover', 'reply'])(
    'wakes once when the dependencies from the %s all close',
    (source) => {
      const declaration = 'Depends on: #3677, PR #3682';
      const t = setup({
        sessions: [
          claimant({
            updated: '2026-12-10T09:55:00Z',
            messages:
              source === 'reply'
                ? [
                    {
                      type: 'assistant_message',
                      messageId: 'answer',
                      text: declaration,
                    },
                  ]
                : [],
          }),
        ],
        events: [
          claim,
          {
            subject: 'pr:3681',
            state: 'draft',
            fields: { refs: ['issue:4099'] },
          },
          { subject: 'issue:3677', state: 'closed' },
          { subject: 'pr:3682', state: 'review' },
        ],
      });
      if (source === 'handover')
        writeFileSync(join(t.program, 'handover', 'backend-a.md'), declaration);
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(0);
      appendLines(t.deps.paths, [
        JSON.stringify({
          v: 1,
          op: 'set',
          subject: 'pr:3682',
          state: 'landed',
          by: 'collector:history',
          ts: NOW,
        }),
      ]);
      recycle(t.deps, current(t.deps.paths));
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(1);
      expect(sendsTo(t.calls, OLD)[0]?.[3]).toContain('issue #3677, pr #3682');
    },
  );

  test.each([{ handoff_refs: ['4099'] }, { fixedIssues: [4099] }])(
    'posts and blocks an open handoff after 15 minutes idle (%j)',
    (refs) => {
      const updated = '2026-12-10T09:45:01Z';
      const t = setup({
        sessions: [claimant({ updated })],
        events: [
          claim,
          {
            subject: 'pr:3684',
            state: 'landed',
            fields: {
              owner: OLD,
              refs: ['issue:4099'],
              ...refs,
              landed_at: '2026-12-10T09:40:00Z',
            },
          },
        ],
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(archives(t.calls)).toHaveLength(0);
      t.deps.now = () => new Date('2026-12-10T10:00:01Z');
      recycle(t.deps, current(t.deps.paths));
      const comment = t.calls.findIndex((call) =>
        call.some(
          (arg) =>
            arg.startsWith('body=The builder') && arg.includes('/pull/3684'),
        ),
      );
      const blocked = t.calls.findIndex((call) =>
        call.includes('labels[]=blocked'),
      );
      const archive = t.calls.findIndex((call) => call[1] === 'archive');
      expect(comment).toBeGreaterThanOrEqual(0);
      expect(blocked).toBeGreaterThan(comment);
      expect(archive).toBeGreaterThan(blocked);
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields,
      ).toMatchObject({ blocked_label: true });
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
      ).toBeUndefined();
    },
  );
});

describe('the start prompt', () => {
  test('links only regular notebooks beside the area notes on the reviewed branch', () => {
    const checkout = exampleProjectCheckout(testTempDir('role-notebooks-'));
    const config = join(checkout, '.factory/project.yml');
    const notebooks = join(checkout, 'docs/agents/notebooks');
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(/^ {2}notebookDir: .*\n/m, ''),
    );
    mkdirSync(notebooks);
    writeFileSync(join(notebooks, 'backend.md'), '# Backend notebook\n');
    symlinkSync('backend.md', join(notebooks, 'frontend.md'));
    checkoutGit(
      checkout,
      'add',
      '.factory/project.yml',
      'docs/agents/notebooks',
    );
    fixtureGit(checkout, 'commit', '-qm', 'Configure default notebook paths');
    checkoutGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(notebooks, 'realtime.md'), '# Branch-only notebook\n');
    checkoutGit(checkout, 'add', 'docs/agents/notebooks/realtime.md');
    fixtureGit(
      checkout,
      'commit',
      '-qm',
      'Add a notebook outside the reviewed branch',
    );
    writeFileSync(join(notebooks, 'platform.md'), '# Uncommitted notebook\n');

    const prompts = (env: NodeJS.ProcessEnv = {}) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            '--experimental-strip-types',
            '--input-type=module',
            '--eval',
            `import { slotPrompt } from ${JSON.stringify(new URL('../task-runner.ts', import.meta.url).href)};
const prompts = ['backend-a', 'frontend-a', 'platform', 'realtime'].map((slot) =>
  slotPrompt({ slot, program: '/p', issue: '4100' })
);
console.log(JSON.stringify(prompts));`,
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, FACTORY_PRODUCT_DIR: checkout, ...env },
          },
        ),
      ) as string[];
    const clean = prompts();
    const [backend, frontend, platform, realtime] = clean;
    expect(backend).toContain(
      'Read your role notebook at docs/agents/notebooks/backend.md.',
    );
    expect(frontend).not.toContain('Read your role notebook');
    expect(platform).not.toContain('Read your role notebook');
    expect(realtime).not.toContain('Read your role notebook');
    expect(prompts({ GIT_DIR: '/wrong-repository' })).toEqual(clean);
    expect(prompts({ GIT_OBJECT_DIRECTORY: '/wrong-objects' })).toEqual(clean);
  });

  test('slots with the same role label share a notebook on a resumed task', () => {
    const prompt = slotPrompt({
      slot: 'backend-b',
      program: '/p',
      issue: '4100',
      predecessor: 'limited',
    });
    expect(prompt).toContain(
      'Read your role notebook at docs/roles/backend.md.',
    );
  });

  test('names the issue, the checkout rules and area notes, and when the session ends', () => {
    expect(
      slotPrompt({
        slot: 'platform',
        program: '/p',
        issue: '4100',
        verificationIssue: null,
      }),
    ).toBe(
      [
        `You are a ${PRODUCT.name} builder in the platform slot: a fresh session the task runner started for one task.`,
        'Run `crewmill-task` and `paseo` commands outside the sandbox (use escalated execution when available).',
        'Your task is issue #4100. Claim it first with `crewmill-task claim 4100`. If it says another session has already claimed the issue, end your session. For any other refusal, report the reason to the lead and wait. Do not claim another issue.',
        `Read AGENTS.md at the root of your checkout, then docs/agents/README.md. Read the issue next. For factory operations, see ${new URL('../../../docs/notes/README.md', import.meta.url).pathname}.`,
        'Keep /p/handover/platform.md current for this task at each milestone (push, review verdict, queue change): if you stop at a usage limit, a fresh session continues your task from it.',
        "Work to the issue's completion criteria and take the time to finish properly. There is no token limit to plan around. The factory checks in after three hours with your elapsed time. At eight hours it asks for a final handover and stops the session after a short grace period.",
        'Build it, open its pull request, and answer the review verdicts, queue failures and landing notice that come to you as messages. ' +
          'Open builder drafts with `crewmill-task pr-open <branch> --title <title> --body-file <file>` (add `--repo factory` for a factory PR). ' +
          'Edit descriptions with `crewmill-task pr-edit <pr:N|factory-pr:N> --body-file <file>`. Both commands stamp the owner markers from your Paseo session.',
        "Before you ask for a final review, run `crewmill review '<owner/repo>#<pr>' --checklist`, check your diff against every item and record the result in the pull request body. Then ask once with `crewmill review '<owner/repo>#<pr>' --head <sha>`, which asks every gate the change needs, and wait for each of them to answer before you push a fix.",
        'After pushing, wait for the factory notice with the check result for your current head, including while the PR is a draft. Do not poll GitHub or ask the lead for the result. Once your pull request is approved and green, take your own landing step as the rules say (mark a draft ready; queue it where its repository has a merge queue), then end your turn and wait for the message that comes to you (the landing, a queue failure, or why GitHub refused the merge): do not watch logs, poll GitHub or check the merge yourself.',
        'If the task ends waiting for an owner decision, post the question and options on issue #4100 and ask the desk to record the decision with `--link issue:4100` so the factory holds it. If your pull request lands and the remaining work belongs to the lead, post a `### Handoff to the lead` comment with a `Blocked reason:` line and ask the desk to accept it. For other handoffs, post the reason and add the blocked label. After the hold is recorded, run `crewmill-task release 4100`, and end. For one dependency, use `crewmill-task wait issue:123`, `pr:456`, or `factory-pr:456`. For multiple dependencies, put a line like "Depends on: #123, PR #456" in the current section of your handover or your last reply.',
        'Your session ends when the pull request for issue 4100 has landed, when the issue is closed, or when you hand it back with `crewmill-task release 4100`: then stop, and take no other task (never a second `crewmill-task next`). The task runner archives this session once it sees the landing (15 minutes after a factory landing, its revert window) and starts a fresh one for the next issue.',
      ].join('\n'),
    );
  });

  test('a project with a verification tracker sends a measurement to the lead without a desk hold', () => {
    const prompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      verificationIssue: 3878,
    });
    expect(prompt).toContain(
      'If your pull request lands and the only work left is a measurement after landing (a number to read once a window has passed), do not ask the desk for a hold: post a `### Measurement for the lead` comment on issue #4100 that says what to measure, the window, the target and when to reopen the issue, close the issue if the landing did not, and end your session. The factory tells the lead, who copies it into the verification tracker #3878.',
    );
    expect(prompt).toContain(
      'If the remaining work is not a measurement (a deploy, a live check, an owner step) and belongs to the lead, post a `### Handoff to the lead` comment with a `Blocked reason:` line and ask the desk to accept it.',
    );
    const replacement = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      predecessor: 'closed',
      verificationIssue: 3878,
    });
    expect(replacement).toContain('verification tracker #3878');
  });

  test('a project with no tracker keeps the handoff path and never names a measurement', () => {
    const prompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      verificationIssue: null,
    });
    expect(prompt).toContain('post a `### Handoff to the lead` comment');
    expect(prompt).not.toContain('Measurement for the lead');
  });

  test('a fresh session on an issue whose pull request no session owns adopts it before it works', () => {
    const prompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      unownedPull: '4334',
      verificationIssue: null,
    });
    expect(prompt).toContain('Claim it first with `crewmill-task claim 4100`.');
    expect(prompt).toContain(
      'Issue #4100 already has an open pull request, #4334, that no session owns. After you claim the issue, run `crewmill-task adopt pr:4334`',
    );
    expect(prompt).toContain('instead of opening another');
    // Only digits are ever put in the prompt.
    expect(
      slotPrompt({
        slot: 'platform',
        program: '/p',
        issue: '4100',
        unownedPull: '4334; rm -rf /',
        verificationIssue: null,
      }),
    ).not.toContain('no session owns');
  });

  test('a replacement continues the same task and never takes another', () => {
    const prompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      predecessor: 'limited',
    });
    expect(prompt).toContain('stopped at its usage limit');
    expect(prompt).toContain(
      'Your task is issue #4100, and its claim is yours now: continue it. Do not run `crewmill-task next`.',
    );
    expect(prompt).toContain('/p/handover/platform.md');
  });
});

describe('the soft cost limit', () => {
  /** Finished tasks, including legacy records and sessions with no measured cost. */
  const book = (
    costs: (number | null)[],
    told: Record<string, string> = {},
  ): CostBook => ({
    finished: Object.fromEntries(
      costs.map((cost, i) => [
        `s${i}`,
        {
          slot: 'platform',
          issue: String(4000 + i),
          ...(cost === null
            ? { provider: i % 2 ? 'codex' : 'antigravity', model: 'm' }
            : { provider: 'claude', model: 'claude-sonnet-5-5' }),
          cost,
          at: NOW,
        },
      ]),
    ),
    told,
  });
  const only = BUILDERS.filter((slot) => slot !== 'backend-a');
  const claimed = ready(4099, {
    claimed_by: OLD_WRITER,
    claimed_at: '2026-12-10T09:00:00Z',
  });
  const closed: Event = {
    subject: 'issue:4099',
    state: 'closed',
    fields: { task_role: 'backend', claimed_by: OLD_WRITER },
  };
  const kept = (home: string) =>
    JSON.parse(readFileSync(join(home, 'task-costs.json'), 'utf8')) as CostBook;
  const sends = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'send');

  function codexRollout(
    home: string,
    model = 'gpt-6.2-sol',
    approvalReview = false,
  ) {
    const dirs = defaultContextDirs(home);
    // defaultContextDirs honours CODEX_HOME. Test rollouts belong only in the fixture.
    const sessions = join(home, 'codex-sessions');
    const thread = '11111111-2222-4333-8444-555555555555';
    const agents = join(dirs.agentsDir, 'workspace');
    const day = join(sessions, '2026', '12', '10');
    mkdirSync(day, { recursive: true });
    mkdirSync(agents, { recursive: true });
    writeFileSync(
      join(agents, `${OLD}.json`),
      JSON.stringify({
        id: OLD,
        provider: 'codex',
        labels: { team: TASK_PROJECT.team },
        persistence: {
          metadata: {
            pluginProviderPersistence: { data: { sessionId: thread } },
          },
        },
      }),
    );
    const usage = {
      input_tokens: 2000,
      cached_input_tokens: 1000,
      cache_write_input_tokens: 0,
      output_tokens: 1000,
    };
    const response = {
      timestamp: '2026-12-10T09:00:00Z',
      type: 'token_usage_record',
      payload: { response_id: 'response-1', usage },
    };
    writeFileSync(
      join(day, `rollout-2026-12-10T08-00-00-${thread}.jsonl`),
      [
        { type: 'session_meta', payload: { session_id: thread } },
        { type: 'turn_context', payload: { model } },
        response,
        response,
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
    );
    if (approvalReview) {
      writeFileSync(
        join(day, `rollout-2026-12-10T08-00-00-${NEW}.jsonl`),
        [
          { type: 'session_meta', payload: { session_id: thread } },
          { type: 'turn_context', payload: { model: 'codex-auto-review' } },
          { ...response, payload: { response_id: 'review-1', usage } },
        ]
          .map((line) => JSON.stringify(line))
          .join('\n'),
      );
    }
    return {
      ...dirs,
      codexSessionsDir: sessions,
      codexArchivedDir: join(home, 'codex-archived'),
    };
  }

  test('a running task gets one check-in at three hours and the desk gets its current handover status once', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'running',
          created: '2026-12-10T07:00:00Z',
        },
      ],
      cooldowns: only,
    });
    const at = (iso: string) => {
      t.deps.now = () => new Date(iso);
      recycle(t.deps, t.state);
    };
    at('2026-12-10T09:59:59.999Z');
    expect(sends(t.calls)).toEqual([]);
    at(NOW);
    expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
    expect(sends(t.calls)[0]![3]).toContain(
      'you have spent 3h 0m on issue 4099',
    );
    writeFileSync(
      join(t.program, 'handover', 'backend-a.md'),
      [
        '# Current',
        `TASK BACKSTOP ${NEW} done soon`,
        `TASK BACKSTOP ${OLD} blocked: reason stays in the handover`,
        '## History',
      ].join('\n'),
    );
    at('2026-12-10T10:05:00Z');
    expect(sends(t.calls).map((call) => call[2])).toEqual([OLD, LEAD]);
    expect(sends(t.calls)[1]![3]).toBe(
      'BLOCKED: backend-a on issue 4099 has run for 3h 5m. Status: blocked (details in the handover). See handover/backend-a.md.',
    );
    at('2026-12-10T10:20:00Z');
    expect(sends(t.calls)).toHaveLength(2);
    expect(archives(t.calls)).toEqual([]);
  });

  test.each([false, true])(
    'the three-hour check-in uses current review comments after a push: %s',
    (pushed) => {
      const t = setup({
        events: [claimed],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            status: 'running',
            created: '2026-12-10T07:00:00Z',
          },
        ],
        cooldowns: only,
      });
      const number = 4007;
      const head = 'd69d13370db6134f90d32844ce2931370580c715';
      const newer = 'a9818cd41fd3f09d2a3629c189c282c2a028504b';
      const pull = {
        number,
        state: 'open',
        draft: true,
        head: {
          sha: pushed ? newer : head,
          ref: 'backend-a/issue-4099',
          repo: { full_name: PRODUCT_REPO },
        },
        updated_at: NOW,
      };
      const run = t.deps.run;
      t.deps.run = (command, args) => {
        let response: unknown;
        if (
          command === 'gh' &&
          args[1] === `repos/${PRODUCT_REPO}/pulls?state=open&per_page=100`
        )
          response = [pull];
        if (
          command === 'gh' &&
          args[1] === `repos/${FACTORY.repo}/pulls?state=open&per_page=100`
        )
          response = [];
        if (
          command === 'gh' &&
          args[1] === `repos/${PRODUCT_REPO}/pulls/${number}`
        )
          response = pull;
        if (
          command === 'gh' &&
          args[1] ===
            `repos/${PRODUCT_REPO}/issues/${number}/comments?per_page=100&page=1`
        ) {
          const user = { login: PRODUCT.owner };
          response = [
            {
              body: `### G5 review of #${number} at ${head}\n\n**APPROVE**`,
              user,
              id: 7650630292,
              created_at: '2026-12-10T08:00:00Z',
            },
            {
              body: `### G5 review of #${number} at ${head}\n\n**CHANGES**\n\nUntrusted findings stay in GitHub.`,
              user,
              id: 7650630293,
              created_at: '2026-12-10T09:19:48Z',
            },
            {
              body: `g6-approved ${head}`,
              user,
              id: 7650630294,
              created_at: '2026-12-10T09:21:00Z',
            },
            {
              body: `### G5 proof-plan review of #${number} at ${head}\n\n**PROOF PLAN APPROVED**`,
              user,
              id: 7650630295,
              created_at: '2026-12-10T09:22:00Z',
            },
            {
              body: `g6-changes ${head}`,
              user: { login: 'another-user' },
              id: 7650630296,
              created_at: '2026-12-10T09:23:00Z',
            },
          ];
        }
        return response === undefined
          ? run(command, args)
          : { code: 0, stderr: '', stdout: JSON.stringify(response) };
      };
      recycle(t.deps, t.state);
      const checkIn = sends(t.calls)[0]?.[3];
      expect(checkIn).toContain('TASK BACKSTOP');
      if (pushed) {
        expect(checkIn).not.toContain('Current review verdicts');
      } else {
        expect(checkIn).toContain(
          `G5 CHANGES 2026-12-10T09:19:48.000Z (https://github.com/${PRODUCT_REPO}/pull/4007#issuecomment-7650630293)`,
        );
        expect(checkIn).toContain(
          `G6 APPROVE 2026-12-10T09:21:00.000Z (https://github.com/${PRODUCT_REPO}/pull/4007#issuecomment-7650630294)`,
        );
        expect(checkIn).not.toMatch(/765063029[256]|Untrusted findings/);
      }
    },
  );

  test('the eight-hour stop asks for a handover once, then archives and releases once after grace', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'running',
          created: '2026-12-10T02:00:00Z',
        },
      ],
      cooldowns: only,
    });
    const at = (iso: string) => {
      t.deps.now = () => new Date(iso);
      recycle(t.deps, current(t.deps.paths));
    };
    appendLines(t.deps.paths, t.lines);
    const warnings = () =>
      sends(t.calls).filter((call) => call[3]?.startsWith('TASK HARD STOP:'));
    const notices = () =>
      sends(t.calls).filter(
        (call) => call[2] === LEAD && call[3]?.includes('hard stop'),
      );
    at('2026-12-10T09:59:00Z');
    expect(warnings()).toEqual([]);
    at(NOW);
    expect(warnings().map((call) => call[2])).toEqual([OLD]);
    expect(archives(t.calls)).toEqual([]);
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBe('backend-a:' + OLD.slice(0, 8));
    writeFileSync(
      join(t.program, 'handover', 'backend-a.md'),
      '# Current\nWaiting for the final check.\n## History\nStatus from an older task.\n',
    );
    at('2026-12-10T10:09:59.999Z');
    expect(archives(t.calls)).toEqual([]);
    at('2026-12-10T10:10:00Z');
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD, '--force']]);
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBeUndefined();
    expect(current(t.deps.paths).subjects['issue:4099']?.state).toBe('open');
    expect(notices()).toHaveLength(1);
    expect(notices()[0]![3]).toContain('8h 10m');
    expect(notices()[0]![3]).toContain('Waiting for the final check.');
    expect(notices()[0]![3]).not.toContain('Status from an older task.');
    const snapshot = join(t.home, 'task-handovers', `issue-4099-${OLD}.md`);
    expect(readFileSync(snapshot, 'utf8')).toBe(
      '# Current\nWaiting for the final check.\n',
    );
    expect(statSync(snapshot).mode & 0o777).toBe(0o600);
    expect(notices()[0]![3]).toContain(`task-handovers/issue-4099-${OLD}.md`);
    at('2026-12-10T10:20:00Z');
    expect(archives(t.calls)).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(warnings()).toHaveLength(1);
  });

  test('the hard-stop notice carries a handoff the builder posted, in one message', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'running',
          created: '2026-12-10T02:00:00Z',
        },
      ],
      cooldowns: only,
      ownerComments: [
        '### Handoff to the lead\n\nBlocked reason: G5 has not been asked for the head',
      ],
    });
    const at = (iso: string) => {
      t.deps.now = () => new Date(iso);
      recycle(t.deps, current(t.deps.paths));
    };
    appendLines(t.deps.paths, t.lines);
    at(NOW);
    at('2026-12-10T10:10:00Z');
    const toLead = sends(t.calls).filter((call) => call[2] === LEAD);
    expect(toLead).toHaveLength(1);
    expect(toLead[0]![3]).toContain('archived at its task hard stop');
    expect(toLead[0]![3]).toContain(
      'It had left a handoff to the lead: G5 has not been asked for the head.',
    );
    expect(toLead[0]![3]).toContain('issuecomment-900');
    at('2026-12-10T10:20:00Z');
    expect(sends(t.calls).filter((call) => call[2] === LEAD)).toHaveLength(1);
  });

  test('a hard stop whose comment read fails still tells the desk and retries the note next tick', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'running',
          created: '2026-12-10T02:00:00Z',
        },
      ],
      cooldowns: only,
      ownerComments: [
        '### Handoff to the lead\n\nBlocked reason: G5 has not been asked',
      ],
    });
    appendLines(t.deps.paths, t.lines);
    const original = t.deps.run;
    let down = true;
    t.deps.run = (command, args, options) =>
      down && command === 'gh' && args[1]?.includes('/comments?')
        ? { code: 1, stdout: '', stderr: 'rate limited' }
        : original(command, args, options);
    const at = (iso: string) => {
      t.deps.now = () => new Date(iso);
      recycle(t.deps, current(t.deps.paths));
    };
    at(NOW);
    at('2026-12-10T10:10:00Z');
    const toLead = () => sends(t.calls).filter((call) => call[2] === LEAD);
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]![3]).toContain('archived at its task hard stop');
    expect(toLead()[0]![3]).not.toContain('It had left');
    down = false;
    at('2026-12-10T10:20:00Z');
    expect(toLead()).toHaveLength(2);
    expect(toLead()[1]![3]).toContain('BLOCKED: backend-a handed issue #4099');
    at('2026-12-10T10:30:00Z');
    expect(toLead()).toHaveLength(2);
  });

  test.each(['idle', 'closed'] as const)(
    'hard-stops a %s task waiting on a queued PR and retries a failed desk delivery',
    (status) => {
      const t = setup({
        events: [
          claimed,
          {
            subject: 'pr:4010',
            state: 'queued',
            by: 'collector:slots',
            fields: { refs: ['issue:4099'] },
          },
        ],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            status,
            created: '2026-12-10T02:00:00Z',
          },
        ],
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      const run = t.deps.run;
      let deskAvailable = false;
      t.deps.run = (command, args) => {
        const result = run(command, args);
        if (
          command === 'paseo' &&
          args[0] === 'send' &&
          args[1] === LEAD &&
          !deskAvailable
        )
          return { code: 1, stdout: '', stderr: 'temporarily unavailable' };
        return result;
      };
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, current(t.deps.paths));
      };
      at(NOW);
      expect(sends(t.calls).map((call) => call[2])).toEqual(
        status === 'idle' ? [OLD] : [],
      );
      expect(archives(t.calls)).toEqual([]);
      at('2026-12-10T10:02:00Z');
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(
        current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
      ).toBeUndefined();
      expect(current(t.deps.paths).subjects['pr:4010']?.state).toBe('queued');
      expect(kept(t.home).hardStops?.[OLD]?.deskAt).toBeUndefined();
      expect(
        t.calls.filter((call) => call[0] === 'gh' && call.includes('POST')),
      ).toEqual([]);
      expect(
        t.calls.filter(
          (call) => call[1] === 'workspace' && call[2] === 'archive',
        ),
      ).toEqual([]);
      deskAvailable = true;
      at('2026-12-10T10:04:00Z');
      at('2026-12-10T10:06:00Z');
      expect(archives(t.calls)).toHaveLength(1);
      const desk = sends(t.calls).filter((call) => call[2] === LEAD);
      expect(desk).toHaveLength(2);
      expect(desk[1]).toEqual(desk[0]);
      expect(desk[1]![3]).toContain('8h 2m');
      expect(kept(t.home).hardStops?.[OLD]?.deskAt).toBe(
        '2026-12-10T10:04:00.000Z',
      );
    },
  );

  test('dry hard stops report both phases without sending, archiving or releasing', () => {
    const t = setup({
      mode: 'dry',
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'running',
          created: '2026-12-10T02:00:00Z',
        },
      ],
      cooldowns: only,
    });
    appendLines(t.deps.paths, t.lines);
    const state = current(t.deps.paths);
    recycle(t.deps, state);
    expect(text(t.out)).toContain(
      'DRY: would start the hard-stop grace period for backend-a on issue 4099 after 8h 0m',
    );
    const pending = {
      ...book([]),
      hardStops: {
        [OLD]: {
          slot: 'backend-a',
          issue: '4099',
          startedAt: '2026-12-10T02:00:00Z',
          checkedAt: NOW,
        },
      },
    };
    const path = join(t.home, 'task-costs.json');
    writeFileSync(path, JSON.stringify(pending));
    t.deps.now = () => new Date('2026-12-10T10:10:00Z');
    recycle(t.deps, state);
    expect(text(t.out)).toContain(
      'release its claim on issue 4099 and tell the desk about the hard stop',
    );
    expect(sends(t.calls)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
    expect(kept(t.home)).toEqual(pending);
    expect(
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
    ).toBe(OLD_WRITER);
  });

  describe('resumes a hard-stopped task with its pull request open (issue 4264)', () => {
    const NEW_WRITER = 'backend-a:aaaaaaaa';
    const openPull = (
      branch = 'backend-a/issue-4099-20261210-0200',
    ): Event => ({
      subject: 'pr:4010',
      state: 'draft',
      by: 'collector:slots',
      // As the collector writes it: the stopped session's marker is still on
      // the pull request (one with no marker is free to any seat, issue 4400).
      fields: { refs: ['issue:4099'], branch, owner: OLD },
    });
    const stopped = (extra: Record<string, unknown> = {}) => ({
      slot: 'backend-a',
      issue: '4099',
      startedAt: '2026-12-10T08:00:00Z',
      checkedAt: '2026-12-10T09:50:00Z',
      archivedAt: '2026-12-10T09:55:00Z',
      ...extra,
    });
    const saved = (home: string) =>
      join(home, 'task-handovers', `issue-4099-${OLD}.md`);
    const toLead = (calls: string[][]) =>
      sends(calls).filter((call) => call[2] === LEAD);
    const prompt = (calls: string[][]) => runs(calls)[0]!.at(-2)!;

    test('a replay of a stop the desk already heard of starts the slot on the next tick with the claim and the saved handover', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        costs: {
          ...book([]),
          hardStops: {
            [OLD]: stopped({ deskAt: '2026-12-10T09:56:00Z' }),
          },
        },
      });
      mkdirSync(join(t.home, 'task-handovers'));
      writeFileSync(saved(t.home), '# Current\nThree findings left.\n');
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toHaveLength(1);
      const args = runs(t.calls)[0]!;
      expect(args).toContain(`${PRODUCT.labels.taskSession}=4099`);
      expect(args).toContain('role=backend-a');
      expect(args).toContain(NEW_WORKSPACE);
      expect(prompt(t.calls)).toContain(
        'continuing a task whose previous session was stopped at its eight-hour limit',
      );
      expect(prompt(t.calls)).toContain(
        'Your task is issue #4099, and its open pull request is #4010: continue it. First run `crewmill-task adopt pr:4010`',
      );
      expect(prompt(t.calls)).toContain(saved(t.home));
      expect(prompt(t.calls)).toContain('second session');
      expect(prompt(t.calls)).not.toContain('crewmill-task claim 4099');
      // The new workspace is on the stopped session's own worktree.
      expect(
        t.calls.find((call) => call[1] === 'workspace' && call[2] === 'create'),
      ).toContain(join(t.program, 'wt-old'));
      expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
        resumedAt: NOW.replace('Z', '.000Z'),
        resumedBy: NEW,
      });
      expect(toLead(t.calls)).toEqual([]);
      // The slot has a session now: the next tick starts nothing more.
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toHaveLength(1);
    });

    test('a stop without a saved handover tells the session to trust the slot handover only for its own issue', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(prompt(t.calls)).toContain(
        "No copy of the stopped session's handover was saved",
      );
    });

    test('a hard-stopped task in a held wave continues with its open pull request without telling the desk', () => {
      vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue(['factory']);
      const t = setup({
        events: [
          { ...claimed, fields: { ...claimed.fields, wave: 'alpha' } },
          openPull(),
        ],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            status: 'running',
            created: '2026-12-10T02:00:00Z',
          },
        ],
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, current(t.deps.paths));
      };
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        '# Current\nWaiting for the final check.\n## History\n',
      );
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD, '--force']]);
      expect(runs(t.calls)).toEqual([]);
      expect(toLead(t.calls)).toEqual([]);
      at('2026-12-10T10:20:00Z');
      expect(runs(t.calls)).toHaveLength(1);
      expect(prompt(t.calls)).toContain(saved(t.home));
      expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4010');
      expect(toLead(t.calls)).toEqual([]);
      expect(kept(t.home).hardStops?.[OLD]?.resumedBy).toBe(NEW);
      at('2026-12-10T10:30:00Z');
      expect(runs(t.calls)).toHaveLength(1);
      expect(toLead(t.calls)).toEqual([]);
    });

    test('a second hard stop on the same issue goes to the desk and is not resumed again', () => {
      const t = setup({
        events: [ready(4099, { claimed_by: NEW_WRITER }), openPull()],
        sessions: [
          {
            id: NEW,
            role: 'backend-a',
            task: '4099',
            status: 'running',
            created: '2026-12-10T02:00:00Z',
          },
        ],
        cooldowns: only,
        costs: {
          ...book([]),
          hardStops: {
            [OLD]: stopped({
              resumedAt: '2026-12-10T01:59:00Z',
              resumedBy: NEW,
            }),
          },
        },
      });
      appendLines(t.deps.paths, t.lines);
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, current(t.deps.paths));
      };
      at(NOW);
      at('2026-12-10T10:10:00Z');
      at('2026-12-10T10:20:00Z');
      at('2026-12-10T10:30:00Z');
      expect(runs(t.calls)).toEqual([]);
      expect(toLead(t.calls)).toHaveLength(1);
      expect(toLead(t.calls)[0]![3]).toContain('second hard stop');
      expect(toLead(t.calls)[0]![3]).toContain('not resumed again');
      expect(kept(t.home).hardStops?.[NEW]?.resumedAt).toBeUndefined();
    });

    test.each([
      ["another slot's pull request", openPull('platform/issue-4099-x')],
      ['no pull request', ready(4098)],
    ])('%s: the desk is told as before and nothing is resumed', (_, pull) => {
      const t = setup({
        events: [claimed, pull],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            status: 'running',
            created: '2026-12-10T02:00:00Z',
          },
        ],
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, current(t.deps.paths));
      };
      at(NOW);
      at('2026-12-10T10:10:00Z');
      at('2026-12-10T10:20:00Z');
      expect(runs(t.calls)).toEqual([]);
      expect(toLead(t.calls)).toHaveLength(1);
      expect(toLead(t.calls)[0]![3]).toContain(
        'archived at its task hard stop',
      );
      expect(toLead(t.calls)[0]![3]).not.toContain('second hard stop');
    });

    test('a task whose fresh session does not start within two hours reaches the desk', () => {
      const t = setup({
        events: [claimed, openPull()],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            status: 'running',
            created: '2026-12-10T02:00:00Z',
          },
        ],
        cooldowns: only,
        maxBuilderSessions: 0,
      });
      appendLines(t.deps.paths, t.lines);
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, current(t.deps.paths));
      };
      at(NOW);
      at('2026-12-10T10:10:00Z');
      at('2026-12-10T11:30:00Z');
      expect(toLead(t.calls)).toEqual([]);
      at('2026-12-10T12:11:00Z');
      expect(runs(t.calls)).toEqual([]);
      expect(toLead(t.calls)).toHaveLength(1);
      expect(toLead(t.calls)[0]![3]).toContain(
        'archived at its task hard stop',
      );
    });

    test('a worktree outside the reviewed roots is not resumed and the task is refused for good', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        folder: 'outside',
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).toContain('is not resumed: its worktree is outside');
      expect(kept(t.home).hardStops?.[OLD]?.resumeSkipped).toContain(
        'outside the reviewed roots',
      );
      const before = t.calls.length;
      recycle(t.deps, current(t.deps.paths));
      expect(
        t.calls.slice(before).filter((call) => call[1] === 'workspace'),
      ).toEqual([]);
      // The desk hears of it once, with the reason.
      expect(toLead(t.calls)).toHaveLength(1);
      expect(toLead(t.calls)[0]![3]).toContain(
        'It was not resumed: its worktree is outside the reviewed roots',
      );
      expect(kept(t.home).hardStops?.[OLD]?.deskAt).toBeDefined();
      recycle(t.deps, current(t.deps.paths));
      expect(toLead(t.calls)).toHaveLength(1);
    });

    test.each([
      ['a pull request from a fork', { foreign_head: true }],
      [
        'a pull request adopted by another slot',
        {
          owner: '5d5d5d5d-9528-445d-b6e5-d61790acb7e6',
          owner_role: 'backend-b',
        },
      ],
    ])('%s is not resumed', (_, extra) => {
      const t = setup({
        events: [
          ready(4099),
          {
            subject: 'pr:4010',
            state: 'draft',
            by: 'collector:slots',
            fields: {
              refs: ['issue:4099'],
              branch: 'backend-a/issue-4099-x',
              ...extra,
            },
          },
        ],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
    });

    test('a worktree that is the main checkout is refused for good', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        folder: 'checkout',
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(kept(t.home).hardStops?.[OLD]?.resumeSkipped).toContain(
        'main checkout',
      );
    });

    test('a worktree that is gone is refused for good', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      rmSync(join(t.program, 'wt-old'), { recursive: true });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(kept(t.home).hardStops?.[OLD]?.resumeSkipped).toBe(
        'its worktree is gone',
      );
    });

    test('a worktree another live session works in is not taken over, and is tried again', () => {
      const OTHER = 'bbbbbbbb-1111-4222-8333-444444444444';
      const t = setup({
        events: [ready(4099), openPull()],
        sessions: [{ id: OTHER, role: 'platform', status: 'running' }],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).toContain('works in');
      expect(kept(t.home).hardStops?.[OLD]?.resumeSkipped).toBeUndefined();
      expect(
        t.calls.filter(
          (call) => call[1] === 'workspace' && call[2] === 'create',
        ),
      ).toEqual([]);
    });

    test('a stopped session that is not archived is not taken over, and is tried again', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        unarchivedRows: true,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).toContain('could not be confirmed as archived');
      expect(kept(t.home).hardStops?.[OLD]?.resumeSkipped).toBeUndefined();
    });

    test('a stopped session that is not the one the record names is not taken over', () => {
      const t = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        costs: {
          ...book([]),
          hardStops: { [OLD]: stopped({ startedAt: '2026-12-10T01:00:00Z' }) },
        },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).toContain('could not be confirmed as archived');
    });

    test.each([
      ['its refs', { refs: ['issue:4099'] }],
      [
        'the issues it closes, as the collector writes them',
        { refs: [], fixedIssues: null, closes: [4099] },
      ],
      ['the plan task of the issue', { refs: ['task:2b-E1-01'] }],
      ["a bundle's fixed issues", { refs: [], fixedIssues: [4099] }],
    ])('a pull request that names the issue by %s is resumed', (_, fields) => {
      const t = setup({
        events: [
          ready(4099, { plan_id: '2b-E1-01' }),
          {
            subject: 'pr:4010',
            state: 'draft',
            by: 'collector:slots',
            fields: {
              branch: 'backend-a/issue-4099-x',
              owner_role: 'backend-a',
              ...fields,
            },
          },
        ],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toHaveLength(1);
      expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4010');
    });

    test('a pull request adopted by another slot is not resumed', () => {
      const t = setup({
        events: [
          ready(4099),
          {
            subject: 'pr:4010',
            state: 'draft',
            by: 'collector:slots',
            fields: {
              refs: ['issue:4099'],
              branch: 'backend-a/issue-4099-x',
              owner: '5d5d5d5d-9528-445d-b6e5-d61790acb7e6',
              owner_role: 'backend-b',
            },
          },
        ],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
    });

    test('a resumed task goes ahead of a ready issue and of the 30-minute gap', () => {
      const t = setup({
        events: [ready(4098), ready(4099), openPull()],
        cooldowns: only,
        last: { 'backend-a': NOW },
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
      expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4010');
    });

    test('an ordinary candidate of the slot still waits out the gap when no task is resumed', () => {
      const t = setup({
        events: [ready(4098)],
        cooldowns: only,
        last: { 'backend-a': NOW },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(runs(t.calls)).toEqual([]);
    });

    test('a stop older than two days, or whose issue is claimed or closed, is left to the lead', () => {
      const old = setup({
        events: [ready(4099), openPull()],
        cooldowns: only,
        costs: {
          ...book([]),
          hardStops: {
            [OLD]: stopped({ archivedAt: '2026-12-08T09:00:00Z' }),
          },
        },
      });
      appendLines(old.deps.paths, old.lines);
      recycle(old.deps, current(old.deps.paths));
      expect(runs(old.calls)).toEqual([]);
      const taken = setup({
        events: [ready(4099, { claimed_by: 'backend-b:bbbbbbbb' }), openPull()],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(taken.deps.paths, taken.lines);
      recycle(taken.deps, current(taken.deps.paths));
      expect(runs(taken.calls)).toEqual([]);
      const done = setup({
        events: [{ ...ready(4099), state: 'closed' }, openPull()],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(done.deps.paths, done.lines);
      recycle(done.deps, current(done.deps.paths));
      expect(runs(done.calls)).toEqual([]);
    });

    test('dry mode says it would resume and starts nothing', () => {
      const t = setup({
        mode: 'dry',
        events: [ready(4099), openPull()],
        cooldowns: only,
        costs: { ...book([]), hardStops: { [OLD]: stopped() } },
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(text(t.out)).toContain(
        'DRY: would resume backend-a on issue 4099 after its hard stop',
      );
      expect(runs(t.calls)).toEqual([]);
      expect(kept(t.home).hardStops?.[OLD]?.resumedAt).toBeUndefined();
    });
  });

  test('an overdue task already listed as closed is not considered for a check-in', () => {
    const t = setup({
      mode: 'dry',
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'closed',
          created: '2026-12-10T06:00:00Z',
        },
      ],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain('it holds the claim on issue 4099');
    expect(text(t.out)).not.toContain('would check in with backend-a');
    expect(sends(t.calls)).toEqual([]);
  });

  test('an overdue task that unloads before delivery receives no check-in', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          status: 'running',
          created: '2026-12-10T06:00:00Z',
        },
      ],
      cooldowns: only,
    });
    const run = t.deps.run;
    let checked = false;
    t.deps.run = (command, args) => {
      const result = run(command, args);
      if (command === 'paseo' && args[0] === 'inspect' && args[1] === OLD)
        checked = true;
      if (checked && command === 'paseo' && args[0] === 'ls') {
        const agents = JSON.parse(result.stdout) as PaseoAgent[];
        for (const agent of agents)
          if (agent.id === OLD) agent.status = 'closed';
        return { ...result, stdout: JSON.stringify(agents) };
      }
      return result;
    };
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain('is closed: a message would revive it');
    expect(sends(t.calls)).toEqual([]);
    expect(
      t.calls.filter((call) => call[1] === 'inspect' && call[2] === OLD),
    ).toHaveLength(1);
  });

  test('a symlink cannot supply the status for an overdue task', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          created: '2026-12-10T06:00:00Z',
        },
      ],
      cooldowns: only,
    });
    const target = join(t.program, 'linked-reply.md');
    writeFileSync(target, `TASK BACKSTOP ${OLD} done soon\n`);
    symlinkSync(target, join(t.program, 'handover', 'backend-a.md'));
    recycle(t.deps, t.state);
    expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
    t.deps.now = () => new Date('2026-12-10T10:10:00Z');
    recycle(t.deps, t.state);
    expect(sends(t.calls).map((call) => call[2])).toEqual([OLD, LEAD]);
    expect(sends(t.calls)[1]![3]).toContain('no handover reply yet');
  });

  test('a failed desk delivery retries only the desk notice, even when no current handover reply arrives', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          created: '2026-12-10T06:00:00Z',
        },
      ],
      cooldowns: only,
    });
    writeFileSync(
      join(t.program, 'handover', 'backend-a.md'),
      `## History\nTASK BACKSTOP ${OLD} done soon\n`,
    );
    const run = t.deps.run;
    let failures = 0;
    t.deps.run = (command, args) => {
      const result = run(command, args);
      if (
        command === 'paseo' &&
        args[0] === 'send' &&
        args[1] === LEAD &&
        failures++ === 0
      )
        return { code: 1, stdout: '', stderr: 'temporarily unavailable' };
      return result;
    };
    recycle(t.deps, t.state);
    t.deps.now = () => new Date('2026-12-10T10:10:00Z');
    recycle(t.deps, t.state);
    expect(kept(t.home).backstops?.[OLD]?.deskAt).toBeUndefined();
    recycle(t.deps, t.state);
    expect(kept(t.home).backstops?.[OLD]?.deskAt).toBe(
      '2026-12-10T10:10:00.000Z',
    );
    recycle(t.deps, t.state);
    expect(sends(t.calls).map((call) => call[2])).toEqual([OLD, LEAD, LEAD]);
    expect(sends(t.calls)[2]![3]).toContain('no handover reply yet');
    expect(archives(t.calls)).toEqual([]);
  });

  test('a pending desk notice survives the task finishing and the session being archived', () => {
    const t = setup({
      events: [claimed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          created: '2026-12-10T06:00:00Z',
        },
      ],
      cooldowns: only,
    });
    let deskReady = false;
    const run = t.deps.run;
    t.deps.run = (command, args) => {
      const result = run(command, args);
      return command === 'paseo' &&
        args[0] === 'send' &&
        args[1] === LEAD &&
        !deskReady
        ? { code: 1, stdout: '', stderr: 'temporarily unavailable' }
        : result;
    };
    recycle(t.deps, t.state);
    t.state.subjects['issue:4099']!.state = 'closed';
    recycle(t.deps, t.state);
    expect(archives(t.calls).map((call) => call[2])).toEqual([OLD]);
    expect(kept(t.home).backstops?.[OLD]?.deskAt).toBeUndefined();
    deskReady = true;
    recycle(t.deps, t.state);
    expect(sends(t.calls).map((call) => call[2])).toEqual([OLD, LEAD, LEAD]);
    expect(sends(t.calls)[2]![3]).toContain('task finished before a reply');
    expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
    recycle(t.deps, t.state);
    expect(sends(t.calls)).toHaveLength(3);
  });

  test('Paseo measures Claude sessions only: its $0 for Codex and Antigravity is unknown', () => {
    expect(costOf('claude', 4.2)).toBe(4.2);
    expect(costOf('claude', 0)).toBeNull();
    expect(costOf('codex', 0)).toBeNull();
    expect(costOf('antigravity', 0)).toBeNull();
    expect(costOf('codex', 3)).toBeNull();
    expect(costOf(null, 3)).toBeNull();
    expect(providerModel('codex/gpt-6.2-sol')).toEqual({
      provider: 'codex',
      model: 'gpt-6.2-sol',
    });
    expect(providerModel(undefined)).toEqual({ provider: null, model: null });
  });

  test('the median needs the project sample count of known costs', () => {
    expect(medianCost(book([1, 2, 3, 4]))).toBeNull();
    expect(medianCost(book([5, 1, 3, 2, 4]))).toEqual({ median: 3, count: 5 });
    expect(medianCost(book([1, 2, 3, 4, 5, 6]))).toEqual({
      median: 3.5,
      count: 6,
    });
  });

  test('unknown costs do not move the median, nor count toward its samples', () => {
    expect(medianCost(book([null, 5, null, 5, 5, null, 5, 5, null]))).toEqual({
      median: 5,
      count: 5,
    });
    expect(medianCost(book([null, null, null, null, null, 1, 2]))).toBeNull();
    // Mostly unknown: no median, so no note however much a Claude session spends.
    expect(
      costNote(
        book([null, null, null, null, null, null, 1, 2]),
        'platform',
        OLD,
        '4100',
        500,
      ),
    ).toBeNull();
  });

  test('a note only past the factor times the median, and once', () => {
    const costs = book([2, null, 2, 2, null, 2, 2]);
    expect(costNote(costs, 'platform', OLD, '4100', 6)).toBeNull();
    expect(costNote(costs, 'platform', OLD, '4100', null)).toBeNull();
    expect(costNote(costs, 'platform', OLD, '4100', 6.5)).toBe(
      'TASK COST: the platform session 3c7d9fd3 on issue 4100 has spent $6.50, over 3x the median finished task ($2.00 over 5 tasks). It keeps working; this note comes once.',
    );
    expect(
      costNote(
        book([2, 2, 2, 2, 2], { [OLD]: NOW }),
        'platform',
        OLD,
        '4100',
        9,
      ),
    ).toBeNull();
  });

  test('a Claude session over 3x the median of known costs: the desk is told once and the session keeps working', () => {
    const t = setup({
      events: [claimed],
      sessions: [{ id: OLD, role: 'backend-a', task: '4099', cost: 40 }],
      cooldowns: only,
      costs: book([null, 5, null, 5, 5, null, 5, 5]),
    });
    recycle(t.deps, t.state);
    expect(sends(t.calls)).toHaveLength(1);
    expect(sends(t.calls)[0]).toContain(LEAD);
    expect(sends(t.calls)[0]!.join(' ')).toContain(
      'TASK COST: the backend-a session 3c7d9fd3 on issue 4099 has spent $40.00, over 3x the median finished task ($5.00 over 5 tasks)',
    );
    expect(archives(t.calls)).toEqual([]);
    expect(kept(t.home).told[OLD]).toBe(new Date(NOW).toISOString());
    // The next tick says nothing more.
    t.calls.length = 0;
    recycle(t.deps, t.state);
    expect(sends(t.calls)).toEqual([]);
  });

  test.each(['codex/gpt-6.2-sol', 'antigravity/gemini-4-neon'])(
    'a %s session without a usable estimate and with $0 from Paseo is never flagged',
    (provider) => {
      const t = setup({
        events: [claimed],
        sessions: [
          { id: OLD, role: 'backend-a', task: '4099', cost: 0, provider },
        ],
        cooldowns: only,
        costs: book([5, 5, 5, 5, 5]),
      });
      recycle(t.deps, t.state);
      expect(sends(t.calls)).toEqual([]);
    },
  );

  test.each([false, true])(
    'the existing cost flag accepts a Codex rollout estimate when Paseo reports zero (unpriced approval review: %s)',
    (approvalReview) => {
      const t = setup({
        events: [claimed],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            cost: 0,
            provider: 'codex/gpt-6.2-sol',
          },
        ],
        cooldowns: only,
        costs: book([0.003, 0.003, 0.003, 0.003, 0.003]),
      });
      t.deps.taskUsageDirs = codexRollout(
        t.home,
        'gpt-6.2-sol',
        approvalReview,
      );
      recycle(t.deps, t.state);
      expect(sends(t.calls)[0]![3]).toContain(
        `has a $0.01 ${approvalReview ? 'partial ' : ''}list-price estimate`,
      );
      recycle(t.deps, t.state);
      expect(sends(t.calls)).toHaveLength(1);
    },
  );

  test.each([
    { model: 'gpt-6.2-sol', estimate: 0.0121, requests: 1, unpriced: 0 },
    { model: 'unknown-model', estimate: null, requests: 1, unpriced: 1 },
    { model: 'gpt-6.2-sol', estimate: 0.0121, requests: 2, unpriced: 1 },
  ])(
    'keeps elapsed time and transcript tokens when a Codex task finishes ($model, $requests requests)',
    ({ model, estimate, requests, unpriced }) => {
      const t = setup({
        events: [closed],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            task: '4099',
            cost: 0,
            provider: `codex/${model}`,
          },
        ],
        cooldowns: only,
      });
      t.deps.taskUsageDirs = codexRollout(t.home, model, requests > 1);
      recycle(t.deps, t.state);
      const expected = {
        slot: 'backend-a',
        issue: '4099',
        provider: 'codex',
        model,
        elapsedMs: 2 * 60 * 60_000,
        tokens: {
          input: 2000 * requests,
          cached: 1000 * requests,
          output: 1000 * requests,
        },
        ...(unpriced ? { unpricedRequests: unpriced } : {}),
        cost: estimate,
        at: new Date(NOW).toISOString(),
      };
      expect(kept(t.home).finished[OLD]).toEqual(expected);
      expect(parseCostBook(kept(t.home))?.finished[OLD]).toEqual(expected);
    },
  );

  test('a finished Claude session keeps its cost, provider and model for the median', () => {
    const t = setup({
      events: [closed],
      sessions: [{ id: OLD, role: 'backend-a', task: '4099', cost: 7.5 }],
      cooldowns: only,
    });
    recycle(t.deps, t.state);
    expect(kept(t.home).finished[OLD]).toEqual({
      slot: 'backend-a',
      issue: '4099',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      cost: 7.5,
      elapsedMs: 2 * 60 * 60_000,
      tokens: null,
      at: new Date(NOW).toISOString(),
    });
  });

  test('task-costs.json is written whole, mode 0600, even over a looser file', () => {
    const t = setup({
      events: [closed],
      sessions: [{ id: OLD, role: 'backend-a', task: '4099', cost: 7.5 }],
      cooldowns: only,
    });
    const path = join(t.home, 'task-costs.json');
    writeFileSync(path, JSON.stringify(book([])), { mode: 0o644 });
    chmodSync(path, 0o644);
    recycle(t.deps, t.state);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(kept(t.home).finished[OLD]?.cost).toBe(7.5);
    expect(readdirSync(t.home).filter((name) => name.endsWith('.tmp'))).toEqual(
      [],
    );
  });

  const validBackstop = {
    slot: 'backend-a',
    issue: '4099',
    startedAt: '2026-12-10T06:00:00Z',
    checkedAt: NOW,
  };
  const backstopRecord = (override: Partial<typeof validBackstop>) =>
    JSON.stringify({
      finished: {},
      told: {},
      backstops: { [OLD]: { ...validBackstop, ...override } },
    });

  const hardStopRecord = (override: Record<string, unknown>) =>
    JSON.stringify({
      finished: {},
      told: {},
      hardStops: {
        [OLD]: {
          ...validBackstop,
          archivedAt: '2026-12-10T09:55:00Z',
          ...override,
        },
      },
    });

  test.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['finished as null', '{"finished":null,"told":{}}'],
    ['told as an array', '{"finished":{},"told":[]}'],
    [
      'an entry with a string cost',
      '{"finished":{"s":{"slot":"platform","issue":"1","provider":"claude","model":"m","cost":"9","at":"2026-12-10T09:00:00Z"}},"told":{}}',
    ],
    [
      'an entry with no time',
      '{"finished":{"s":{"slot":"platform","issue":"1","provider":"claude","model":"m","cost":9}},"told":{}}',
    ],
    ['a told time that is not one', '{"finished":{},"told":{"x":5}}'],
    ['a backstop with a path as its slot', backstopRecord({ slot: '../lead' })],
    [
      'a backstop with a non-numeric issue',
      backstopRecord({ issue: '4099\nTASK' }),
    ],
    [
      'a hard stop with a resume time that is not one',
      hardStopRecord({ resumedAt: 'soon' }),
    ],
    ['a hard stop resumed by a path', hardStopRecord({ resumedBy: '../lead' })],
    [
      'a hard stop with a skip reason over 200 characters',
      hardStopRecord({ resumeSkipped: 'x'.repeat(201) }),
    ],
    ['not JSON', '{"finished":'],
  ])(
    'a record that is %s is read as empty, and the log says so',
    (_name, body) => {
      expect(
        (() => {
          try {
            return parseCostBook(JSON.parse(body));
          } catch {
            return null;
          }
        })(),
      ).toBeNull();
      const t = setup({
        events: [claimed],
        sessions: [{ id: OLD, role: 'backend-a', task: '4099', cost: 40 }],
        cooldowns: only,
      });
      writeFileSync(join(t.home, 'task-costs.json'), body);
      recycle(t.deps, t.state);
      // Empty: no median, so no note; and nothing thrown.
      expect(sends(t.calls)).toEqual([]);
      expect(text(t.out)).toContain(
        'task-costs.json is not a cost record: it is read as empty, and the next write replaces it',
      );
    },
  );

  test('a well-formed record parses', () => {
    const good = book([5, null]);
    expect(parseCostBook(JSON.parse(JSON.stringify(good)))).toEqual(good);
  });

  test('a finished Codex session at $0 is kept as unknown and leaves the median where it was', () => {
    const t = setup({
      events: [closed],
      sessions: [
        {
          id: OLD,
          role: 'backend-a',
          task: '4099',
          cost: 0,
          provider: 'codex/gpt-6.2-sol',
        },
      ],
      cooldowns: only,
      costs: book([4, 5, 6, 7, 8]),
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    const after = kept(t.home);
    expect(after.finished[OLD]).toMatchObject({
      provider: 'codex',
      model: 'gpt-6.2-sol',
      cost: null,
    });
    expect(medianCost(after)).toEqual({ median: 6, count: 5 });
  });
});

describe('a seat starts its next task while its pull request waits (issue 4838)', () => {
  /** backend-a's session on issue 4090, with its product pull request. */
  const firstTask: Event = {
    subject: 'issue:4090',
    state: 'open',
    fields: { task_role: 'backend', claimed_by: OLD_WRITER },
  };
  const pull = (fields: Record<string, unknown> = {}): Event => ({
    subject: 'pr:77',
    state: 'draft',
    sha: HEAD,
    fields: {
      owner: OLD,
      owner_role: 'backend-a',
      branch: 'backend-a/issue-4090-x',
      labels: [],
      ci: 'pending',
      ...fields,
    },
  });
  const OWN = { number: 77, branch: 'backend-a/issue-4090-x', owner: OLD };
  /** Every other slot started recently, so only the second session can. */
  const others = BUILDERS.filter((slot) => slot !== 'backend-a-2');
  const waitingSeat = (more: Options = {}, fields = {}) =>
    setup({
      events: [firstTask, pull(fields), ready(4100)],
      sessions: [{ id: OLD, role: 'backend-a', task: '4090' }],
      rows: { 'backend-a': OLD },
      cooldowns: others,
      pulls: [OWN],
      ...more,
    });
  const started = (t: ReturnType<typeof setup>) =>
    runs(t.calls).map((call) => call.filter((arg) => arg.startsWith('role=')));
  const usage = (home: string, usedPct: number) =>
    writeFileSync(
      join(home, 'subscription-usage.json'),
      JSON.stringify({
        checkedAt: NOW,
        readings: [
          {
            account: 'claude',
            window: '5-hour',
            usedPct,
            resetsAt: '2026-12-10T12:00:00Z',
            observedAt: '2026-12-10T09:59:00Z',
          },
        ],
        notified: {},
      }),
    );

  test('starts it as its own role, beside the first session, which stays', () => {
    const t = waitingSeat();
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(started(t)).toEqual([['role=backend-a-2']]);
    const run = runs(t.calls)[0]!;
    expect(run).toContain('task=4100');
    expect(run).toContain('FACTORY_AGENT_ROLE=backend-a-2');
    const prompt = run.find((arg) => arg.includes('Claim it first'))!;
    expect(prompt).toContain(
      'backend-a-2 is the second session of the backend-a seat',
    );
    expect(prompt).toContain('handover/backend-a-2.md');
    const workspace = t.calls.find(
      (call) => call[1] === 'workspace' && call[2] === 'create',
    )!;
    expect(flag(workspace, '--new-branch')).toMatch(
      /^backend-a-2\/issue-4100-/,
    );
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toContain('(second session: #77 is running checks)');
  });

  test('only once two ticks see the first session waiting', () => {
    const t = waitingSeat({ unseen: true });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a-2: its seat's other session only waits (#77 is running checks) and issue 4100 is ready",
    );
  });

  test.each([
    ['in review', { ci: 'success' }, {}, 'queued'],
    ['in the merge queue', { ci: 'success', labels: ['queued'] }, {}, null],
    ['ready and green', { ci: 'success' }, { draft: false }, null],
  ] as const)(
    'starts it for a pull request %s',
    (_case, fields, live, review) => {
      const t = waitingSeat({ pulls: [{ ...OWN, ...live }] }, fields);
      if (review)
        writeFileSync(
          join(t.home, 'review-sessions.json'),
          JSON.stringify([
            {
              id: 'bbbbbbbb-1111-4222-8333-444444444444',
              repo: PRODUCT_REPO,
              number: 77,
              reviewer: 'g5',
              proofPlan: false,
              head: HEAD,
              requestedAt: NOW,
              status: review,
              attempts: 0,
            },
          ]),
        );
      recycle(t.deps, t.state);
      expect(started(t)).toEqual([['role=backend-a-2']]);
    },
  );

  test.each([
    ['its checks failed', { ci: 'failure' }],
    ['a reviewer asked for changes', { g5Verdict: 'CHANGES', g5Head: HEAD }],
    ['it was dequeued', { ci: 'success', labels: ['dequeued'] }],
    ['it conflicts', { queueBlockers: ['conflict'] }],
    ['its draft is green with no review asked for', { ci: 'success' }],
    ['its checks are not read yet', { ci: null }],
  ] as const)('starts none while %s: the builder has work', (_case, fields) => {
    const t = waitingSeat({}, fields);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "no second session: the seat's other session has work, for backend-a-2",
    );
  });

  test.each([
    [
      'the session is in a turn',
      {
        sessions: [
          { id: OLD, role: 'backend-a', task: '4090', status: 'running' },
        ],
      },
    ],
    ['a test of its own runs', { aliveProcess: true }],
    ['the session has no pull request', { pulls: [] }],
    [
      'the collected state holds an older head',
      { events: [firstTask, { ...pull(), sha: 'd'.repeat(40) }, ready(4100)] },
    ],
  ] as const)('starts none while %s', (_case, more) => {
    const t = waitingSeat(more as unknown as Options);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
  });

  test.each([
    ['running', {}, true],
    ['failure', {}, false],
    ['success', { draft: false }, true],
    ['success', {}, false],
  ] as const)(
    'reads a factory pull request with a %s check (%o) from GitHub: starts %s',
    (factoryCheck, live, starts) => {
      const t = waitingSeat({
        events: [firstTask, ready(4100)],
        pulls: [{ ...OWN, factory: true, ...live }],
        factoryCheck,
      });
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(starts ? [['role=backend-a-2']] : []);
    },
  );

  test.each([
    ['its pull request', /\/pulls\/77$/],
    ['its check runs', /\/check-runs\?/],
    ['its reviews', /\/issues\/77\/comments/],
  ])('starts none while GitHub fails to read %s', (_what, factoryReadFails) => {
    const waitingFactory = {
      events: [firstTask, ready(4100)],
      pulls: [{ ...OWN, factory: true, draft: false }],
    };
    const read = waitingSeat(waitingFactory);
    recycle(read.deps, read.state);
    expect(started(read)).toEqual([['role=backend-a-2']]);
    const t = waitingSeat({ ...waitingFactory, factoryReadFails });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
  });

  test('the first session taking a turn before the launch holds the start', () => {
    const t = waitingSeat({ runsLater: OLD });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a-2: its seat's other session is no longer only waiting",
    );
  });

  test('a second session appearing before the launch holds the first one of an empty seat', () => {
    const t = setup({
      events: [ready(4100)],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      appearsLater: { id: NEW, role: 'backend-a-2' },
    });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a: its seat's other session is no longer only waiting",
    );
  });

  test('no second session while the lower cap account has no room, below the cap', () => {
    const lower = vi
      .spyOn(TASK_PROJECT, 'maxBuilderSessionsWithoutAccount', 'get')
      .mockReturnValue({ account: 'codex', limit: 6 });
    const codex = {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinking: 'high',
      mode: 'auto-review',
    };
    for (const stopped of [false, true]) {
      const t = waitingSeat();
      delete t.deps.maxBuilderSessions;
      t.deps.routes = { ...t.deps.routes, 'backend-b': [codex] };
      if (stopped)
        t.deps.seenLimits = () => [
          {
            account: 'codex',
            until: new Date('2026-12-10T12:00:00Z'),
            seen: new Date(NOW),
            session: OLD,
          },
        ];
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(stopped ? [] : [['role=backend-a-2']]);
      if (stopped)
        expect(text(t.out)).toContain(
          'not started: backend-a-2: no second session while the codex account has no room',
        );
    }
    lower.mockRestore();
  });

  test('the lower cap counts the second sessions already running', () => {
    const lower = vi
      .spyOn(TASK_PROJECT, 'maxBuilderSessionsWithoutAccount', 'get')
      .mockReturnValue({ account: 'codex', limit: 2 });
    const codex = {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinking: 'high',
      mode: 'auto-review',
    };
    // One seat runs two sessions, and another seat has an issue and no session.
    for (const stopped of [false, true]) {
      const t = setup({
        events: [ready(4100)],
        sessions: [
          { id: OLD, role: 'backend-b', task: '4090', status: 'running' },
          { id: NEW, role: 'backend-b-2', task: '4091', status: 'running' },
        ],
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      delete t.deps.maxBuilderSessions;
      t.deps.routes = { ...t.deps.routes, 'frontend-a': [codex] };
      if (stopped)
        t.deps.seenLimits = () => [
          {
            account: 'codex',
            until: new Date('2026-12-10T12:00:00Z'),
            seen: new Date(NOW),
            session: OLD,
          },
        ];
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(stopped ? [] : [['role=backend-a']]);
      if (stopped)
        expect(text(t.out)).toContain(
          'not started: backend-a: 2 builder sessions run, the cap is 2',
        );
    }
    lower.mockRestore();
  });

  test('a head whose queue gate failed is work, an older head’s failure is not', () => {
    for (const head of [HEAD, 'd'.repeat(40)]) {
      const t = waitingSeat(
        { pulls: [{ ...OWN, draft: false }] },
        { ci: 'success' },
      );
      writeFileSync(
        join(t.home, 'auto-queue.json'),
        JSON.stringify({ '77': { gateFailures: [head] } }),
      );
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(head === HEAD ? [] : [['role=backend-a-2']]);
    }
  });

  test.each([
    ['not JSON', '{'],
    ['null', 'null'],
    ['an entry that is null', '{"77":null}'],
    ['gate failures that are not a list', '{"77":{"gateFailures":"x"}}'],
  ])('starts none while the queue state is unreadable: %s', (_what, text) => {
    const waiting = { pulls: [{ ...OWN, draft: false }] };
    const read = waitingSeat(waiting, { ci: 'success' });
    writeFileSync(join(read.home, 'auto-queue.json'), '{}');
    recycle(read.deps, read.state);
    expect(started(read)).toEqual([['role=backend-a-2']]);
    const t = waitingSeat(waiting, { ci: 'success' });
    writeFileSync(join(t.home, 'auto-queue.json'), text);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
  });

  test('a factory reviewer asking for changes is work', () => {
    const t = waitingSeat({
      events: [firstTask, ready(4100)],
      pulls: [{ ...OWN, factory: true, draft: false }],
      factoryReviews: [`### G5 review of #77 at ${HEAD}\n\n**CHANGES**`],
    });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
  });

  test('never a third: a seat with two sessions gets none', () => {
    const t = waitingSeat({
      sessions: [
        { id: OLD, role: 'backend-a', task: '4090' },
        { id: NEW, role: 'backend-a-2', task: '4091' },
      ],
      cooldowns: [],
    });
    recycle(t.deps, t.state);
    expect(started(t).flat()).not.toContain('role=backend-a');
    expect(started(t).flat()).not.toContain('role=backend-a-2');
  });

  test('a seat whose only session is the second one takes a first beside it only while it waits', () => {
    const second = {
      subject: 'issue:4090',
      state: 'open',
      fields: { task_role: 'backend', claimed_by: 'backend-a-2:3c7d9fd3' },
    };
    const branch = 'backend-a-2/issue-4090-x';
    for (const ci of ['pending', 'failure']) {
      const t = setup({
        events: [
          second,
          pull({ owner_role: 'backend-a-2', branch, ci }),
          ready(4100),
        ],
        sessions: [{ id: OLD, role: 'backend-a-2', task: '4090' }],
        rows: { 'backend-a-2': OLD },
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
        pulls: [{ ...OWN, branch }],
      });
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(ci === 'pending' ? [['role=backend-a']] : []);
    }
  });

  test('an empty seat takes its first session, not a second', () => {
    const t = setup({
      events: [ready(4100), ready(4101)],
      cooldowns: BUILDERS.filter((slot) => !slot.startsWith('backend-a')),
    });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-a']]);
  });

  test('a seat with no session is served before a second session', () => {
    const t = waitingSeat({ cooldowns: [], startsPerTick: 1 });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-b']]);
  });

  test('a second session is outside the builder cap and inside its own', () => {
    // One session runs and the builder cap is one: the second may still start.
    const t = waitingSeat({ maxBuilderSessions: 1 });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-a-2']]);
  });

  test('none when the second-session ceiling is zero', () => {
    const t = waitingSeat({ maxSecondSessions: 0 });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
  });

  test('the ceiling counts the seats that already run two', () => {
    const t = waitingSeat({
      maxSecondSessions: 1,
      sessions: [
        { id: OLD, role: 'backend-a', task: '4090' },
        {
          id: 'aaaaaaaa-1111-4222-8333-000000000001',
          role: 'backend-b',
          task: '4091',
          status: 'running',
        },
        {
          id: 'aaaaaaaa-1111-4222-8333-000000000002',
          role: 'backend-b-2',
          task: '4092',
          status: 'running',
        },
      ],
    });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      'not started: backend-a-2: 1 seats run a second session, the most is 1',
    );
  });

  test('stops second sessions before the account reaches its limit, while first sessions still start', () => {
    const margin = 10;
    const near = USAGE_POLICY.sessionPct - margin;
    for (const usedPct of [near - 1, near]) {
      const t = waitingSeat();
      usage(t.home, usedPct);
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(usedPct < near ? [['role=backend-a-2']] : []);
      if (usedPct === near)
        expect(text(t.out)).toContain(
          'not started: backend-a-2: no second session: no account has room to spare',
        );
    }
    const t = setup({
      events: [ready(4100)],
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    usage(t.home, near);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-a']]);
  });

  test('takes no last-resort entry for a second session when every account has stopped', () => {
    const t = waitingSeat();
    t.deps.seenLimits = () => [
      {
        account: 'claude',
        until: new Date('2026-12-10T12:00:00Z'),
        seen: new Date(NOW),
        session: OLD,
      },
    ];
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
  });

  test('a second session slot emptied this tick still waits for a second tick', () => {
    const t = waitingSeat({
      unseen: true,
      events: [
        firstTask,
        pull(),
        {
          subject: 'issue:4091',
          state: 'closed',
          fields: {
            task_role: 'backend',
            claimed_by: 'backend-a-2:aaaaaaaa',
          },
        },
        {
          subject: 'pr:78',
          state: 'landed',
          sha: HEAD,
          fields: {
            owner: NEW,
            owner_role: 'backend-a-2',
            branch: 'backend-a-2/issue-4091-x',
            fixedIssues: ['4091'],
            landed_at: '2026-12-10T09:40:00Z',
          },
        },
        ready(4100),
      ],
      sessions: [
        { id: OLD, role: 'backend-a', task: '4090' },
        { id: NEW, role: 'backend-a-2', task: '4091' },
      ],
      rows: { 'backend-a': OLD, 'backend-a-2': NEW },
    });
    recycle(t.deps, t.state);
    expect(archives(t.calls).map((call) => call[2])).toEqual([NEW]);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a-2: its seat's other session only waits",
    );
  });

  test('the second session is kept while its pull request is open, and archived once it lands', () => {
    const task = {
      subject: 'issue:4091',
      state: 'open',
      fields: { task_role: 'backend', claimed_by: 'backend-a-2:aaaaaaaa' },
    };
    const theirs = (state: string): Event => ({
      subject: 'pr:78',
      state,
      sha: HEAD,
      fields: {
        owner: NEW,
        owner_role: 'backend-a-2',
        branch: 'backend-a-2/issue-4091-x',
        fixedIssues: ['4091'],
        ...(state === 'landed' ? { landed_at: '2026-12-10T09:40:00Z' } : {}),
      },
    });
    for (const state of ['draft', 'landed']) {
      const t = setup({
        events: [
          firstTask,
          pull(),
          // Its issue is closed either way, so only the pull request holds it.
          { ...task, state: 'closed' },
          theirs(state),
        ],
        sessions: [
          { id: OLD, role: 'backend-a', task: '4090' },
          { id: NEW, role: 'backend-a-2', task: '4091' },
        ],
        rows: { 'backend-a': OLD, 'backend-a-2': NEW },
        pulls: [OWN],
      });
      recycle(t.deps, t.state);
      expect(archives(t.calls).map((call) => call[2])).toEqual(
        state === 'landed' ? [NEW] : [],
      );
    }
  });
});

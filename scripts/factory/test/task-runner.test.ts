import { hostReadings } from '../host-readings.ts';
// The task runner (Shop issue 3501): each builder slot runs at most one
// session, which works one task. The recycle job starts a fresh session for an
// empty slot beside a ready issue, and archives a slot's session once its task
// is finished. Everything runs through the job with a fake Paseo.
import { execFileSync } from 'node:child_process';
import { candidates, unownedPull } from '../claims.ts';
import { escalationLines } from '../escalate.ts';
import { HEALTH_SUBJECT } from '../main-health.ts';
import { PRIORITY_SKIP_MS, raisePrioritySkips } from '../priority-skips.ts';
import { factoryMerge } from '../factory-merge.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import { adoptPull } from '../task-adopt.ts';
import { approvedWaitingLines } from '../approved-waiting.ts';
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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BUILDER_SEATS, BUILDERS, SEATS } from '../builders.ts';
import {
  FACTORY,
  PRODUCT,
  PRODUCT_REPO,
  TASK_PROJECT,
  USAGE_POLICY,
  PROJECT,
  projectMarkerValue,
} from '../project.ts';
import { defaultContextDirs } from '../context.ts';
import type { Entry, Routes } from '../capacity.ts';
import { emptyState, foldLines } from '../fold.ts';
import { ensureScratchRoot } from '../scratch.ts';
import {
  reserveContract,
  builderWaitLine,
  saveWaits,
  suiteGate,
  builderWaits,
  startGate,
} from '../contract-priority.ts';
import { LockBusyError } from '../lock.ts';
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
  pullHeads,
} from '../recycle.ts';
import { KEY, ROW } from '../roster.ts';
import { RuntimeError } from '../runtime/runtime.ts';
import { createPaseoRuntime } from '../runtime/paseo.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import type { RunResult, Runner } from '../runner.ts';
import { current, record } from '../state.ts';
import * as stateModule from '../state.ts';
import { statusLines } from '../status.ts';
import { run as drTask } from '../task-main.ts';
import {
  clearArchivedOwnerPulls,
  currentHandover,
  isHeldPull,
  openPullStart,
  openTaskPulls,
  PENDING_OWNER_CLEARS,
  readPendingOwnerClears,
  releaseTaskClaim,
  saveIdle,
} from '../task-idle.ts';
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
import { silentSessions } from '../check-in-diagnosis.ts';
import { checkoutGit } from '../project-bootstrap.ts';
import { fixtureGit } from './project-fixture.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

import { saveSeatState } from '../seat-state.ts';
import { REVIEW_LABEL, REVIEW_ROLLOUT } from '../review-request.ts';
import { Router } from '../router.ts';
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
      get maxBuilderSessions() {
        return actual.TASK_PROJECT.maxBuilderSessions;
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

function activeOutcomes(
  providers: Record<string, { ceilingPct: number }>,
  mode: 'on' | 'dry' = 'on',
) {
  const previous = USAGE_POLICY.routingPolicy;
  USAGE_POLICY.routingPolicy = {
    ...previous,
    outcomes: { mode, providers },
  };
  return () => {
    if (previous === undefined) delete USAGE_POLICY.routingPolicy;
    else USAGE_POLICY.routingPolicy = previous;
  };
}

afterEach(() => {
  vi.mocked(hostReadings).mockReset();
  vi.restoreAllMocks();
});

const NOW = '2026-12-10T10:00:00Z';
const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const OLD = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const NEW = 'aaaaaaaa-1111-4222-8333-444444444444';
const OLD_WORKSPACE = 'wks_00000000000000aa';
const NEW_WORKSPACE = 'wks_00000000000000bb';
const HEAD = 'c'.repeat(40);
/** `crewmill-task`'s name for the old backend-a session. */
const OLD_WRITER = 'backend-a:3c7d9fd3';
/** Eight hours of active turns: the task hard stop's figure. */
const WORKED = 8 * 60 * 60_000;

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
    /** The creation time `paseo ls` lists, when it differs from inspect's; null omits it. */
    listed?: string | null;
    updated?: string;
    messages?: { type: string; messageId: string; text: string }[];
    cost?: number;
    /** `vendor/model` Paseo lists; Claude Sonnet 5.5 by default. */
    provider?: string;
    mode?: string;
    archived?: boolean;
    /** The session's team label; the project's by default. */
    team?: string;
    /** The review id label for a per-review session. */
    review?: string;
    /** The `paseo.parent-agent-id` label, when set. */
    parent?: string;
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
  /** The predecessor's archive fails, leaving it in the listing. */
  archiveFails?: boolean;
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
  /** Active turn time already counted for these sessions (their task hard stop counts it). */
  active?: Record<string, number>;
  /** Open pull requests GitHub lists, each on `HEAD`. */
  pulls?: {
    factory?: boolean;
    number: number;
    branch: string;
    owner: string;
    ownerRole?: string;
    body?: string;
    draft?: boolean;
    labels?: string[];
    /** Its head is a fork's. */
    fork?: boolean;
  }[];
  /** PATCH calls on a pull request path that GitHub fails. */
  pullPatchFails?: RegExp;
  /** The factory pull requests' required check. */
  factoryCheck?: 'success' | 'failure' | 'running';
  /** Comments of the reviewers on the factory pull requests. */
  factoryReviews?: string[];
  /** The read of a factory pull request that GitHub fails. */
  factoryReadFails?: RegExp;
  dequeueEvidence?: { queued_at: string; left_at: string; state?: string };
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
  const taskUsageDirs = {
    ...defaultContextDirs(home),
    agentsDir: join(home, '.paseo', 'agents'),
  };
  mkdirSync(taskUsageDirs.agentsDir, { recursive: true });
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
  const costs =
    options.active === undefined
      ? options.costs
      : {
          ...(options.costs ?? { finished: {}, told: {} }),
          active: Object.fromEntries(
            Object.entries(options.active).map(([id, ms]) => [
              id,
              { ms, seenAt: NOW },
            ]),
          ),
        };
  if (costs)
    writeFileSync(join(home, 'task-costs.json'), JSON.stringify(costs));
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
      createdAt:
        one.listed === null
          ? undefined
          : (one.listed ?? one.created ?? '2026-12-10T08:00:00Z'),
      cwd: sessionCwd,
      workspaceId: OLD_WORKSPACE,
      provider: one.provider ?? 'claude/claude-sonnet-5-5',
      labels: {
        team: one.team ?? PROJECT.team,
        role: one.role,
        ...(one.task ? { task: one.task } : {}),
        ...(one.review ? { [REVIEW_LABEL]: one.review } : {}),
        ...(one.parent !== undefined
          ? { 'paseo.parent-agent-id': one.parent }
          : {}),
      },
    })),
  ];
  const calls: string[][] = [];
  const archived = new Set<string>();
  const pullBodies = new Map<string, string>(
    (options.pulls ?? []).map((pull) => {
      const repo = pull.factory ? FACTORY.repo : PRODUCT_REPO;
      const body =
        pull.body ??
        (pull.owner
          ? [
              `<!-- factory-owner: ${pull.owner} -->`,
              ...(pull.ownerRole
                ? [`<!-- factory-owner-role: ${pull.ownerRole} -->`]
                : []),
            ].join('\n')
          : '');
      return [`${repo}#${pull.number}`, body];
    }),
  );
  let lists = 0;
  const run = (
    command: string,
    args: string[],
    runOpts?: Parameters<Runner>[2],
  ): RunResult => {
    calls.push([command, ...args]);
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
    if (command === 'gh' && args[0] === 'api') {
      const targetArg =
        args[1] === '--method' ? (args[3] ?? '') : (args[1] ?? '');
      const repo = targetArg.startsWith(`repos/${FACTORY.repo}/`)
        ? FACTORY.repo
        : PRODUCT_REPO;
      const open = (options.pulls ?? []).filter(
        (pull) => (pull.factory ? FACTORY.repo : PRODUCT_REPO) === repo,
      );
      if (repo === FACTORY.repo && options.factoryReadFails?.test(targetArg))
        return { code: 1, stdout: '', stderr: 'rate limited' };
      const pullPayload = (pull: (typeof open)[number]) => ({
        number: pull.number,
        state: 'open',
        draft: pull.draft ?? true,
        updated_at: '2026-12-10T09:30:00Z',
        head: {
          ref: pull.branch,
          sha: HEAD,
          repo: { full_name: pull.fork ? 'someone/fork' : repo },
        },
        base: {
          ref: repo === FACTORY.repo ? FACTORY.base : PRODUCT.base,
        },
        labels: (pull.labels ?? []).map((name) => ({ name })),
        body: pullBodies.get(`${repo}#${pull.number}`) ?? '',
        mergeable: true,
      });
      if (args[1] === '--method' && args[2] === 'PATCH') {
        const own = open.find(
          (pull) => targetArg === `repos/${repo}/pulls/${pull.number}`,
        );
        if (own) {
          if (options.pullPatchFails?.test(targetArg))
            return { code: 1, stdout: '', stderr: 'server error' };
          const parsed = JSON.parse(runOpts?.input ?? '{}') as {
            body?: string;
          };
          if (typeof parsed.body === 'string')
            pullBodies.set(`${repo}#${own.number}`, parsed.body);
          return ok(JSON.stringify(pullPayload(own)));
        }
      }
      if (args[1]?.includes('/pulls?')) {
        // GitHub's pages of `per_page` (30 by default), from `page` 1.
        const query = new URLSearchParams(args[1].split('?')[1]);
        const size = Number(query.get('per_page') ?? 30);
        const page = Number(query.get('page') ?? 1);
        return ok(
          JSON.stringify(
            open.slice((page - 1) * size, page * size).map(pullPayload),
          ),
        );
      }
      if (
        options.dequeueEvidence &&
        /\/issues\/[1-9]\d*\/comments\?per_page=100$/.test(args[1]!)
      )
        return ok(
          JSON.stringify({
            author: PRODUCT.mergeQueue.bot,
            at: options.dequeueEvidence.queued_at,
            body:
              '<!---\nDO NOT EDIT\n-*- Mergify Payload -*-\n' +
              JSON.stringify({
                state: 'dequeued',
                ...options.dequeueEvidence,
              }) +
              '\n-->',
          }),
        );
      const own = open.find(
        (pull) => args[1] === `repos/${repo}/pulls/${pull.number}`,
      );
      if (own) return ok(JSON.stringify(pullPayload(own)));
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
          ...[
            'train-priority',
            'release-critical',
            'main-red',
            'flaky',
            'bug',
          ].filter((name) => fields[name.replaceAll('-', '_')]),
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
    if (args[0] === 'permit') return ok('[]');
    if (args[0] === 'project' && args[1] === 'ls')
      return ok(
        JSON.stringify([
          { projectId: PRODUCT.paseoProjectId, name: PRODUCT.paseoProject },
        ]),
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
        Name: 'Shop',
        Mode: one?.mode ?? 'auto',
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
      if (options.archiveFails)
        return { code: 1, stdout: '', stderr: 'archive failed' };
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
    taskUsageDirs,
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
  return {
    deps,
    state,
    calls,
    out,
    program,
    home,
    newTree,
    lines,
    pullBodies,
    listed,
  };
}

const runs = (calls: string[][]) => calls.filter((call) => call[1] === 'run');
const archives = (calls: string[][]) =>
  calls.filter((call) => call[1] === 'archive');
const issueReads = (calls: string[][]) =>
  calls.filter((call) => call[0] === 'gh' && call[1] === 'api');
const text = (out: string[]) => out.join('\n');
/**
 * A fresh start's reads of the open pull requests that may name its issue:
 * the factory's (issue 4987), and the product's opened since the last collect
 * (issue 47), one list each per pass.
 */
const OPEN_PULLS_READS = [
  ['gh', 'api', `repos/${PRODUCT_REPO}/pulls?state=open&per_page=100`],
  ['gh', 'api', `repos/${FACTORY.repo}/pulls?state=open&per_page=100`],
];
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
  const capacity = () => {
    vi.spyOn(USAGE_POLICY, 'accounts', 'get').mockReturnValue({
      claude: { endsAt },
    });
    reserveGemini();
  };
  const backlog = BUILDERS.map((_, i) => ready(4100 + i));
  const weeklyBudget = (home: string, claude: number, codex: number) =>
    writeFileSync(
      join(home, 'subscription-usage.json'),
      JSON.stringify({
        checkedAt: NOW,
        readings: Object.entries({
          claude,
          codex,
          'antigravity-gemini': 1,
        }).map(([account, usedPct]) => ({
          account,
          window: 'weekly',
          usedPct,
          observedAt: NOW,
          resetsAt: '2026-12-13T22:00:00Z',
        })),
        notified: {},
      }),
    );

  test.each([
    { claude: 43.8, codex: 43.2, ceiling: 5, counts: [2, 3], over: false },
    { claude: 70, codex: 43.2, ceiling: 3, counts: [0, 3], over: false },
    { claude: 70, codex: 66, ceiling: 3, counts: [1, 2], over: true },
    {
      claude: 100,
      codex: 100,
      ceiling: undefined,
      counts: [0, 0],
      over: false,
    },
    { claude: 43.8, codex: 43.2, ceiling: 3, counts: [2, 1], over: false },
  ])(
    'starts $counts on Claude and Codex at $claude% and $codex% with ceiling $ceiling',
    ({ claude, codex, ceiling, counts, over }) => {
      reserveGemini();
      vi.spyOn(
        TASK_PROJECT,
        'maxBuilderSessionsWithoutAccount',
        'get',
      ).mockReturnValue({
        account: 'claude',
        limit: 1,
      });
      const t = setup({ events: backlog, maxBuilderSessions: ceiling });
      if (ceiling === undefined) delete t.deps.maxBuilderSessions;
      t.deps.routes = ROUTES;
      weeklyBudget(t.home, claude, codex);
      recycle(t.deps, t.state);
      expect(runs(t.calls).map((call) => flag(call, '--provider'))).toEqual([
        ...Array.from({ length: counts[0]! }, () => 'claude/claude-opus-5-6'),
        ...Array.from({ length: counts[1]! }, () => 'codex/gpt-6.2-sol'),
      ]);
      if (over)
        expect(text(t.out)).toContain(
          'every account with room projects over target',
        );
    },
  );

  const halves = { claude: { ceilingPct: 50 }, codex: { ceilingPct: 50 } };

  test.each([true, false])(
    'charges the listed provider of a late start when its slot can adopt it (%s)',
    (adopt) => {
      const LATE = 'dddddddd-1111-4222-8333-444444444444';
      const LATE_WORKSPACE = 'wks_00000000000000dd';
      const at = (minutes: number) =>
        new Date(Date.parse(NOW) + minutes * 60000);
      reserveGemini();
      const restore = activeOutcomes(halves);
      try {
        const t = setup({
          events: [ready(4100, { train_priority: true }), ready(4101)],
          cooldowns: BUILDERS.filter(
            (role) => role !== 'backend-b' && !(adopt && role === 'backend-a'),
          ),
        });
        t.deps.routes = ROUTES;
        weeklyBudget(t.home, 40, 65);
        appendLines(t.deps.paths, t.lines);
        const cwd = t.newTree;
        writeFileSync(
          join(t.deps.paths.root, 'recycle-late-starts.json'),
          JSON.stringify([
            {
              role: 'backend-a',
              at: NOW,
              team: PROJECT.team,
              task: '4100',
              cwd,
              workspace: LATE_WORKSPACE,
            },
          ]),
        );
        const late = {
          id: LATE,
          name: 'late',
          status: 'running',
          createdAt: at(3).toISOString(),
          cwd,
          workspaceId: LATE_WORKSPACE,
          labels: { team: PROJECT.team, role: 'backend-a', task: '4100' },
          provider: adopt ? 'codex/gpt-6.2-sol' : 'claude/claude-sonnet-5-5',
        };
        // Either already running before its seat is considered, or
        // visible only on the launch read after the fresh-slot check.
        if (adopt) {
          const run = t.deps.run;
          let reads = 0;
          t.deps.run = (command, args, opts) => {
            if (
              command === 'paseo' &&
              args[0] === 'ls' &&
              args.includes('--global') &&
              text(t.out).includes('route: backend-a') &&
              ++reads === 2
            )
              t.listed.push(late);
            return run(command, args, opts);
          };
        } else t.listed.push(late);
        t.deps.now = () => at(5);
        recycle(t.deps, t.state);
        if (adopt) {
          expect(text(t.out)).toContain('issue 4100: claude/');
          expect(text(t.out)).toContain('recycled backend-a: late start');
        }
        expect(text(t.out)).toContain(
          'issue 4101: ' + (adopt ? 'claude/' : 'codex/'),
        );
        expect(runs(t.calls)).toHaveLength(1);
      } finally {
        restore();
      }
    },
  );

  test.each(['dry', 'on'] as const)(
    'charges a confirmed first offer before comparing the second in %s routing',
    (mode) => {
      reserveGemini();
      const restore = activeOutcomes(halves, mode);
      try {
        const t = setup({ events: backlog, maxBuilderSessions: 2 });
        t.deps.routes = ROUTES;
        weeklyBudget(t.home, 40, 65);
        recycle(t.deps, t.state);
        const lines = t.out.filter((line) =>
          line.startsWith('route: backend-'),
        );
        expect(lines[0]).toContain('issue 4100: claude/');
        expect(lines[1]).toContain('issue 4101: codex/');
        expect(
          runs(t.calls).map((call) => flag(call, '--provider')?.split('/')[0]),
        ).toEqual(['claude', mode === 'on' ? 'codex' : 'claude']);
      } finally {
        restore();
      }
    },
  );

  test.each(['dry', 'on'] as const)(
    'rebuilds shares on consecutive passes after a refused launch in %s routing',
    (mode) => {
      reserveGemini();
      const restore = activeOutcomes(halves, mode);
      try {
        const t = setup({ events: backlog, startsPerTick: 1 });
        t.deps.routes = ROUTES;
        weeklyBudget(t.home, 40, 65);
        appendLines(t.deps.paths, t.lines);
        const run = t.deps.run;
        const requested: string[] = [];
        t.deps.run = (command, args, opts) => {
          if (command === 'paseo' && args[0] === 'run')
            requested.push(
              args.find((one) => one.startsWith('FACTORY_SCRATCH='))!,
            );
          return command === 'paseo' && args[0] === 'run'
            ? { code: 1, stdout: '', stderr: 'launch refused' }
            : run(command, args, opts);
        };
        recycle(t.deps, t.state);
        expect(text(t.out)).toContain('issue 4100: claude/');
        expect(new Set(requested).size).toBeGreaterThan(1);
        t.deps.run = run;
        t.deps.now = () => new Date(Date.parse(NOW) + 15 * 60000);
        t.out.length = 0;
        recycle(t.deps, current(t.deps.paths));
        expect(text(t.out)).toContain('issue 4100: claude/');
        expect(runs(t.calls)).toHaveLength(1);
        expect(runs(t.calls)[0]).toContain(requested[0]);
        t.listed.push({
          id: NEW,
          name: 'builder',
          status: 'running',
          labels: { team: PROJECT.team, role: 'backend-a', task: '4100' },
          provider: flag(runs(t.calls)[0]!, '--provider'),
          createdAt: t.deps.now().toISOString(),
        });
        t.deps.now = () => new Date(Date.parse(NOW) + 20 * 60000);
        t.out.length = 0;
        recycle(t.deps, current(t.deps.paths));
        expect(text(t.out)).toContain('issue 4101: codex/');
      } finally {
        restore();
      }
    },
  );

  test('dispatches a new task into a builder runner worktree with its handover mirrored there', () => {
    const t = setup({ events: [ready(4100)] });
    const inner = createPaseoRuntime(t.deps.run);
    writeInstallationSettings(t.home, {
      runtime: 'standalone',
      hosts: [
        {
          name: 'build',
          ssh: 'build',
          roles: ['builder'],
          providers: ['claude', 'codex'],
          maxTurns: 12,
        },
      ],
    });
    writeFileSync(
      join(t.home, 'runtime-roles.json'),
      JSON.stringify({ version: 1, maxTurns: 1, roles: {} }),
    );
    const create = vi.fn<typeof inner.workspace.create>(() => ({
      id: NEW_WORKSPACE,
      cwd: '/runner/worktrees/assigned',
      host: 'build',
    }));
    const start = vi.fn<typeof inner.start>(() => ({ id: NEW }));
    t.deps.runtime = {
      ...inner,
      kind: 'standalone',
      start,
      paths: () => ({
        file: (path) => '/runner/shared' + path,
        scratch: '/runner/scratch',
      }),
      workspace: { ...inner.workspace, create },
    };
    recycle(t.deps, t.state);
    expect(create.mock.calls[0]?.[0], t.out.join('\n')).toMatchObject({
      host: 'build',
      isolation: 'worktree',
      base: 'origin/main',
    });
    expect(start.mock.calls[0]?.[0]).toMatchObject({
      host: 'build',
      role: 'backend-a',
      workspace: NEW_WORKSPACE,
      labels: { task: '4100' },
      prompt: expect.stringContaining('/runner/shared'),
    });
  });

  test('a builder taking a released issue starts from the pushed branch', () => {
    const branch = 'backend-a/issue-4100';
    const t = setup({ events: [ready(4100, { released_claim: OLD_WRITER })] });
    const inner = createPaseoRuntime(t.deps.run);
    const create = vi.fn<typeof inner.workspace.create>(() => ({
      id: NEW_WORKSPACE,
      cwd: t.newTree,
    }));
    const old = {
      id: OLD,
      status: 'closed',
      host: 'lost',
      labels: { team: TASK_PROJECT.team, role: 'backend-a', task: '4100' },
      released: {
        branch,
        head: 'a'.repeat(40),
        at: NOW,
        reason: 'lost runner',
        acceptedLoss: false,
      },
    };
    t.deps.runtime = {
      ...inner,
      kind: 'standalone',
      list: (scope) => (scope?.includeArchived ? [old] : inner.list(scope)),
      workspace: { ...inner.workspace, create },
    };
    recycle(t.deps, t.state);
    expect(create.mock.calls[0]?.[0], t.out.join('\n')).toMatchObject({
      isolation: 'worktree',
      branch,
      base: 'origin/' + branch,
    });
  });

  test('a closed lead missing on the fresh seat check blocks the start', () => {
    const t = setup({ events: [ready(4100)] });
    t.listed[0]!.status = 'closed';
    appendLines(t.deps.paths, t.lines);
    const run = t.deps.run;
    let reads = 0;
    t.deps.run = (cmd, args, opts) => {
      if (
        cmd === 'paseo' &&
        args[0] === 'ls' &&
        !args.includes('--global') &&
        ++reads === 2
      )
        t.listed.length = 0;
      return run(cmd, args, opts);
    };
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain('fresh session listing');
    expect(runs(t.calls)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
  });

  test('a closed lead allows a ready issue to start without archiving', () => {
    const t = setup({
      events: [ready(4100)],
      sessions: [{ id: OLD, role: 'platform', status: 'closed' }],
    });
    t.listed[0]!.status = 'closed';
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    expect(runs(t.calls), text(t.out)).toHaveLength(1);
    expect(archives(t.calls)).toEqual([]);
  });

  test.each([
    'empty',
    'missing lead',
    'missing lead with live builder',
    'archived lead',
    'failed',
  ])('refuses a %s listing', (kind) => {
    const t = setup({ events: [ready(4100)] });
    if (kind === 'archived lead')
      Object.assign(t.listed[0]!, { status: 'closed', archivedAt: NOW });
    else t.listed.length = 0;
    if (kind.startsWith('missing lead'))
      t.listed.push({
        id: OLD,
        name: 'builder',
        status: kind.endsWith('live builder') ? 'running' : 'closed',
        labels: { team: PROJECT.team, role: 'backend-a' },
      });
    const run = t.deps.run;
    if (kind === 'failed')
      t.deps.run = (cmd, args, opts) =>
        cmd === 'paseo' && args[0] === 'ls'
          ? { code: 1, stdout: '', stderr: 'down' }
          : run(cmd, args, opts);
    expect(recycle(t.deps, t.state)).toBe('refused');
    expect(text(t.out)).toContain('DOUBT:');
    expect(runs(t.calls)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
  });

  test('active routing launches and charges the selected account, and can defer a start', () => {
    const restore = activeOutcomes({
      claude: { ceilingPct: 0 },
      antigravity: { ceilingPct: 0 },
    });
    try {
      const debit = vi.spyOn(Router.prototype, 'started');
      const t = setup({ events: [ready(4100)] });
      t.deps.routes = ROUTES;
      weeklyBudget(t.home, 40, 40);
      recycle(t.deps, t.state);
      const selected = ROUTES['backend-a']!.find(
        (entry) => entry.provider === 'codex',
      )!;
      expect(runs(t.calls).map((call) => flag(call, '--provider'))).toEqual([
        'codex/' + selected.model,
      ]);
      expect(debit).toHaveBeenCalledWith(
        'backend-a',
        expect.objectContaining({ entry: selected, account: 'codex' }),
        'collector:recycle',
      );
      expect(
        current(t.deps.paths).subjects['route:backend-a']?.fields.account,
      ).toBe('codex');
      debit.mockClear();
      const blocked = setup({ events: [ready(4100)] });
      recycle(blocked.deps, blocked.state);
      expect(debit).not.toHaveBeenCalled();
      expect(runs(blocked.calls)).toHaveLength(0);
      expect(text(blocked.out)).toContain('within ceilings');
      expect(
        current(blocked.deps.paths).subjects['route:backend-a'],
      ).toBeUndefined();
    } finally {
      restore();
    }
  });

  test('active routing launches the role default and defers a limited first choice', () => {
    const restore = activeOutcomes({});
    try {
      const t = setup({ events: [ready(4100)] });
      // No backend-a route, but the reviewed default mode is still listed.
      t.deps.routes = { 'backend-b': [SONNET] };
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toHaveLength(1);
      expect(text(t.out)).not.toContain('within ceilings');
      const unreviewed = setup({ events: [ready(4100)] });
      unreviewed.deps.routes = {};
      recycle(unreviewed.deps, unreviewed.state);
      expect(runs(unreviewed.calls)).toHaveLength(0);
      expect(text(unreviewed.out)).toContain(
        'provider is not in the reviewed list',
      );
      const limited = setup({ events: [ready(4100)] });
      const pick = Router.prototype.builderRoute;
      vi.spyOn(Router.prototype, 'builderRoute').mockImplementation(function (
        this: Router,
        role,
        margin,
      ) {
        const route = pick.call(this, role, margin);
        return route?.entry ? { ...route, room: false } : route;
      });
      recycle(limited.deps, limited.state);
      expect(runs(limited.calls)).toHaveLength(0);
      expect(text(limited.out)).toContain('limited route');
    } finally {
      restore();
    }
  });

  test.each([true, false])(
    'only local linked pull paths narrow evidence (foreign %s)',
    (foreign) => {
      const t = setup({
        events: [
          ready(4100),
          {
            subject: 'pr:900',
            state: 'closed',
            fields: {
              fixedIssues: [4100],
              foreign_head: foreign,
              routingPaths: ['api'],
            },
          },
        ],
      });
      recycle(t.deps, t.state);
      expect(text(t.out)).toContain(
        foreign ? 'paths unknown' : 'matching paths',
      );
    },
  );

  test('back-to-back suites yield one tick to held builders, with no overlapping starts', () => {
    const t = setup({
      events: [ready(4100, { train_priority: true }), ...backlog.slice(1)],
      maxBuilderSessions: 3,
    });
    t.deps.routes = ROUTES;
    weeklyBudget(t.home, 43.2, 43.2);
    const home = t.deps.paths.root;
    const end = suiteGate(home, t.deps.now)!;
    try {
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toHaveLength(0);
      expect(
        builderWaitLine(home, home, new Date(Date.parse(NOW) + 60_000)),
      ).toContain('issue:4100 (60s)');
      recycle({ ...t.deps, retryBuilders: true }, t.state);
      expect(runs(t.calls)).toHaveLength(0);
    } finally {
      end();
    }
    expect(suiteGate(home, t.deps.now)).toBeNull();
    expect(
      ensureScratchRoot(t.deps.scratch, {
        uid: process.getuid!(),
        home: homedir(),
      }),
    ).toEqual({ root: t.deps.scratch });
    const next = reserveContract(t.deps.scratch, 'queue');
    try {
      recycle({ ...t.deps, retryBuilders: true }, t.state);
      const count = runs(t.calls).length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(3);
      expect(builderWaits(home, home)).toEqual([]);
      recycle({ ...t.deps, retryBuilders: true }, t.state);
      expect(runs(t.calls)).toHaveLength(count);
    } finally {
      next();
    }
    const launch = startGate(home)!;
    try {
      expect(suiteGate(home, t.deps.now)).toBeNull();
    } finally {
      launch();
    }
    suiteGate(home, t.deps.now)!();
  });

  test('priority gets the gap before 15 minutes even when the due lane never took a turn', () => {
    const t = setup({ events: [ready(4100, { train_priority: true })] });
    t.deps.routes = ROUTES;
    weeklyBudget(t.home, 43.2, 43.2);
    expect(
      ensureScratchRoot(t.deps.scratch, {
        uid: process.getuid!(),
        home: homedir(),
      }),
    ).toEqual({ root: t.deps.scratch });
    const release = reserveContract(t.deps.scratch, 'pulls');
    try {
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toHaveLength(0);
      const at = (minutes: number) => () =>
        new Date(Date.parse(NOW) + minutes * 60_000);
      recycle({ ...t.deps, now: at(10) }, t.state);
      expect(builderWaitLine(t.home, t.home, at(14)())).toContain(
        'issue:4100 (840s)',
      );
      expect(suiteGate(t.home, at(14))).toBeNull();
      recycle({ ...t.deps, retryBuilders: true, now: at(14) }, t.state);
      expect(runs(t.calls)).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('a handoff counts a listed builder against the live provider share', () => {
    reserveGemini();
    const restore = activeOutcomes(halves);
    try {
      const t = setup({
        events: backlog,
        startsPerTick: 1,
        sessions: [
          {
            id: 'aaaaaaaa-1111-4222-8333-000000000000',
            role: 'backend-a',
            task: '4100',
            status: 'running',
            provider: 'claude/claude-sonnet-5-5',
          },
        ],
      });
      t.deps.routes = ROUTES;
      weeklyBudget(t.home, 40, 65);
      const end = suiteGate(t.home, t.deps.now)!;
      try {
        recycle(t.deps, t.state);
        expect(builderWaits(t.home, t.home)).toHaveLength(1);
      } finally {
        end();
      }
      t.out.length = 0;
      recycle({ ...t.deps, retryBuilders: true }, t.state);
      expect(text(t.out)).toContain('issue 4101: codex/');
      expect(runs(t.calls)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('a new slot inherits the priority clock and can use the gap after a missed handoff', () => {
    const t = setup({ events: [ready(4100, { train_priority: true })] });
    t.deps.routes = ROUTES;
    weeklyBudget(t.home, 43.2, 43.2);
    const since = Date.parse(NOW);
    const late = since + 14 * 60_000;
    saveWaits(
      t.home,
      t.home,
      [{ role: 'backend-z', issue: '4100', urgent: true, since }],
      since,
    );
    expect(
      ensureScratchRoot(t.deps.scratch, {
        uid: process.getuid!(),
        home: homedir(),
      }),
    ).toEqual({ root: t.deps.scratch });
    const release = reserveContract(t.deps.scratch, 'queue');
    try {
      recycle({ ...t.deps, now: () => new Date(late) }, t.state);
      expect(runs(t.calls)).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('a handoff rechecks account room before retrying the one held offer', () => {
    reserveGemini();
    const t = setup({ events: backlog });
    t.deps.routes = ROUTES;
    weeklyBudget(t.home, 43.2, 43.2);
    const end = suiteGate(t.home, t.deps.now)!;
    try {
      recycle({ ...t.deps, startsPerTick: 1 }, t.state);
      expect(builderWaits(t.home, t.home)).toHaveLength(1);
    } finally {
      end();
    }
    weeklyBudget(t.home, 100, 100);
    recycle({ ...t.deps, retryBuilders: true }, t.state);
    expect(runs(t.calls)).toHaveLength(0);
    expect(text(t.out)).toContain('no account has room');
    expect(builderWaits(t.home, t.home)).toEqual([]);
  });

  test('a due contract run defers even the first builder until the turn ends', () => {
    const t = setup({ events: backlog, maxBuilderSessions: 3 });
    t.deps.routes = ROUTES;
    weeklyBudget(t.home, 43.2, 43.2);
    expect(
      ensureScratchRoot(t.deps.scratch, {
        uid: process.getuid!(),
        home: homedir(),
      }),
    ).toEqual({ root: t.deps.scratch });
    const release = reserveContract(t.deps.scratch, 'queue');
    try {
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toHaveLength(0);
      expect(text(t.out)).toContain('a contract run has priority');
    } finally {
      release();
    }
    recycle(t.deps, t.state);
    expect(runs(t.calls).length).toBeGreaterThan(0);
  });

  test('host pressure admits one builder and falling load restores the configured ceiling', () => {
    const load = vi.mocked(hostReadings);
    load.mockReturnValue({ cpu: 200, memory: 50, free: 50 });
    const run = () => {
      const t = setup({ events: backlog, maxBuilderSessions: 3 });
      t.deps.routes = ROUTES;
      weeklyBudget(t.home, 43.2, 43.2);
      recycle(t.deps, t.state);
      return t;
    };
    const held = run();
    expect(runs(held.calls)).toHaveLength(1);
    expect(text(held.out)).toContain('CPU load');
    load.mockReturnValue({ cpu: 0, memory: 50, free: 50 });
    expect(runs(run().calls)).toHaveLength(3);
  });

  test('live builders launched on the preceding tick debit their account so the next tick balances onto another account', () => {
    reserveGemini();
    const first = setup({ events: backlog, maxBuilderSessions: 3 });
    first.deps.routes = ROUTES;
    weeklyBudget(first.home, 43.2, 43.2);
    recycle(first.deps, first.state);
    const launched = runs(first.calls);
    expect(launched.map((call) => flag(call, '--provider'))).toEqual(
      Array.from({ length: 3 }, () => 'claude/claude-opus-5-6'),
    );

    const second = setup({
      events: backlog,
      maxBuilderSessions: 6,
      sessions: launched.map((call, i) => ({
        id: `aaaaaaaa-1111-4222-8333-${String(i).padStart(12, '0')}`,
        role: call.find((arg) => arg.startsWith('role='))!.slice(5),
        task: String(4100 + i),
        provider: flag(call, '--provider'),
        status: 'running',
      })),
    });
    second.deps.routes = ROUTES;
    second.deps.now = () => new Date(Date.parse(NOW) + 5 * 60_000);
    // The next provider poll has yet to see any quota use by those launches;
    // reserving them on Claude shifts the next tick's starts to Codex.
    weeklyBudget(second.home, 43.2, 43.2);
    recycle(second.deps, second.state);
    expect(runs(second.calls).map((call) => flag(call, '--provider'))).toEqual(
      Array.from({ length: 3 }, () => 'codex/gpt-6.2-sol'),
    );
  });

  test('standing seats and foreign teams do not reserve builder headroom, while a per-review session does', () => {
    reserveGemini();
    const reviewerId = 'bbbbbbbb-1111-4222-8333-000000000001';
    const securityId = 'bbbbbbbb-1111-4222-8333-000000000002';
    const foreignId = 'bbbbbbbb-1111-4222-8333-000000000003';
    const perReviewId = 'bbbbbbbb-1111-4222-8333-000000000004';
    const ignored = [
      {
        id: reviewerId,
        role: 'reviewer',
        provider: 'claude/claude-opus-5-6',
        status: 'idle',
      },
      {
        id: securityId,
        role: 'security',
        provider: 'claude/claude-opus-5-6',
        status: 'idle',
      },
      {
        id: foreignId,
        team: 'elsewhere',
        role: 'backend-a',
        provider: 'claude/claude-opus-5-6',
        status: 'running',
      },
    ];
    const rows = { reviewer: reviewerId, security: securityId };
    const withoutReview = setup({
      events: backlog,
      maxBuilderSessions: 3,
      rows,
      sessions: ignored,
    });
    withoutReview.deps.routes = ROUTES;
    weeklyBudget(withoutReview.home, 43.2, 43.2);
    recycle(withoutReview.deps, withoutReview.state);
    expect(
      runs(withoutReview.calls).map((call) => flag(call, '--provider')),
    ).toEqual(Array.from({ length: 3 }, () => 'claude/claude-opus-5-6'));

    const withReview = setup({
      events: backlog,
      maxBuilderSessions: 3,
      rows,
      sessions: [
        ...ignored,
        {
          id: perReviewId,
          role: 'reviewer',
          review: '11111111-1111-4111-8111-111111111111',
          provider: 'claude/claude-opus-5-6',
          status: 'running',
        },
      ],
    });
    withReview.deps.routes = ROUTES;
    weeklyBudget(withReview.home, 43.2, 43.2);
    recycle(withReview.deps, withReview.state);
    expect(
      runs(withReview.calls).map((call) => flag(call, '--provider')),
    ).toEqual([
      'claude/claude-opus-5-6',
      'claude/claude-opus-5-6',
      'codex/gpt-6.2-sol',
    ]);
  });

  test.each([
    { at: NOW, stopped: true },
    { at: endsAt, stopped: false },
  ])('starts on Codex when Claude is unavailable at $at', ({ at, stopped }) => {
    capacity();
    const t = setup({ events: backlog, maxBuilderSessions: 5 });
    t.deps.routes = ROUTES;
    t.deps.now = () => new Date(at);
    if (stopped) t.deps.seenLimits = () => [quotaStop('claude')];
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls).map((call) => flag(call, '--provider'))).toEqual(
      Array.from({ length: 5 }, () => 'codex/gpt-6.2-sol'),
    );
  });

  test('running builders stay in place when every eligible account is at 100% current usage', () => {
    reserveGemini();
    const sessions = BUILDERS.slice(1, 8).map((role, i) => ({
      role,
      id: `aaaaaaaa-1111-4222-8333-${String(i).padStart(12, '0')}`,
      status: 'running',
      task: String(4090 - i),
      provider: 'claude/claude-opus-5-6',
    }));
    const t = setup({ events: backlog, sessions });
    delete t.deps.maxBuilderSessions;
    t.deps.routes = ROUTES;
    weeklyBudget(t.home, 100, 100);
    recycle(t.deps, t.state);
    expect(text(t.out)).toContain(
      'not started: backend-a: no account has room',
    );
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

describe('a priority issue dispatch skips (issue 505)', () => {
  const at = (ms: number) => new Date(Date.parse(NOW) + ms);
  const raised = (t: ReturnType<typeof setup>, now: Date) =>
    escalationLines(t.deps.paths, now);
  /** The escalation keys raised after the issue was skipped for 15 minutes. */
  const keysAfter = (t: ReturnType<typeof setup>) => {
    raisePrioritySkips(t.deps.paths, t.state, at(0));
    raisePrioritySkips(t.deps.paths, t.state, at(PRIORITY_SKIP_MS));
    return raised(t, at(PRIORITY_SKIP_MS)).lines;
  };
  const ownedPull: Event = {
    subject: 'pr:900',
    state: 'draft',
    by: 'collector:github',
    fields: {
      refs: ['issue:4200'],
      branch: 'backend-a/issue-4200-20261214-0916',
      owner: OLD,
      owner_role: 'backend-a',
    },
  };
  /** A desk field on issue 4200, as the desk collector writes it. */
  const desk = (fields: Record<string, unknown>): Event => ({
    subject: 'issue:4200',
    by: 'collector:desk-issues',
    fields,
  });

  test('reaches the lead once it has been skipped for 15 minutes, naming why', () => {
    const t = setup({
      events: [ready(4200, { task_role: null, main_red: true })],
    });
    expect(raisePrioritySkips(t.deps.paths, t.state, at(0))).toEqual([]);
    expect(
      raisePrioritySkips(t.deps.paths, t.state, at(PRIORITY_SKIP_MS - 60_000)),
    ).toEqual([]);
    expect(raised(t, at(PRIORITY_SKIP_MS - 60_000)).lines).toEqual([]);
    expect(
      raisePrioritySkips(t.deps.paths, t.state, at(PRIORITY_SKIP_MS)),
    ).toEqual(['4200']);
    const { lines, texts } = raised(t, at(PRIORITY_SKIP_MS));
    expect(lines).toEqual([
      'ACTION escalate esc:priority-issue:4200:no-role raised 0',
    ]);
    expect(texts.get('esc:priority-issue:4200:no-role')).toBe(
      'priority issue #4200 (main-red) is not dispatched, it has no builder role label, for 15 min, tried: dispatch starts a priority issue whatever its wave, and every other gate still applies, decide: add a builder role label or close it',
    );
  });

  test('a new cause starts its own clock and its own key', () => {
    const t = setup({
      events: [ready(4200, { task_role: null, train_priority: true })],
    });
    raisePrioritySkips(t.deps.paths, t.state, at(0));
    expect(
      raisePrioritySkips(t.deps.paths, t.state, at(PRIORITY_SKIP_MS)),
    ).toEqual(['4200']);
    const relabelled = setup({
      events: [
        ready(4200, { train_priority: true, waiting_for_issues: ['4300'] }),
      ],
    });
    const later = (minutes: number) => at(PRIORITY_SKIP_MS + minutes * 60_000);
    expect(
      raisePrioritySkips(t.deps.paths, relabelled.state, later(1)),
    ).toEqual([]);
    expect(
      raisePrioritySkips(t.deps.paths, relabelled.state, later(15)),
    ).toEqual([]);
    expect(
      raisePrioritySkips(t.deps.paths, relabelled.state, later(16)),
    ).toEqual(['4200']);
    expect(raised(t, later(16)).lines).toContain(
      'ACTION escalate esc:priority-issue:4200:waits raised 0',
    );
  });

  test.each<[string, Event[]]>([
    [
      'an ordinary issue with no role label',
      [ready(4200, { task_role: null })],
    ],
    [
      'a claimed priority issue',
      [
        ready(4200, {
          main_red: true,
          task_role: null,
          claimed_by: 'backend-a:3c7d9fd3',
          claim_until: '2026-12-10T12:00:00Z',
        }),
      ],
    ],
    [
      'a priority issue an open pull request names',
      [ready(4200, { main_red: true, task_role: null }), ownedPull],
    ],
    [
      'a blocked priority issue',
      [ready(4200, { main_red: true, task_role: null, blocked_label: true })],
    ],
    [
      'a deferred priority issue',
      [
        ready(4200, {
          main_red: true,
          task_role: null,
          deferred_label: 'later',
        }),
      ],
    ],
    [
      'a priority issue on a desk hold label',
      [
        ready(4200, { main_red: true, task_role: null }),
        desk({ desk_label_owned: true }),
      ],
    ],
    [
      'a priority issue handed to the lead',
      [
        ready(4200, { main_red: true, task_role: null }),
        desk({ desk_handoff: 'handed to the lead' }),
      ],
    ],
    [
      'a priority issue whose role no seat serves (the issue-no-seat notice)',
      [ready(4200, { main_red: true, task_role: 'nobody' })],
    ],
    [
      'a priority issue a builder waits on with its dependency wait',
      [
        ready(4200, {
          main_red: true,
          waiting_role: 'backend-a',
          waiting_on: 'issue:4300',
        }),
      ],
    ],
    ['a priority issue a slot can take', [ready(4200, { main_red: true })]],
  ])('leaves %s alone', (_, events) => {
    const t = setup({ events, cooldowns: [...BUILDERS] });
    raisePrioritySkips(t.deps.paths, t.state, at(0));
    expect(
      raisePrioritySkips(t.deps.paths, t.state, at(PRIORITY_SKIP_MS * 2)),
    ).toEqual([]);
  });

  test.each<[string, Event[]]>([
    ['role', [ready(4200, { main_red: true, task_role: 'reviewer' })]],
    ['backlog', [ready(4200, { main_red: true, backlog: false })]],
    [
      'bundle',
      [
        ready(4200, {
          main_red: true,
          bundle: true,
          bundle_total: 2,
          bundle_closed: 0,
          wave: 'alpha',
        }),
        ready(4202, { issue_parent: '4200', wave: 'alpha' }),
        ready(4201, {
          issue_parent: '4200',
          wave: 'alpha',
          claimed_by: 'backend-a:3c7d9fd3',
          claim_until: '2026-12-10T12:00:00Z',
        }),
      ],
    ],
    [
      'done',
      [
        ready(4200, { main_red: true }),
        {
          subject: 'pr:900',
          state: 'landed',
          by: 'collector:github',
          fields: { fixedIssues: [4200], landed_at: NOW },
        },
      ],
    ],
    ['depends', [ready(4200, { train_priority: true, depends_on: ['T9'] })]],
    [
      'waits',
      [ready(4200, { train_priority: true, waiting_for_issues: ['4300'] })],
    ],
  ])('names the %s cause', (cause, events) => {
    const t = setup({ events });
    expect(keysAfter(t)).toEqual([
      `ACTION escalate esc:priority-issue:4200:${cause} raised 0`,
    ]);
  });

  test('names a main health pause for a train-priority issue outside what still starts', () => {
    const t = setup({ events: [ready(4200, { train_priority: true })] });
    foldLines(t.state, [
      JSON.stringify({
        v: 1,
        ts: NOW,
        by: 'collector:main-health',
        op: 'note',
        subject: HEALTH_SUBJECT,
        note: 'paused',
        fields: { paused: true, pause_until: Date.parse(NOW) + 3_600_000 },
      }),
    ]);
    expect(keysAfter(t)).toEqual([
      'ACTION escalate esc:priority-issue:4200:paused raised 0',
    ]);
  });

  test('names an empty start wave list as the cause', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    const t = setup({ events: [ready(4200, { main_red: true })] });
    expect(keysAfter(t)).toEqual([
      'ACTION escalate esc:priority-issue:4200:waves raised 0',
    ]);
  });

  test('the recycle pass raises it, and a dry pass does not', () => {
    for (const mode of ['on', 'dry'] as const) {
      const t = setup({
        mode,
        events: [ready(4200, { task_role: null, main_red: true })],
      });
      writeFileSync(
        join(t.deps.paths.root, 'priority-skips.json'),
        JSON.stringify({
          '4200': {
            cause: 'no-role',
            since: at(-PRIORITY_SKIP_MS - 60_000).toISOString(),
          },
        }),
      );
      recycle(t.deps, t.state);
      expect(raised(t, at(0)).lines).toEqual(
        mode === 'on'
          ? ['ACTION escalate esc:priority-issue:4200:no-role raised 0']
          : [],
      );
    }
  });

  test('a failing check does not stop the pass: its sightings are written and it starts', () => {
    const t = setup({
      events: [ready(4100), ready(4200, { task_role: null, main_red: true })],
      unseen: true,
    });
    mkdirSync(join(t.deps.paths.root, 'priority-skips.json'));
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(text(t.out)).toMatch(/FAILED: priority skip check: /);
    expect(
      JSON.parse(
        readFileSync(join(t.deps.paths.root, 'recycle-seen.json'), 'utf8'),
      ),
    ).toHaveProperty('backend-a');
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
      ...OPEN_PULLS_READS,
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

  const openWork: Event = {
    subject: 'pr:4010',
    state: 'draft',
    by: 'collector:github',
    fields: {
      refs: ['issue:4099'],
      branch: 'backend-b/issue-4099-20261214-0916',
      owner: null,
      owner_role: 'backend-b',
    },
  };

  test.each([{ waves: [] }, { waves: ['factory'] }])(
    'an unowned pull request starts in a held wave (startWaves %j)',
    ({ waves }) => {
      vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue(waves);
      const t = setup({
        events: [ready(4099, { wave: 'alpha' }), openWork],
        sessions: [
          { id: OLD, role: 'backend-b', status: 'running', task: '4098' },
        ],
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
      const prompt = runs(t.calls)[0]!.find((arg) => arg.startsWith('You are'));
      expect(prompt).toContain('crewmill-task adopt pr:4010');
    },
  );

  test.each([
    [
      'a desk hold',
      [
        ready(4099),
        {
          by: 'collector:desk-issues',
          subject: 'issue:4099',
          fields: { desk_label_owned: true },
        },
      ],
      {},
    ],
    ['a blocked issue', [ready(4099, { blocked_label: true })], {}],
    ['a held pull request', [ready(4099)], { labels: ['hold'] }],
    ['a fork', [ready(4099)], { foreign_head: true }],
    ['a live owner', [ready(4099)], { owner: OLD }],
  ] as const)('paused starts still respect %s', (_, issues, pull) => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    const t = setup({
      events: [
        ...issues,
        { ...openWork, fields: { ...openWork.fields, ...pull } },
      ],
      sessions: [
        { id: OLD, role: 'backend-b', status: 'running', task: '4098' },
      ],
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(issueReads(t.calls)).toEqual([]);
  });

  test('an empty wave list reports only fresh work as held and explains takeovers', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    const t = setup({
      events: [ready(4100, { wave: 'factory' }), ready(4099), openWork],
    });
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
      'Task start wave hold: wave:factory (1). Takeovers of open pull requests still start.',
    );
  });

  test('an empty start wave list holds every fresh task', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    const t = setup({ events: [ready(4100, { wave: 'factory' })] });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(issueReads(t.calls)).toEqual([]);
    expect(runs(t.calls)).toEqual([]);
  });

  test.each([
    ['main-red', { main_red: true }],
    ['train-priority', { train_priority: true }],
  ])(
    'a %s issue starts whatever its wave, even with none (issue 505)',
    (_, priority) => {
      vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue(['factory']);
      const t = setup({
        events: [ready(4100, { wave: 'alpha' }), ready(4101, priority)],
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain('task=4101');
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
      ).toContain('Task start wave hold: wave:alpha (1)');
    },
  );

  test('an empty start wave list holds a main-red issue too', () => {
    vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
    const t = setup({ events: [ready(4100, { main_red: true })] });
    expect(recycle(t.deps, t.state)).toBe('idle');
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

  test.each([
    ['one pull request', 'pr:9804' as string | string[]],
    ['two pull requests', ['pr:9798', 'pr:9792']],
    ['a legacy single-string wait', 'issue:4072'],
  ])(
    'a released issue still waiting on %s is not started until the wait ends',
    (_, waitingOn) => {
      const t = setup({ events: [ready(4100)] });
      // A builder of the slot registered the wait and released the issue.
      Object.assign(t.state.subjects['issue:4100']!.fields, {
        waiting_on: waitingOn,
        waiting_role: 'backend-a',
      });
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toEqual([]);
      // When dependency-notices drops the refs that landed, the rest still hold it.
      if (Array.isArray(waitingOn)) {
        const narrowed = setup({ events: [ready(4100)] });
        Object.assign(narrowed.state.subjects['issue:4100']!.fields, {
          waiting_on: waitingOn[1],
          waiting_role: 'backend-a',
        });
        recycle(narrowed.deps, narrowed.state);
        expect(runs(narrowed.calls)).toEqual([]);
      }
      // Once dependency-notices ends the wait, the same issue starts.
      const ended = setup({ events: [ready(4100)] });
      recycle(ended.deps, ended.state);
      expect(runs(ended.calls)).toHaveLength(1);
    },
  );

  test('a ready issue and a slot with no session: one fresh session for it, in its own worktree', () => {
    const t = setup({ events: [ready(4100)] });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(issueReads(t.calls)).toEqual([
      ['gh', 'api', `repos/${PRODUCT_REPO}/issues/4100`],
      ...OPEN_PULLS_READS,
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
    'a new task at %s routes around 100%% usage only until reset',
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
                    usedPct: 100,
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
      ...OPEN_PULLS_READS,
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
      // The claim reads the open pull requests (issue 4987): none.
      runner: (command) => ({
        code: 0,
        stdout: JSON.stringify(
          command === 'gh'
            ? []
            : [
                {
                  id: NEW,
                  labels: {
                    team: TASK_PROJECT.team,
                    role: 'backend-a',
                    task: '4100',
                  },
                },
              ],
        ),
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
    const t = setup({ events: [ready(4099), openWork] });
    appendLines(t.deps.paths, t.lines);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    const prompt = runs(t.calls)[0]!.find((arg) => arg.startsWith('You are'))!;
    expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
    expect(prompt).toContain('Claim it first with `crewmill-task claim 4099`.');
    expect(prompt).toContain('run `crewmill-task adopt pr:4010`');
  });

  test('an urgent issue whose pull request no session owns takes the one free start before a fresh urgent issue, whatever its wave', () => {
    const t = setup({
      events: [
        // A fresh train-priority issue in an early wave.
        ready(4100, { train_priority: true, wave: '2a' }),
        // A train-priority issue in an unlisted wave whose pull request lost
        // its owner hours ago: work already under way.
        ready(4099, { train_priority: true, wave: 'zz' }),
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
      startsPerTick: 1,
    });
    appendLines(t.deps.paths, t.lines);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
  });

  test("the lead's adopt request for a free slot starts that slot on the issue, and no other slot takes it", () => {
    const unowned: Event = {
      subject: 'pr:4010',
      state: 'draft',
      by: 'collector:github',
      fields: {
        refs: ['issue:4099'],
        branch: 'backend-b/issue-4099-20261214-0916',
        owner: null,
        owner_role: 'backend-b',
      },
    };
    const request = (slot: string): Event => ({
      subject: 'issue:4099',
      by: 'lead:b1b75648',
      ts: NOW,
      fields: { adopt_request: { pr: 4010, slot, at: NOW } },
    });
    // A request its slot cannot honour this pass (a second slot with no first
    // session beside it) keeps the issue from nobody: the first free slot
    // takes it as usual.
    {
      const t = setup({
        events: [ready(4099), unowned, request('backend-c-2')],
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain('role=backend-a');
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
    }
    for (const slot of ['backend-c', 'frontend-a']) {
      const t = setup({
        events: [ready(4099), unowned, request(slot)],
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`role=${slot}`);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
    }
  });

  const recoveryPr: Event = {
    subject: 'pr:4010',
    state: 'draft',
    by: 'collector:github',
    ts: NOW,
    sha: HEAD,
    fields: {
      refs: ['issue:4100'],
      branch: 'backend-a/issue-4100-20261214-0916',
      owner: OLD,
      owner_role: 'backend-a',
      labels: ['dequeued'],
    },
  };
  const dequeueEvidence = {
    queued_at: '2026-12-10T09:00:00Z',
    left_at: '2026-12-10T09:45:00Z',
  };
  const queueHistory = (pr: Event): Event[] => [
    { ...pr, ts: '2026-12-10T08:00:00Z', fields: { ...pr.fields, labels: [] } },
    {
      subject: pr.subject,
      by: 'collector:github',
      ts: '2026-12-10T09:10:00Z',
      fields: { labels: ['queued'] },
    },
    pr,
  ];
  const recoveryEvents = [
    ready(4099, { rank: 2 }),
    ready(4100, { rank: 2, claimed_by: OLD_WRITER }),
    ...queueHistory(recoveryPr),
  ];
  const recoveryPull = {
    number: 4010,
    branch: 'backend-a/issue-4100-20261214-0916',
    owner: OLD,
    ownerRole: 'backend-a',
    labels: ['dequeued'],
  };

  test.each([true, false])(
    'starts an orphaned dequeue before earlier same-rank issues (first sighting=%s)',
    (unseen) => {
      const t = setup({
        events: recoveryEvents,
        dequeueEvidence,
        pulls: [recoveryPull],
        unseen,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(
        current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
      ).toBeUndefined();
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4100`);
      const prompt = runs(t.calls)[0]!.find((arg) =>
        arg.startsWith('You are'),
      )!;
      expect(prompt).toContain('First run `crewmill-task adopt pr:4010`');
      expect(prompt).toContain('Mergify dequeued');
      expect(prompt).toContain(HEAD);
      expect(prompt).not.toContain('Open builder drafts');
    },
  );

  test.each([
    ['closed', '4100'],
    ['closed', undefined],
    ['closed', '4099'],
    ['stopped', '4100'],
    ['stopped', undefined],
    ['stopped', '4099'],
  ] as const)(
    'starts a fresh session instead of waking the %s owner of a dequeued pull request (task label=%s)',
    (status, task) => {
      const t = setup({
        events: recoveryEvents,
        dequeueEvidence,
        pulls: [recoveryPull],
        sessions: [{ id: OLD, role: 'backend-a', task, status }],
        rows: { 'backend-a': OLD },
        aliveProcess: false,
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(
        current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
      ).toBeUndefined();
      expect(archives(t.calls)).toContainEqual(['paseo', 'archive', OLD]);
      expect(
        t.calls.some((call) => call[1] === 'send' && call[2] === OLD),
      ).toBe(false);
      expect(runs(t.calls)).toHaveLength(1);
      const prompt = runs(t.calls)[0]!.find((arg) =>
        arg.startsWith('You are'),
      )!;
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4100`);
      expect(prompt).toContain('First run `crewmill-task adopt pr:4010`');
      expect(prompt).toContain('Mergify dequeued');
      expect(prompt).toContain(HEAD);
      expect(t.calls).not.toContainEqual([
        'paseo',
        'workspace',
        'archive',
        OLD_WORKSPACE,
      ]);
      expect(t.calls.indexOf(archives(t.calls)[0]!)).toBeLessThan(
        t.calls.indexOf(runs(t.calls)[0]!),
      );
    },
  );

  test('does not recover a dequeued pull request whose owner is live', () => {
    const t = setup({
      events: recoveryEvents,
      dequeueEvidence,
      pulls: [recoveryPull],
      sessions: [
        { id: OLD, role: 'backend-a', task: '4100', status: 'running' },
      ],
      rows: { 'backend-a': OLD },
      startsPerTick: 1,
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    expect(
      current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
    ).toBe(OLD_WRITER);
    expect(
      current(t.deps.paths).subjects['pr:4010']!.fields.pr_recovery,
    ).toBeUndefined();
    expect(
      runs(t.calls).every(
        (call) => !call.includes(`${PRODUCT.labels.taskSession}=4100`),
      ),
    ).toBe(true);
  });

  test.each(['closed', 'stopped'])(
    'a safely archived %s recovery predecessor frees its task even if the PR owner marker was already cleared',
    (status) => {
      const recovery = {
        repo: PRODUCT_REPO,
        number: 4010,
        head: HEAD,
        owner: OLD,
        notice: { kind: 'dequeue' },
      };
      const t = setup({
        events: [
          ready(4099, { rank: 2 }),
          ready(4100, { rank: 2 }),
          { ...recoveryPr, fields: { ...recoveryPr.fields, owner: null } },
          ...['issue:4100', 'pr:4010'].map((subject) => ({
            subject,
            by: 'collector:recycle',
            fields: { pr_recovery: recovery },
          })),
        ],
        pulls: [{ ...recoveryPull, owner: '' }],
        sessions: [{ id: OLD, role: 'backend-a', task: '4100', status }],
        rows: { 'backend-a': OLD },
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state), text(t.out)).toBe('done');
      expect(archives(t.calls)).toContainEqual(['paseo', 'archive', OLD]);
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4100`);
      expect(
        runs(t.calls)[0]!.find((arg) => arg.startsWith('You are')),
      ).toContain('First run `crewmill-task adopt pr:4010`');
      expect(t.calls).not.toContainEqual([
        'paseo',
        'workspace',
        'archive',
        OLD_WORKSPACE,
      ]);
    },
  );

  test('keeps the claim of another live session when the pull request owner is gone', () => {
    const t = setup({
      events: recoveryEvents.map((event) =>
        event.subject === 'issue:4100'
          ? ready(4100, { rank: 2, claimed_by: `backend-b:${NEW.slice(0, 8)}` })
          : event,
      ),
      dequeueEvidence,
      pulls: [recoveryPull],
      sessions: [
        { id: NEW, role: 'backend-b', task: '4100', status: 'running' },
      ],
      rows: { 'backend-b': NEW },
      startsPerTick: 1,
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    expect(
      current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
    ).toBe(`backend-b:${NEW.slice(0, 8)}`);
    expect(
      runs(t.calls).every(
        (call) => !call.includes(`${PRODUCT.labels.taskSession}=4100`),
      ),
    ).toBe(true);
  });

  test('a dequeued ownerless pull request with no issue sends one ACTION instead of starting a seat', () => {
    const t = setup({
      events: queueHistory({
        ...recoveryPr,
        fields: {
          ...recoveryPr.fields,
          refs: [],
          branch: 'backend-a/no-issue',
        },
      }),
      dequeueEvidence,
      pulls: [{ ...recoveryPull, branch: 'backend-a/no-issue' }],
      unseen: true,
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    recycle(t.deps, current(t.deps.paths));
    const actions = t.calls.filter(
      (call) =>
        call[0] === 'paseo' &&
        call[1] === 'send' &&
        call[2] === LEAD &&
        call.some((arg) => arg.includes('ACTION unowned-pr')),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]!.join(' ')).toContain(`${PRODUCT_REPO}#4010 at ${HEAD}`);
    expect(runs(t.calls)).toEqual([]);
  });

  test.each([
    ['closed', true],
    ['closed', false],
    ['stopped', true],
    ['stopped', false],
  ] as const)(
    'a %s predecessor with running local work retains its reservation across free slots (task label=%s)',
    (status, labelled) => {
      const t = setup({
        events: recoveryEvents,
        dequeueEvidence,
        pulls: [recoveryPull],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            ...(labelled ? { task: '4100' } : {}),
            status,
          },
        ],
        rows: { 'backend-a': OLD },
        aliveProcess: true,
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(
        current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
      ).toBeUndefined();
      expect(archives(t.calls)).toEqual([]);
      expect(
        runs(t.calls).every(
          (call) => !call.includes(`${PRODUCT.labels.taskSession}=4100`),
        ),
      ).toBe(true);
    },
  );

  test.each(['closed', 'stopped'])(
    'a %s recovered predecessor with a pending heartbeat keeps its issue reserved',
    (status) => {
      const t = setup({
        events: [
          ...recoveryEvents,
          {
            subject: 'agent:backend-a',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: OLD, status, heartbeats: 1 },
          },
        ],
        dequeueEvidence,
        pulls: [recoveryPull],
        sessions: [
          {
            id: OLD,
            role: 'backend-a',
            status,
            created: '2026-12-10T06:00:00Z',
          },
        ],
        rows: { 'backend-a': OLD },
        aliveProcess: false,
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(
        current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
      ).toBeUndefined();
      expect(archives(t.calls)).toEqual([]);
      expect(
        t.calls.some((call) => call[1] === 'send' && call[2] === OLD),
      ).toBe(false);
      expect(
        runs(t.calls).every(
          (call) => !call.includes(`${PRODUCT.labels.taskSession}=4100`),
        ),
      ).toBe(true);
      expect(text(t.out)).toContain('it has 1 pending heartbeats');
    },
  );

  test.each([
    ['revert window', 'factory PR #83 landed under 15 minutes ago'],
    ['unreadable processes', 'the process list could not be read'],
    [
      'changed open pull list',
      'its recovered pull request could not be confirmed in the open pull list',
    ],
    ['revival', 'status is running again'],
    ['updated before archive', 'the session changed before archiving'],
  ])(
    'a stopped recovered predecessor remains reserved with %s',
    (guard, why) => {
      const t = setup({
        events: recoveryEvents,
        dequeueEvidence,
        pulls: [recoveryPull],
        sessions: [{ id: OLD, role: 'backend-a', status: 'stopped' }],
        rows: { 'backend-a': OLD },
        aliveProcess: false,
        unseen: true,
        startsPerTick: 1,
      });
      if (guard === 'revert window')
        writeFileSync(
          join(t.deps.paths.root, 'factory-merge.json'),
          JSON.stringify({
            followups: {
              [FACTORY.repo]: {
                83: {
                  landing: {
                    owner: OLD,
                    at: Date.parse('2026-12-10T09:45:01Z'),
                  },
                },
              },
            },
          }),
        );
      const run = t.deps.run;
      let checkedWork = false;
      t.deps.run = (command, args, options) => {
        if (command === 'ps') {
          checkedWork = true;
          if (guard === 'unreadable processes')
            return { code: 1, stdout: '', stderr: 'unreadable' };
        }
        const response = run(command, args, options);
        if (
          guard === 'changed open pull list' &&
          command === 'gh' &&
          args[1] === `repos/${PRODUCT_REPO}/pulls?state=open&per_page=100`
        )
          return {
            ...response,
            stdout: JSON.stringify(
              (
                JSON.parse(response.stdout) as {
                  number: number;
                  head: object;
                }[]
              ).map((pr) =>
                pr.number === 4010
                  ? { ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }
                  : pr,
              ),
            ),
          };
        if (
          checkedWork &&
          command === 'paseo' &&
          args[0] === 'ls' &&
          guard === 'revival'
        )
          return {
            ...response,
            stdout: JSON.stringify(
              (JSON.parse(response.stdout) as PaseoAgent[]).map((agent) =>
                agent.id === OLD ? { ...agent, status: 'running' } : agent,
              ),
            ),
          };
        if (
          checkedWork &&
          command === 'paseo' &&
          args[0] === 'inspect' &&
          args[1] === OLD &&
          guard === 'updated before archive'
        )
          return {
            ...response,
            stdout: JSON.stringify({
              ...JSON.parse(response.stdout),
              UpdatedAt: NOW,
            }),
          };
        return response;
      };
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(
        current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
      ).toBeUndefined();
      expect(archives(t.calls)).toEqual([]);
      expect(
        runs(t.calls).every(
          (call) => !call.includes(`${PRODUCT.labels.taskSession}=4100`),
        ),
      ).toBe(true);
      expect(text(t.out)).toContain(why);
    },
  );

  test.each(['pushed', 'requeued'])(
    'a lingering dequeue label on a %s head does not release the waiting owner or start a successor',
    (changed) => {
      const t = setup({
        events:
          changed === 'pushed'
            ? recoveryEvents.map((event) =>
                event.subject === 'pr:4010' &&
                event.ts === '2026-12-10T08:00:00Z'
                  ? { ...event, sha: 'b'.repeat(40) }
                  : event,
              )
            : recoveryEvents,
        dequeueEvidence:
          changed === 'requeued'
            ? { ...dequeueEvidence, state: 'queued' }
            : dequeueEvidence,
        pulls: [recoveryPull],
        sessions: [
          { id: OLD, role: 'backend-a', task: '4100', status: 'closed' },
        ],
        rows: { 'backend-a': OLD },
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(
        current(t.deps.paths).subjects['issue:4100']!.fields.claimed_by,
      ).toBe(OLD_WRITER);
      expect(
        current(t.deps.paths).subjects['pr:4010']!.fields.pr_recovery,
      ).toBeUndefined();
      expect(archives(t.calls)).toEqual([]);
      expect(
        runs(t.calls).every(
          (call) => !call.includes(`${PRODUCT.labels.taskSession}=4100`),
        ),
      ).toBe(true);
    },
  );

  // Issue 4987: the collected state holds no factory pull request, so the
  // start reads GitHub for one that names the issue (#251 on issue 4856, whose
  // claim was released while its owner's session was archived).
  describe('an open factory pull request that names the issue', () => {
    const factoryPull = (owner: string, labels?: string[]) => ({
      factory: true,
      number: 251,
      branch: 'backend-b/issue-4099-20261217-0800',
      owner,
      ...(labels ? { labels } : {}),
    });
    const startPrompt = (t: ReturnType<typeof setup>) =>
      runs(t.calls)[0]!.find((arg) => arg.startsWith('You are'))!;

    test('starts recovery of a shared factory PR at its recorded head on the first tick', () => {
      vi.spyOn(TASK_PROJECT, 'startWaves', 'get').mockReturnValue([]);
      const recovery = {
        repo: FACTORY.repo,
        number: 251,
        head: HEAD,
        owner: OLD,
        notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
      };
      const t = setup({
        events: [ready(4099, { pr_recovery: recovery })],
        pulls: [
          {
            ...factoryPull(OLD),
            body: [
              `<!-- factory-owner: ${OLD} -->`,
              '<!-- factory-owner-role: backend-b -->',
              `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
              'Refs: issue 4099',
            ].join('\n'),
          },
        ],
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(startPrompt(t)).toContain(
        'First run `crewmill-task adopt factory-pr:251`',
      );
      expect(startPrompt(t)).toContain('G6 CHANGES');
    });

    test.each(['closed', 'stopped'])(
      'a young %s predecessor of a shared factory PR is archived and its task starts in the same tick',
      (status) => {
        const recovery = {
          repo: FACTORY.repo,
          number: 251,
          head: HEAD,
          owner: OLD,
          notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
        };
        const t = setup({
          events: [ready(4099, { pr_recovery: recovery })],
          pulls: [
            {
              ...factoryPull(OLD),
              body: [
                `<!-- factory-owner: ${OLD} -->`,
                '<!-- factory-owner-role: backend-b -->',
                `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
                'Refs: issue 4099',
              ].join('\n'),
            },
          ],
          sessions: [
            {
              id: OLD,
              role: 'backend-b',
              status,
              created: '2026-12-10T09:52:00Z',
              updated: '2026-12-10T09:55:00Z',
            },
          ],
          rows: { 'backend-b': OLD },
          unseen: true,
          startsPerTick: 1,
        });
        appendLines(t.deps.paths, t.lines);
        expect(recycle(t.deps, t.state), text(t.out)).toBe('done');
        expect(archives(t.calls)).toContainEqual(['paseo', 'archive', OLD]);
        expect(runs(t.calls)).toHaveLength(1);
        expect(runs(t.calls)[0]).toContain(
          `${PRODUCT.labels.taskSession}=4099`,
        );
        expect(startPrompt(t)).toContain(
          'First run `crewmill-task adopt factory-pr:251`',
        );
        expect(startPrompt(t)).toContain('G6 CHANGES');
        expect(t.calls).not.toContainEqual([
          'paseo',
          'workspace',
          'archive',
          OLD_WORKSPACE,
        ]);
      },
    );

    test.each([true, false])(
      "a hand-off of the lead's live pull request starts its issue's seat: %s",
      (handoff) => {
        const recovery = {
          repo: FACTORY.repo,
          number: 251,
          head: HEAD,
          owner: LEAD,
          notice: { kind: 'conflict' },
          ...(handoff ? { handoff: true } : {}),
        };
        const t = setup({
          events: [ready(4099, { pr_recovery: recovery })],
          pulls: [
            {
              ...factoryPull(LEAD),
              branch: 'lead/revert-x',
              body: [
                `<!-- factory-owner: ${LEAD} -->`,
                '<!-- factory-owner-role: lead -->',
                `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
                'Refs: issue 4099',
              ].join('\n'),
            },
          ],
          unseen: true,
          startsPerTick: 1,
        });
        appendLines(t.deps.paths, t.lines);
        recycle(t.deps, t.state);
        if (!handoff) {
          expect(runs(t.calls)).toEqual([]);
          return;
        }
        expect(runs(t.calls)).toHaveLength(1);
        expect(startPrompt(t)).toContain(
          'First run `crewmill-task adopt factory-pr:251`',
        );
        expect(startPrompt(t)).toContain(
          `Merge ${PRODUCT.base} into its branch, resolve the conflicts without other changes, push, then ask the re-review`,
        );
      },
    );

    test("a hand-off of the lead's live product pull request starts its issue's seat", () => {
      const recovery = {
        repo: PRODUCT.repo,
        number: 4011,
        head: HEAD,
        owner: LEAD,
        notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
        handoff: true,
      };
      const t = setup({
        events: [
          ready(4099, { pr_recovery: recovery }),
          {
            subject: 'pr:4011',
            state: 'review',
            by: 'collector:github',
            ts: NOW,
            sha: HEAD,
            fields: {
              refs: ['issue:4099'],
              branch: 'lead/revert-x',
              owner: LEAD,
              owner_role: 'lead',
              labels: [],
              pr_recovery: recovery,
            },
          },
        ],
        pulls: [
          {
            number: 4011,
            branch: 'lead/revert-x',
            owner: LEAD,
            ownerRole: 'lead',
            body: [
              `<!-- factory-owner: ${LEAD} -->`,
              '<!-- factory-owner-role: lead -->',
              `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
              'Refs: issue 4099',
            ].join('\n'),
          },
        ],
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(runs(t.calls), text(t.out)).toHaveLength(1);
      expect(startPrompt(t)).toContain(
        'First run `crewmill-task adopt pr:4011`',
      );
      expect(startPrompt(t)).toContain(
        'Fix every finding in that comment, push, then ask the re-review',
      );
    });

    test.each([true, false])(
      "a takeover of a live builder's product pull request starts another seat for its issue while the owner stays listed: %s",
      (takeover) => {
        const recovery = {
          repo: PRODUCT.repo,
          number: 4011,
          head: HEAD,
          owner: OLD,
          notice: { kind: 'changes', reviewer: 'G5', comment: 1234 },
          handoff: true,
          ...(takeover ? { takeover: true } : {}),
        };
        const t = setup({
          events: [
            ready(4099, { pr_recovery: recovery }),
            {
              subject: 'pr:4011',
              state: 'review',
              by: 'collector:github',
              ts: NOW,
              sha: HEAD,
              fields: {
                refs: ['issue:4099'],
                branch: 'backend-b/issue-4099-x',
                owner: OLD,
                owner_role: 'backend-b',
                labels: [],
                pr_recovery: recovery,
              },
            },
          ],
          pulls: [
            {
              number: 4011,
              branch: 'backend-b/issue-4099-x',
              owner: OLD,
              ownerRole: 'backend-b',
              body: [
                `<!-- factory-owner: ${OLD} -->`,
                '<!-- factory-owner-role: backend-b -->',
                `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
                'Refs: issue 4099',
              ].join('\n'),
            },
          ],
          // The owner, told to stop, is still listed with its task label.
          sessions: [
            {
              id: OLD,
              role: 'backend-b',
              status: 'idle',
              task: '4099',
              created: '2026-12-10T09:52:00Z',
              updated: NOW,
            },
          ],
          rows: { 'backend-b': OLD },
          unseen: true,
          startsPerTick: 1,
        });
        appendLines(t.deps.paths, t.lines);
        recycle(t.deps, t.state);
        if (!takeover) {
          expect(runs(t.calls), text(t.out)).toEqual([]);
          return;
        }
        expect(runs(t.calls), text(t.out)).toHaveLength(1);
        expect(runs(t.calls)[0]).toContain(
          `${PRODUCT.labels.taskSession}=4099`,
        );
        expect(runs(t.calls)[0]).not.toContain('role=backend-b');
        expect(startPrompt(t)).toContain(
          'First run `crewmill-task adopt pr:4011`',
        );
      },
    );

    test('a stopped predecessor with a superseded factory PR head drops the stale recovery without archiving or starting', () => {
      const recovery = {
        repo: FACTORY.repo,
        number: 251,
        head: 'b'.repeat(40),
        owner: OLD,
        notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
      };
      const t = setup({
        events: [ready(4099, { pr_recovery: recovery })],
        pulls: [
          {
            ...factoryPull(OLD),
            body: [
              `<!-- factory-owner: ${OLD} -->`,
              '<!-- factory-owner-role: backend-b -->',
              `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
              'Refs: issue 4099',
            ].join('\n'),
          },
        ],
        sessions: [{ id: OLD, role: 'backend-b', status: 'stopped' }],
        rows: { 'backend-b': OLD },
        unseen: true,
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(
        current(t.deps.paths).subjects['issue:4099']!.fields.pr_recovery,
      ).toBeUndefined();
      expect(archives(t.calls)).toEqual([]);
      expect(runs(t.calls)).toEqual([]);
    });

    test.each([
      ['has no owner marker', ''],
      ['names a session Paseo no longer lists', OLD],
    ])('a fresh session adopts it when its marker %s', (_name, owner) => {
      const t = setup({ events: [ready(4099)], pulls: [factoryPull(owner)] });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4099`);
      const prompt = startPrompt(t);
      expect(prompt).toContain(
        'Claim it first with `crewmill-task claim 4099`.',
      );
      expect(prompt).toContain(
        `Issue #4099 already has an open pull request, ${FACTORY.repo}#251, that no live session owns. After you claim the issue, run \`crewmill-task adopt factory-pr:251\``,
      );
    });

    test.each([
      ['idle', ['backend-b', 'idle']],
      ['closed', ['backend-b', 'closed']],
    ] as const)(
      'its issue is not started while Paseo lists its owner %s',
      (_name, [role, status]) => {
        const t = setup({
          events: [ready(4099)],
          sessions: [
            {
              id: OLD,
              role,
              status,
              // An unrelated task: only the pull request holds issue 4099.
              task: '4098',
            },
          ],
          pulls: [factoryPull(OLD)],
        });
        appendLines(t.deps.paths, t.lines);
        recycle(t.deps, t.state);
        expect(
          runs(t.calls).filter((call) =>
            call.includes(`${PRODUCT.labels.taskSession}=4099`),
          ),
        ).toEqual([]);
        expect(text(t.out)).toContain(
          'issue 4099 has an open pull request owned by another session (factory-pr:251)',
        );
      },
    );

    test.each(['on', 'dry'] as const)(
      'an unseen urgent issue is held in %s mode when a listed session owns its factory pull',
      (mode) => {
        const t = setup({
          mode,
          unseen: true,
          events: [ready(4099, { train_priority: true })],
          sessions: [
            { id: OLD, role: 'backend-b', status: 'running', task: '4098' },
          ],
          pulls: [factoryPull(OLD)],
          cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
        });
        expect(recycle(t.deps, t.state)).toBe('idle');
        expect(runs(t.calls)).toEqual([]);
        expect(text(t.out)).not.toContain('would start a fresh backend-a');
        expect(text(t.out)).toContain(
          'issue 4099 has an open pull request owned by another session (factory-pr:251)',
        );
      },
    );

    test.each([
      ['on hold', { labels: ['hold'] }],
      ['on a branch no builder slot names', { branch: 'lead/issue-4099' }],
    ])('its issue is not started while it is %s', (_name, change) => {
      const t = setup({
        events: [ready(4099)],
        pulls: [{ ...factoryPull(''), ...change }],
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).toContain(
        'issue 4099 has an open pull request owned by another session (factory-pr:251)',
      );
    });

    test('nothing starts on the issue while the factory pull requests cannot be read', () => {
      const t = setup({
        events: [ready(4099)],
        pulls: [factoryPull('')],
        factoryReadFails: /\/pulls\?state=open/,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).toContain(
        'the open pull requests could not be read to check issue 4099; the next tick tries again',
      );
    });

    test('one that names another issue changes nothing', () => {
      const t = setup({
        events: [ready(4099)],
        pulls: [
          { ...factoryPull(OLD), branch: 'backend-b/issue-4098-20261217' },
        ],
      });
      appendLines(t.deps.paths, t.lines);
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(startPrompt(t)).not.toContain('crewmill-task adopt');
    });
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
        // The claim reads the open pull requests (issue 4987): none.
        runner: (command) => ({
          code: 0,
          stdout: JSON.stringify(command === 'gh' ? [] : sessions),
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
      'not started: backend-a: 3 builder sessions run, the builder limit is 3 (maxBuilderSessions)',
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

// Issue 47: an open pull request that closes an issue holds it whatever issue
// its own session works under, as `claim` reads it, so the task runner starts
// no session whose claim would be refused and gives the slot the next issue.
describe('an open pull request that closes another session’s issue (issue 47)', () => {
  const BRANCH = 'backend-b/issue-4098-20261217-0800';
  /** Its session, which works issue 4098, as Paseo lists it. */
  const owners = {
    live: {
      owner: OLD,
      sessions: [
        { id: OLD, role: 'backend-b', status: 'running', task: '4098' },
      ],
    },
    closed: {
      owner: OLD,
      sessions: [
        { id: OLD, role: 'backend-b', status: 'closed', task: '4098' },
      ],
    },
    gone: { owner: OLD, sessions: [] },
    none: { owner: '', sessions: [] },
  } as const;
  type Owner = keyof typeof owners;
  interface Shape {
    /** The factory repository's (`factory-pr:251`), not the product's (`pr:300`). */
    factory?: boolean;
    /** A fork's. */
    fork?: boolean;
    /** The project its `factory-owner-project` line names; this one's by default. */
    project?: string;
    labels?: string[];
    /** Open pull requests of the product repository listed before it, which name no issue. */
    before?: number;
  }
  const pullOf = (owner: Owner, line: string, shape: Shape) => {
    const marker = owners[owner].owner;
    return {
      factory: shape.factory,
      fork: shape.fork,
      number: shape.factory ? 251 : 300,
      branch: BRANCH,
      owner: marker,
      labels: shape.labels,
      body: [
        ...(marker
          ? [
              `<!-- factory-owner: ${marker} -->`,
              '<!-- factory-owner-role: backend-b -->',
              `<!-- factory-owner-project: ${shape.project ?? projectMarkerValue(PROJECT.team)} -->`,
            ]
          : []),
        line,
      ].join('\n'),
    };
  };
  const pullsOf = (owner: Owner, line: string, shape: Shape) => [
    ...Array.from({ length: shape.before ?? 0 }, (_, i) => ({
      number: 1000 + i,
      branch: `lead/chore-${i}`,
      owner: '',
      body: '',
    })),
    pullOf(owner, line, shape),
  ];
  const dispatch = (
    owner: Owner,
    line: string,
    {
      collected = false,
      urgent = false,
      referenced = urgent,
      ...shape
    }: Shape & {
      collected?: boolean;
      urgent?: boolean;
      referenced?: boolean;
    } = {},
  ) => {
    const t = setup({
      events: [
        ready(4099, { main_red: urgent }),
        ready(4100),
        ...(collected
          ? [
              {
                subject: 'pr:300',
                state: 'draft',
                by: 'collector:github',
                fields: {
                  refs: referenced ? ['issue:4099'] : ['issue:4098'],
                  closes: [4099],
                  branch: BRANCH,
                  owner: owners[owner].owner || null,
                  owner_role: 'backend-b',
                },
              },
            ]
          : []),
      ],
      sessions: [...owners[owner].sessions],
      pulls: pullsOf(owner, line, shape),
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    return t;
  };
  const startedOn = (t: ReturnType<typeof setup>) =>
    runs(t.calls).map((call) => call.find((arg) => arg.startsWith('task='))!);
  /** The setup's GitHub and Paseo, where Paseo also lists the claimant: a fresh backend-a session on issue 4099. */
  const claimRunner =
    (t: ReturnType<typeof setup>): Runner =>
    (command, args, opts) => {
      const result = t.deps.run(command, args, opts);
      if (command !== 'paseo' || args[0] !== 'ls') return result;
      const claimant = {
        id: NEW,
        status: 'running',
        labels: { team: TASK_PROJECT.team, role: 'backend-a', task: '4099' },
      };
      return {
        ...result,
        stdout: JSON.stringify([...JSON.parse(result.stdout), claimant]),
      };
    };
  /** `crewmill-task claim 4099` of a fresh backend-a session, against the same GitHub and Paseo. */
  const claim = (owner: Owner, line: string, shape: Shape = {}) => {
    const t = setup({
      events: [ready(4099), ready(4100)],
      sessions: [...owners[owner].sessions],
      pulls: pullsOf(owner, line, shape),
    });
    appendLines(t.deps.paths, t.lines);
    const err: string[] = [];
    const code = drTask(['claim', '4099'], {
      ...t.deps,
      env: { FACTORY_AGENT_ROLE: 'backend-a', PASEO_AGENT_ID: NEW },
      runner: claimRunner(t),
      out: () => {},
      err: (one) => err.push(one),
    });
    return { code, err: text(err) };
  };

  test.each([
    ['Closes #4099', false],
    ['Fixes #4099', false],
    ['Closes #4099', true],
  ])(
    'a live session’s pull request with “%s” holds the issue, and the slot starts the next one (collected: %s)',
    (line, collected) => {
      const t = dispatch('live', line, { collected });
      expect(startedOn(t), text(t.out)).toEqual(['task=4100']);
      expect(text(t.out)).toContain(
        'not started: backend-a: issue 4099 has an open pull request owned by another session (pr:300)',
      );
    },
  );

  test('a non-urgent collected pull keeps its reservation', () => {
    expect(
      startedOn(
        dispatch('gone', 'Closes #4099', { collected: true, referenced: true }),
      ),
    ).toEqual(['task=4100']);
  });

  test('a listed owner keeps the urgent pull', () => {
    expect(
      startedOn(
        dispatch('live', 'Closes #4099', { collected: true, urgent: true }),
      ),
    ).toEqual(['task=4100']);
  });

  test('an urgent collected pull with an archived owner goes to a fresh seat for adoption', () => {
    const t = dispatch('gone', 'Closes #4099', {
      collected: true,
      urgent: true,
    });
    expect(startedOn(t)).toEqual(['task=4099']);
    expect(runs(t.calls)[0]!.join(' ')).toContain('crewmill-task adopt pr:300');
  });

  test.each(['gone', 'none'] as const)(
    'one whose owner is %s is adopted by a fresh session on the issue',
    (owner) => {
      const t = dispatch(owner, 'Closes #4099');
      expect(startedOn(t), text(t.out)).toEqual(['task=4099']);
      expect(
        runs(t.calls)[0]!.find((arg) => arg.startsWith('You are')),
      ).toContain('run `crewmill-task adopt pr:300`');
    },
  );

  // G6 on #48: the fresh start reads every page of a list, as `claim` does,
  // so a repository with 100 or more open pull requests is no stall.
  test('past a hundred open product pull requests the dispatch and the claim still agree', () => {
    const shape = { before: 150 };
    const t = dispatch('live', 'Closes #4099', shape);
    expect(startedOn(t), text(t.out)).toEqual(['task=4100']);
    expect(text(t.out)).toContain(
      'not started: backend-a: issue 4099 has an open pull request owned by another session (pr:300)',
    );
    expect(issueReads(t.calls)).toEqual(
      expect.arrayContaining([
        ['gh', 'api', `repos/${PRODUCT_REPO}/pulls?state=open&per_page=100`],
        [
          'gh',
          'api',
          `repos/${PRODUCT_REPO}/pulls?state=open&per_page=100&page=2`,
        ],
      ]),
    );
    expect(claim('live', 'Closes #4099', shape).err).toContain(
      'has an open pull request owned by another session',
    );
    const free = dispatch('gone', 'Closes #4099', shape);
    expect(startedOn(free), text(free.out)).toEqual(['task=4099']);
    expect(claim('gone', 'Closes #4099', shape).code).toBe(0);
  });

  // G6 on #48: the factory's configured hold label holds a pull request for
  // the claim as it does for the fresh start (`isHeldPull`).
  test('a factory pull request on the factory’s hold label holds the issue for both', () => {
    vi.spyOn(FACTORY, 'holdLabel', 'get').mockReturnValue('factory-hold');
    const shape = { factory: true, labels: ['factory-hold'] };
    for (const owner of ['gone', 'none'] as const) {
      const t = dispatch(owner, 'Fixes: shop#4099', shape);
      expect(startedOn(t), text(t.out)).toEqual(['task=4100']);
      expect(text(t.out)).toContain(
        'issue 4099 has an open pull request owned by another session (factory-pr:251)',
      );
      expect(claim(owner, 'Fixes: shop#4099', shape).err).toContain(
        'has an open pull request owned by another session',
      );
    }
  });

  // G6 on #48: while the factory's pull requests name no product issue, the
  // claim still reads GitHub for an issue the collected state shows an
  // unowned pull request on, and so does the fresh start.
  test('without factory issue names, an issue with a collected unowned pull request is read live by both', () => {
    vi.spyOn(FACTORY, 'landing', 'get').mockReturnValue(undefined);
    const options = {
      events: [
        ready(4099),
        ready(4100),
        {
          subject: 'pr:301',
          state: 'draft',
          by: 'collector:github',
          fields: {
            refs: ['issue:4099'],
            branch: 'backend-a/issue-4099-20261217-0700',
            owner: null,
            owner_role: 'backend-a',
          },
        },
      ],
      sessions: [...owners.live.sessions],
      pulls: [
        {
          number: 301,
          branch: 'backend-a/issue-4099-20261217-0700',
          owner: '',
          body: 'Refs: issue 4099',
        },
        pullOf('live', 'Closes #4099', {}),
      ],
    };
    const t = setup({
      ...options,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    expect(startedOn(t), text(t.out)).toEqual(['task=4100']);
    expect(text(t.out)).toContain(
      'issue 4099 has an open pull request owned by another session (pr:300)',
    );
    const c = setup(options);
    appendLines(c.deps.paths, c.lines);
    const err: string[] = [];
    const code = drTask(['claim', '4099'], {
      ...c.deps,
      env: { FACTORY_AGENT_ROLE: 'backend-a', PASEO_AGENT_ID: NEW },
      runner: claimRunner(c),
      out: () => {},
      err: (one) => err.push(one),
    });
    expect(code).toBe(1);
    expect(text(err)).toContain(
      'has an open pull request owned by another session',
    );
  });

  test('a fork’s pull request holds the issue it names, and one of an odd shape fails no list', () => {
    const own = {
      number: 300,
      draft: true,
      updated_at: '2026-12-10T09:30:00Z',
      head: { ref: BRANCH, sha: HEAD, repo: { full_name: PRODUCT_REPO } },
      base: { ref: PRODUCT.base },
      labels: [],
      body: `<!-- factory-owner: ${OLD} -->\nRefs: issue 4098`,
    };
    const fork = (number: unknown, body: unknown) => ({
      number,
      head: { ref: 'main', repo: { full_name: 'someone/fork' } },
      base: { ref: PRODUCT.base },
      body,
    });
    const listed = [own, fork(301, 'Closes #4099'), fork('x', 7), fork(302, 7)];
    const pulls = openTaskPulls((_command, args) => ({
      code: 0,
      stdout: JSON.stringify(
        args[1]!.startsWith(`repos/${PRODUCT_REPO}/`) ? listed : [],
      ),
      stderr: '',
    }));
    expect(pulls.ownedBy(OLD)?.map(({ number }) => number)).toEqual([300]);
    const issue = (id: string) => ({ id, fields: {} });
    expect(
      pulls.naming(issue('4099'))?.map(({ number, held }) => [number, held]),
    ).toEqual([[301, true]]);
    expect(openPullStart(pulls.naming(issue('4099')), new Set())).toEqual({
      held: 'pr:301',
    });
    expect(pulls.naming(issue('4098'))?.map(({ number }) => number)).toEqual([
      300,
    ]);
  });

  // The dispatch and the claim read GitHub through one predicate
  // (`openPullNames`): a start goes to an issue exactly when its claim
  // would take it, and each row also says which way that is.
  const held = (owner: Owner) => owner === 'live' || owner === 'closed';
  test.each([
    ...(['live', 'closed', 'gone', 'none'] as const).flatMap(
      (owner): [Owner, string, Shape, boolean][] => [
        [owner, 'Closes #4099', {}, held(owner)],
        [owner, 'Resolves #4099', {}, held(owner)],
        [owner, 'Refs: issue 4099', {}, held(owner)],
        // Names another issue only (its branch names 4098).
        [owner, 'Closes #4097', {}, false],
        [owner, 'Fixes: shop#4099', { factory: true }, held(owner)],
        // A factory pull request's closing keyword closes the factory's issue.
        [owner, 'Closes #4099', { factory: true }, false],
        // A fork's holds the issue whoever its body names.
        [owner, 'Closes #4099', { fork: true }, true],
      ],
    ),
    // Another project's is never this project's to adopt: in the product
    // repository it holds the issue; in the factory repository it names
    // that project's issues, not this one's.
    ['gone', 'Refs: issue 4099', { project: 'other' }, true],
    ['gone', 'Refs: issue 4099', { project: 'other', factory: true }, false],
  ] as [Owner, string, Shape, boolean][])(
    'with a %s owner and “%s” (%o), the dispatch starts the issue exactly when its claim takes it',
    (owner, line, shape, holds) => {
      const t = dispatch(owner, line, shape);
      const started = startedOn(t).includes('task=4099');
      const claimed = claim(owner, line, shape);
      expect(started, text(t.out)).toBe(!holds);
      expect(claimed.code === 0, claimed.err).toBe(!holds);
      if (holds) {
        expect(text(t.out)).toContain(
          'issue 4099 has an open pull request owned by another session',
        );
        expect(claimed.err).toContain(
          'has an open pull request owned by another session',
        );
      }
    },
  );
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
      "not started: backend-a: 1 builder sessions run, this project's cap is 1 builder sessions (the installation registry's: crewmill project cap)",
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
    expect(text(t.out)).toContain(
      '3 builder sessions run, the builder limit is 3 (maxBuilderSessions)',
    );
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
      "not started: backend-a: 3 builder sessions run in all projects (2 in the others), the installation's cap is 3 builder and review sessions (crewmill project cap)",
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

  test("this project's and other projects' fresh review sessions count towards the installation's cap", () => {
    const reviewSession = (n: number, team: string, role: string) => ({
      id: `eeeeeeee-1111-4222-8333-${String(n).padStart(12, '0')}`,
      role,
      status: 'running',
      team,
      review: `ffffffff-1111-4222-8333-${String(n).padStart(12, '0')}`,
    });
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [
        builder(0),
        reviewSession(1, PROJECT.team, 'reviewer'),
        reviewSession(2, 'other', 'security'),
      ],
      projectCaps: {
        installation: 3,
        siblings: [{ ...other, reviewRoles: ['reviewer', 'security'] }],
      },
    });
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      "not started: backend-a: 3 sessions run in all projects (1 builder, 1 review, 1 review in the others), the installation's cap is 3 builder and review sessions (crewmill project cap)",
    );

    // Sibling-only review sessions never get labelled as builder sessions and stop unagreed slots at the pre-check.
    const t2 = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      unseen: true,
      sessions: [
        builder(0),
        reviewSession(3, 'other', 'reviewer'),
        reviewSession(4, 'other', 'security'),
      ],
      projectCaps: {
        installation: 3,
        siblings: [{ ...other, reviewRoles: ['reviewer', 'security'] }],
      },
    });
    recycle(t2.deps, t2.state);
    expect(runs(t2.calls)).toEqual([]);
    expect(text(t2.out)).toContain(
      "not started: backend-a: 3 sessions run in all projects (1 builder, 0 review, 2 review in the others), the installation's cap is 3 builder and review sessions (crewmill project cap)",
    );
    expect(text(t2.out)).not.toContain('only if the next tick agrees');
  });

  test('when review sessions are enabled, builders reserve installation cap room for queued reviews and keep one review slot free', () => {
    // 2 builders running under installation cap 3, 0 reviews running: reserve 1 slot so builders cannot deadlock reviews.
    const t = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [builder(0), builder(1)],
      projectCaps: { installation: 3, siblings: [] },
    });
    writeFileSync(join(t.home, REVIEW_ROLLOUT), '');
    recycle(t.deps, t.state);
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      "not started: backend-a: 2 sessions run in all projects (2 builder, 0 review, reserving 1 for reviews), the installation's cap is 3 builder and review sessions (crewmill project cap)",
    );

    // 1 builder + 1 active review + 1 queued review under cap 3: builders reserve the slot for the queued review.
    const t2 = setup({
      events: [ready(4100)],
      maxBuilderSessions: 9,
      sessions: [
        builder(0),
        {
          id: 'eeeeeeee-1111-4222-8333-000000000010',
          role: 'reviewer',
          status: 'running',
          team: PROJECT.team,
          review: 'ffffffff-1111-4222-8333-000000000010',
        },
      ],
      projectCaps: { installation: 3, siblings: [] },
    });
    writeFileSync(join(t2.home, REVIEW_ROLLOUT), '');
    writeFileSync(
      join(t2.home, 'review-sessions.json'),
      JSON.stringify([
        {
          id: 'ffffffff-1111-4222-8333-000000000010',
          repo: PRODUCT_REPO,
          number: 901,
          reviewer: 'g5',
          proofPlan: false,
          head: 'a'.repeat(40),
          requestedAt: '2026-12-19T00:00:00Z',
          status: 'active',
          attempts: 1,
          agent: 'eeeeeeee-1111-4222-8333-000000000010',
        },
        {
          id: 'ffffffff-1111-4222-8333-000000000011',
          repo: PRODUCT_REPO,
          number: 902,
          reviewer: 'g5',
          proofPlan: false,
          head: 'b'.repeat(40),
          requestedAt: '2026-12-19T00:01:00Z',
          status: 'queued',
          attempts: 0,
        },
      ]),
    );
    t2.deps.routes = { ...ROUTES, reviewer: [] };
    recycle(t2.deps, t2.state);
    expect(runs(t2.calls)).toEqual([]);
    expect(text(t2.out)).toContain(
      "not started: backend-a: 2 sessions run in all projects (1 builder, 1 review, reserving 1 for queued reviews), the installation's cap is 3 builder and review sessions (crewmill project cap)",
    );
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
    const withReviews = { ...other, reviewRoles: ['reviewer', 'security'] };
    expect(
      projectCapsOf({
        FACTORY_PROJECT_MAX_SESSIONS: '2',
        FACTORY_INSTALLATION_MAX_SESSIONS: '6',
        FACTORY_SIBLING_BUILDERS: JSON.stringify([withReviews]),
      }),
    ).toEqual({ project: 2, installation: 6, siblings: [withReviews] });
    const none = {
      project: undefined,
      installation: undefined,
      siblings: [],
    };
    expect(projectCapsOf({ FACTORY_PROJECT_MAX_SESSIONS: 'x' })).toEqual(none);
    for (const bad of [
      'nope',
      '{}',
      '[{"team":1}]',
      '[{"team":"a"}]',
      '[{"team":"a","roles":[],"reviewRoles":"reviewer"}]',
      '[{"team":"a","roles":[],"reviewRoles":[1]}]',
    ])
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

  test('starts an issue whose open blocker the collector found landed', () => {
    const t = setup({
      events: [
        ready(4100, {
          issue_dependencies: ['3564'],
          waiting_for_issues: [],
          dependency_ends: [{ issue: '3564', by: 'landed', pr: '41' }],
        }),
      ],
      liveIssue: {
        state: 'open',
        labels: ['role:backend'],
        blockedBy: [3564],
      },
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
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
      'not started: backend-a: 3 builder sessions run, the builder limit is 3 (maxBuilderSessions)',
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
      'not started: backend-a: 3 builder sessions run, the builder limit is 3 (maxBuilderSessions)',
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

  test.each([
    ['cleared to empty', '', false],
    ['naming a parent', LEAD, true],
  ])(
    'a seat whose parent label is %s fills its slot or not',
    (_, parent, attempted) => {
      // Paseo cannot remove a label: an empty parent label is no parent, so the
      // seat is its slot's session and no second start is tried beside it.
      const t = setup({
        events: [ready(4100)],
        sessions: [{ id: OLD, role: 'backend-a', status: 'running', parent }],
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      recycle(t.deps, t.state);
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out).includes('outcomes dry issue 4100:')).toBe(attempted);
      expect(text(t.out).includes('route: backend-a:')).toBe(attempted);
    },
  );

  test.each(['on', 'dry'] as const)(
    'each %s pass runs the orphaned check, and its cause goes to the escalation path',
    (mode) => {
      // An ownerless pull request that fixes an issue someone closed (issue 505).
      const t = setup({
        mode,
        events: [
          { subject: 'issue:4200', state: 'closed', by: 'collector:backlog' },
          {
            subject: 'pr:4210',
            state: 'draft',
            sha: 'c'.repeat(40),
            by: 'collector:github',
            fields: {
              branch: 'backend-a/issue-4200-1',
              fixedIssues: ['4200'],
              ci: 'failure',
            },
          },
        ],
        cooldowns: BUILDERS,
      });
      recycle(t.deps, t.state);
      const raised = [
        ...escalationLines(t.deps.paths, new Date(NOW)).texts.keys(),
      ];
      if (mode === 'on')
        expect(raised).toEqual(['esc:orphaned-closed:4210:4200']);
      else {
        expect(raised).toEqual([]);
        expect(text(t.out)).toMatch(
          /DRY: would escalate orphaned-closed:4210:4200: /,
        );
      }
    },
  );

  test.each(['on', 'dry'] as const)(
    'each %s pass runs the priority check, which labels a pull request linking a release-critical issue',
    (mode) => {
      // Issue 505, items 7 and 8: derived priority reaches the label every
      // choice reads.
      const t = setup({
        mode,
        events: [
          {
            subject: 'issue:4300',
            state: 'open',
            by: 'collector:backlog',
            fields: { release_critical: true },
          },
          {
            subject: 'pr:4310',
            state: 'draft',
            sha: 'd'.repeat(40),
            by: 'collector:github',
            fields: {
              branch: 'backend-a/issue-4300-1',
              refs: ['issue:4300'],
              labels: [],
            },
          },
        ],
        cooldowns: BUILDERS,
      });
      recycle(t.deps, t.state);
      const labelled = t.calls.filter((call) =>
        call.includes(`repos/${PRODUCT.repo}/issues/4310/labels`),
      );
      if (mode === 'on') expect(labelled).toHaveLength(1);
      else {
        expect(labelled).toEqual([]);
        expect(text(t.out)).toContain(
          `DRY: would label https://github.com/${PRODUCT.repo}/pull/4310 ${PRODUCT.labels.queuePriority} (release-critical)`,
        );
      }
    },
  );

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

  test('waits for two-tick agreement on an urgent issue when urgentFastStart is false', () => {
    const t = setup({
      events: [ready(4100, { train_priority: true })],
      unseen: true,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    t.deps.urgentFastStart = false;
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'waiting: backend-a: it has no session and issue 4100 is ready; it is started only if the next tick agrees',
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

  test.each([
    ['train-priority', { train_priority: true }],
    ['release-critical', { release_critical: true }],
  ] as const)(
    'starts a ready %s issue on an unseen free seat in the first tick',
    (_label, fields) => {
      const t = setup({
        events: [ready(4100, fields)],
        unseen: true,
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain('role=backend-a');
      expect(runs(t.calls)[0]).toContain('task=4100');
      expect(text(t.out)).not.toContain('started only if the next tick agrees');
      expect(
        JSON.parse(readFileSync(join(t.home, 'recycle-seen.json'), 'utf8')),
      ).toEqual({});
    },
  );

  test('keeps the 30-minute gap for a train-priority issue on a free seat', () => {
    const t = setup({
      events: [ready(4100, { train_priority: true })],
      last: { 'backend-a': '2026-12-10T09:45:00Z' },
      unseen: true,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
    });
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(runs(t.calls)).toEqual([]);
    expect(text(t.out)).toContain(
      'not started: backend-a: a session of it started under 30 minutes ago',
    );
  });

  test.each(['on', 'dry'] as const)(
    'defers an unseen urgent issue in %s mode when the live read drops its urgency label',
    (mode) => {
      const t = setup({
        mode,
        events: [ready(4100, { train_priority: true })],
        unseen: true,
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
        liveIssue: { state: 'open', labels: ['role:backend'] },
      });
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(runs(t.calls)).toEqual([]);
      expect(text(t.out)).not.toContain('would start a fresh backend-a');
      expect(text(t.out)).toContain(
        'waiting: backend-a: issue 4100 changed since the last collect',
      );
      const seen = JSON.parse(
        readFileSync(join(t.home, 'recycle-seen.json'), 'utf8'),
      ) as Record<string, { since: string }>;
      expect(seen['backend-a']?.since).toBe(new Date(NOW).toISOString());
    },
  );

  test('a dry urgent start checks a new lead handoff without recording or sending it', () => {
    const t = setup({
      mode: 'dry',
      events: [ready(4100, { train_priority: true })],
      unseen: true,
      cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      ownerComments: [
        '### Handoff to the lead\n\nBlocked reason: run the staging check',
      ],
    });
    appendLines(t.deps.paths, t.lines);
    const run = t.deps.run;
    const commentPath = `repos/${PRODUCT_REPO}/issues/4100/comments?per_page=1&page=1`;
    t.deps.run = (command, args, options) => {
      if (command === 'gh' && args[1] === commentPath) {
        t.calls.push([command, ...args]);
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              id: 900,
              author_association: 'OWNER',
              created_at: '2026-12-10T09:00:00Z',
              body: '### Handoff to the lead\n\nBlocked reason: run the staging check',
            },
          ]),
          stderr: '',
        };
      }
      return run(command, args, options);
    };
    expect(recycle(t.deps, t.state)).toBe('idle');
    expect(text(t.out)).toContain(
      'waiting: backend-a: issue 4100 changed since the last collect',
    );
    expect(t.calls).toContainEqual(['gh', 'api', commentPath]);
    expect(runs(t.calls)).toEqual([]);
    expect(
      t.calls.filter((call) => call[0] === 'paseo' && call[1] === 'send'),
    ).toEqual([]);
    expect(
      current(t.deps.paths).subjects['issue:4100']!.fields.desk_handoff,
    ).toBeUndefined();
  });

  function revivalTick(free: string[], options: Options = {}) {
    const t = setup({
      unseen: true,
      ...options,
      events: [
        ready(4099, {
          claimed_by: OLD_WRITER,
          claimed_at: '2026-12-10T08:00:00Z',
        }),
        {
          subject: 'agent:backend-a',
          state: 'gone',
          by: 'collector:paseo',
          fields: { agent: OLD, status: 'closed', heartbeats: 1 },
        },
        ...(options.events ?? [ready(4100, { train_priority: true })]),
      ],
      sessions: [
        { id: OLD, role: 'backend-a', status: 'closed', task: '4099' },
        ...(options.sessions ?? []),
      ],
      rows: { 'backend-a': OLD, ...options.rows },
      cooldowns: BUILDERS.filter(
        (slot) => slot !== 'backend-a' && !free.includes(slot),
      ),
    });
    appendLines(t.deps.paths, t.lines);
    return t;
  }

  test('decides and logs free-seat starts in the same tick that revives a closed builder', () => {
    const t = revivalTick(['backend-a-2', 'backend-b', 'frontend-a'], {
      events: [
        ready(4100, { train_priority: true }),
        ready(4101, { task_role: 'frontend' }),
      ],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    const started = runs(t.calls);
    expect(started).toHaveLength(2);
    expect(started[0]).toContain('role=backend-a');
    expect(started[0]).toContain('task=4099');
    expect(started[1]).toContain('role=backend-b');
    expect(started[1]).toContain('task=4100');
    expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
    expect(text(t.out)).toContain('recycled backend-a:');
    expect(text(t.out)).toContain('started backend-b:');
    expect(text(t.out)).toContain(
      'waiting: frontend-a: it has no session and issue 4101 is ready; it is started only if the next tick agrees',
    );
    expect(text(t.out)).toContain(
      "no second session: the seat's other session has work, for backend-a-2",
    );
    const seen = JSON.parse(
      readFileSync(join(t.home, 'recycle-seen.json'), 'utf8'),
    ) as Record<string, { since: string }>;
    expect(seen['frontend-a']?.since).toBe(new Date(NOW).toISOString());
    expect(seen['backend-b']).toBeUndefined();
  });

  test('keeps a prior ordinary-issue sighting through a revival tick and starts it', () => {
    const t = revivalTick(['frontend-a'], {
      unseen: false,
      events: [ready(4101, { task_role: 'frontend' })],
    });
    expect(recycle(t.deps, t.state)).toBe('done');
    const started = runs(t.calls);
    expect(started).toHaveLength(2);
    expect(started[0]).toContain('role=backend-a');
    expect(started[0]).toContain('task=4099');
    expect(started[1]).toContain('role=frontend-a');
    expect(started[1]).toContain('task=4101');
  });

  test('counts a revived builder against the cap before starting a free seat in the same tick', () => {
    const t = revivalTick(['backend-b'], { maxBuilderSessions: 1 });
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(runs(t.calls)).toHaveLength(1);
    expect(runs(t.calls)[0]).toContain('role=backend-a');
    expect(text(t.out)).toContain(
      'not started: backend-b: 1 builder sessions run, the builder limit is 1 (maxBuilderSessions)',
    );
  });

  test.each([false, true])(
    'a transfer consumes one share even when the predecessor archive fails (%s)',
    (archiveFails) => {
      // Two starts can round 60% up to two, three cannot round it up to three.
      const restore = activeOutcomes({ claude: { ceilingPct: 60 } });
      try {
        const t = revivalTick(['backend-b'], { archiveFails });
        recycle(t.deps, t.state);
        expect(runs(t.calls)).toHaveLength(2);
        expect(text(t.out)).toContain('outcomes on issue 4100: claude/');
      } finally {
        restore();
      }
    },
  );

  test.each(['pending-archives', 'replaced'])(
    'rebuilds a single transfer share from %s when both sessions are listed',
    (record) => {
      const restore = activeOutcomes({ claude: { ceilingPct: 60 } });
      try {
        const first = revivalTick([], {
          events: [],
          archiveFails: record === 'pending-archives',
        });
        recycle(first.deps, first.state);
        const file = 'recycle-' + record + '.json';
        const t = setup({
          events: [ready(4100)],
          sessions: [OLD, NEW].map((id) => ({
            id,
            role: 'backend-a',
            status: 'running',
            task: '4099',
          })),
          rows: { 'backend-a': OLD },
          cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
          archiveFails: true,
        });
        writeFileSync(
          join(t.deps.paths.root, file),
          readFileSync(join(first.deps.paths.root, file)),
        );
        recycle(t.deps, t.state);
        expect(text(t.out)).toContain('outcomes on issue 4100: claude/');
        expect(runs(t.calls)).toHaveLength(1);
      } finally {
        restore();
      }
    },
  );

  test('an active policy compares a handover once in dry mode and keeps its destination', () => {
    const restore = activeOutcomes({ claude: { ceilingPct: 0 } });
    try {
      const t = revivalTick([], { events: [] });
      recycle(t.deps, t.state);
      expect(runs(t.calls).map((call) => flag(call, '--provider'))).toEqual([
        SONNET.provider + '/' + SONNET.model,
      ]);
      const lines = t.out.filter((line) =>
        line.startsWith('route: backend-a:'),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('outcomes dry issue 4099:');
    } finally {
      restore();
    }
  });

  test.each([false, true])(
    'counts a confirmed revived builder against startsPerTick even when archiving the predecessor fails (%s)',
    (archiveFails) => {
      const t = revivalTick(['backend-b'], { startsPerTick: 1, archiveFails });
      // A predecessor's archive that fails is left pending for the next pass,
      // which retries it once (recycle.test.ts).
      expect(recycle(t.deps, t.state)).toBe('done');
      if (archiveFails)
        expect(text(t.out)).toMatch(
          /waiting: backend-a: the old session [0-9a-f]{8} is not archived yet: its archive call failed/,
        );
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain('role=backend-a');
      expect(text(t.out)).toContain(
        'not started: backend-b: 1 sessions were started this tick, the most one tick starts',
      );
    },
  );

  test.each([
    '{}',
    JSON.stringify({ id: '-'.repeat(36) }),
    JSON.stringify({ id: `${NEW}a` }),
    JSON.stringify({ requestId: NEW }),
    `request ${NEW}`,
  ])(
    'an unconfirmed replacement launch (%s) preserves failure and holds all further starts in the tick',
    (stdout) => {
      const t = revivalTick(['backend-b'], { startsPerTick: 1 });
      const run = t.deps.run;
      t.deps.run = (command, args, options) => {
        const response = run(command, args, options);
        // The launch may have succeeded but Paseo's response lacks a valid ID.
        return command === 'paseo' &&
          args[0] === 'run' &&
          args.includes('role=backend-a')
          ? { code: 0, stdout, stderr: '' }
          : response;
      };
      expect(recycle(t.deps, t.state)).toBe('failed');
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]).toContain('role=backend-a');
      expect(archives(t.calls)).toEqual([]);
      expect(t.calls).not.toContainEqual([
        'paseo',
        'workspace',
        'archive',
        NEW_WORKSPACE,
      ]);
      expect(text(t.out)).toContain(
        `launch unconfirmed; keeping workspace ${NEW_WORKSPACE}`,
      );
      expect(text(t.out)).toContain(
        'not started: backend-b: a replacement launch is unconfirmed',
      );
      expect(
        current(t.deps.paths).subjects['issue:4099']!.fields.claimed_by,
      ).toBe(OLD_WRITER);
    },
  );

  test.each([
    [0, 'live'],
    [1, 'live'],
    [1, 'empty'],
    [1, 'unknown workspace'],
  ] as const)(
    'a revival followed by a lost fresh-launch acknowledgment (exit %s, listing %s) holds further starts and keeps the live workspace',
    (code, listing) => {
      const t = revivalTick(['backend-b', 'frontend-a', 'frontend-b'], {
        events: [
          ready(4100, { release_critical: true }),
          ready(4101, { task_role: 'frontend', train_priority: true }),
          ready(4102, { task_role: 'frontend' }),
        ],
      });
      const workspace = 'wks_00000000000000cc';
      const live = {
        id: 'bbbbbbbb-1111-4222-8333-444444444444',
        name: 'started',
        status: 'running',
        cwd: t.newTree,
        workspaceId: listing === 'unknown workspace' ? undefined : workspace,
        labels: { team: PROJECT.team, role: 'backend-b', task: '4100' },
      };
      let launched = false;
      const run = t.deps.run;
      t.deps.run = (command, args, options) => {
        const response = run(command, args, options);
        if (command !== 'paseo') return response;
        if (
          args[0] === 'workspace' &&
          args[1] === 'create' &&
          args.includes('worktree')
        )
          return {
            ...response,
            stdout: JSON.stringify({ workspaceId: workspace, cwd: t.newTree }),
          };
        if (args[0] === 'run' && args.includes('role=backend-b')) {
          // Paseo created the session, but the launch acknowledgment was lost.
          expect(args).toContain(workspace);
          launched = true;
          return { code, stdout: '{}', stderr: '' };
        }
        if (args[0] === 'ls' && launched)
          return {
            ...response,
            stdout: JSON.stringify(
              listing === 'empty' ? [] : [...JSON.parse(response.stdout), live],
            ),
          };
        return response;
      };
      expect(recycle(t.deps, t.state)).toBe('failed');
      expect(launched).toBe(true);
      expect(
        runs(t.calls).map((call) =>
          call.find((arg) => arg.startsWith('role=')),
        ),
      ).toEqual(['role=backend-a', 'role=backend-b']);
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(t.calls).not.toContainEqual([
        'paseo',
        'workspace',
        'archive',
        workspace,
      ]);
      expect(text(t.out)).toContain(
        `launch unconfirmed; keeping workspace ${workspace}`,
      );
      expect(text(t.out)).toContain(
        'not started: frontend-a: a fresh launch is unconfirmed',
      );
      expect(text(t.out)).toContain(
        'waiting: frontend-b: it has no session and issue 4102 is ready',
      );
    },
  );

  test.each(['lost acknowledgement', 'deleted folder', 'changed permissions'])(
    'keeps other ready issues starting after %s over successive passes',
    (problem) => {
      const t = setup({
        events: [
          ready(4100, { train_priority: true }),
          ready(4101, { task_role: 'frontend', train_priority: true }),
        ],
        startsPerTick: 1,
      });
      appendLines(t.deps.paths, t.lines);
      const run = t.deps.run;
      const starts: { issue: string; folder: string }[] = [];
      t.deps.run = (cmd, args, opts) => {
        const response = run(cmd, args, opts);
        if (cmd !== 'paseo' || args[0] !== 'run') return response;
        const issue = args.find((one) => one.startsWith('task='))!.slice(5);
        const folder = args
          .find((one) => one.startsWith('FACTORY_SCRATCH='))!
          .slice('FACTORY_SCRATCH='.length);
        starts.push({ issue, folder });
        if (starts.length === 1) {
          if (problem === 'deleted folder') rmSync(folder, { recursive: true });
          if (problem === 'changed permissions') chmodSync(folder, 0o755);
          return { code: 0, stdout: '{}', stderr: '' };
        }
        t.listed.push({
          id: issue === '4100' ? NEW : OLD_WRITER,
          name: 'builder',
          status: 'running',
          labels: {
            team: PROJECT.team,
            role: args.find((one) => one.startsWith('role='))!.slice(5),
            task: issue,
          },
          provider: flag(args, '--provider'),
          createdAt: t.deps.now().toISOString(),
        });
        return response;
      };
      for (const minutes of [0, 15, 30, 45]) {
        t.deps.now = () => new Date(Date.parse(NOW) + minutes * 60000);
        recycle(t.deps, current(t.deps.paths));
      }
      expect(starts.map((one) => one.issue)).toContain('4101');
      const own = starts.filter((one) => one.issue === '4100');
      expect(own.length).toBeGreaterThan(1);
      const path = own[0]!.folder;
      expect(path.startsWith(t.deps.scratch + '/s-')).toBe(true);
      if (problem === 'changed permissions') {
        expect(own[1]!.folder).toBe(t.deps.scratch);
        expect(text(t.out)).toContain('unsafe scratch permissions');
        expect(statSync(path).mode & 0o777).toBe(0o755);
      } else {
        expect(own[1]!.folder).toBe(path);
        expect(existsSync(join(path, '.factory-session'))).toBe(true);
      }
    },
  );

  test('a confirmed failed fresh launch leaves the tick budget for another free seat', () => {
    const t = setup({
      events: [
        ready(4100, { train_priority: true }),
        ready(4101, { task_role: 'frontend', train_priority: true }),
      ],
      unseen: true,
      startsPerTick: 1,
      cooldowns: BUILDERS.filter(
        (slot) => slot !== 'backend-a' && slot !== 'frontend-a',
      ),
    });
    appendLines(t.deps.paths, t.lines);
    const run = t.deps.run;
    t.deps.run = (command, args, options) => {
      const response = run(command, args, options);
      return command === 'paseo' &&
        args[0] === 'run' &&
        args.includes('role=backend-a')
        ? { code: 1, stdout: '', stderr: 'launch rejected' }
        : response;
    };
    // A refused launch may still start late: the seat waits for it, which
    // fails nothing, and the tick's budget goes to another free seat.
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(
      runs(t.calls).map((call) => call.find((arg) => arg.startsWith('role='))),
    ).toEqual(['role=backend-a', 'role=frontend-a']);
    expect(text(t.out)).toContain('waiting: backend-a: the launch on');
    // Its workspace is kept while the late start may come.
    expect(t.calls).not.toContainEqual([
      'paseo',
      'workspace',
      'archive',
      NEW_WORKSPACE,
    ]);
    expect(text(t.out)).toContain('started frontend-a:');
    expect(text(t.out)).not.toContain('launch unconfirmed');
  });

  describe('a task slot whose fresh launch Paseo refused', () => {
    const LATE = 'dddddddd-1111-4222-8333-444444444444';
    const LATE_WORKSPACE = 'wks_00000000000000dd';
    const at = (minutes: number) =>
      new Date(Date.parse(NOW) + minutes * 60_000);

    /** One ready issue for backend-a, whose first launch Paseo refuses. */
    const refusedOnce = () => {
      const t = setup({
        events: [ready(4100, { train_priority: true })],
        unseen: true,
        startsPerTick: 1,
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      appendLines(t.deps.paths, t.lines);
      const run = t.deps.run;
      let refuse = true;
      let extra: unknown[] = [];
      const runs: string[][] = [];
      t.deps.run = (command, args, options) => {
        if (command === 'paseo' && args[0] === 'run') {
          runs.push(args);
          if (refuse)
            return { code: 1, stdout: '', stderr: 'create timed out' };
        }
        const response = run(command, args, options);
        return command === 'paseo' &&
          args[0] === 'ls' &&
          args.includes('--global')
          ? {
              ...response,
              stdout: JSON.stringify([
                ...JSON.parse(response.stdout),
                ...extra,
              ]),
            }
          : response;
      };
      const record = () =>
        JSON.parse(
          readFileSync(
            join(t.deps.paths.root, 'recycle-late-starts.json'),
            'utf8',
          ),
        ) as { role: string; task?: string; cwd: string; at: string }[];
      const lateSession = (task: string, cwd: string) => ({
        id: LATE,
        name: 'late',
        status: 'running',
        createdAt: at(3).toISOString(),
        cwd,
        workspaceId: LATE_WORKSPACE,
        labels: { team: PROJECT.team, role: 'backend-a', task },
        provider: 'claude/claude-sonnet-5-5',
      });
      const next = (minutes: number, sessions: unknown[]) => {
        refuse = false;
        extra = sessions;
        runs.length = 0;
        t.out.length = 0;
        t.deps.now = () => at(minutes);
        return recycle(t.deps, current(t.deps.paths));
      };
      return { t, runs, record, lateSession, next };
    };

    test('a closed team keeps the workspace of a refused builder launch past grace', () => {
      const { t, record, next, runs } = refusedOnce();
      recycle(t.deps, t.state);
      const pending = record();
      expect(pending).toHaveLength(1);
      t.listed[0]!.status = 'closed';
      const before = t.calls.length;
      next(11, []);
      expect(
        t.calls.slice(before).filter((call) => call.includes('archive')),
      ).toEqual([]);
      expect(runs).toHaveLength(0);
      expect(record()).toEqual(pending);
      t.listed[0]!.status = 'idle';
      next(12, []);
      expect(runs).toHaveLength(1);
      expect(record()).toEqual([]);
    });

    test('a late session that appears once the slot is routed, while the issue is handed off, is put off: logged, pending, and nothing launched or taken', () => {
      const { t, runs, record, lateSession, next } = refusedOnce();
      recycle(t.deps, t.state);
      const cwd = record()[0]!.cwd;
      const run = t.deps.run;
      let handedOff = false;
      let routed = 0;
      // The late session shows up only after the task runner and the
      // slot's fresh-start check read their listings, as the launch reads its
      // own; meanwhile the issue is handed to the lead, so the launch's
      // arguments are put off.
      t.deps.run = (command, args, options) => {
        const response = run(command, args, options);
        if (
          command !== 'paseo' ||
          args[0] !== 'ls' ||
          !args.includes('--global') ||
          !text(t.out).includes('route: backend-a') ||
          ++routed < 2
        )
          return response;
        if (!handedOff) {
          handedOff = true;
          appendLines(t.deps.paths, [
            JSON.stringify({
              v: 1,
              ts: '2026-12-10T10:05:00Z',
              op: 'set',
              by: 'collector:desk-issues',
              subject: 'issue:4100',
              fields: { desk_handoff: 'handed to the lead' },
            }),
          ]);
        }
        return {
          ...response,
          stdout: JSON.stringify([
            ...JSON.parse(response.stdout),
            lateSession('4100', cwd),
          ]),
        };
      };
      next(5, []);
      expect(handedOff).toBe(true);
      const reason =
        "backend-a: its late start dddddddd cannot be taken yet: the seat's launch is put off";
      expect(t.out).toContain(`waiting: ${reason}`);
      expect(t.out.at(-1)).toBe(
        `recycle unfinished: 1 step: pending: ${reason}`,
      );
      expect(runs).toEqual([]);
      expect(text(t.out)).not.toContain('recycled backend-a: late start');
      expect(record()).toMatchObject([{ role: 'backend-a', task: '4100' }]);
    });

    test('a slot the start cap holds back within the grace keeps its record, and launches only after the grace', () => {
      const { t, runs, record, next } = refusedOnce();
      recycle(t.deps, t.state);
      expect(runs).toHaveLength(1);
      // No start this tick: the cap holds every slot back before its launch.
      t.deps.startsPerTick = 0;
      next(5, []);
      expect(runs).toEqual([]);
      expect(record()).toMatchObject([{ role: 'backend-a', task: '4100' }]);
      expect(text(t.out)).not.toContain('late-start wait from');
      // After the grace, with room again, the slot launches once more.
      t.deps.startsPerTick = 1;
      next(11, []);
      expect(text(t.out)).toContain(
        'backend-a: its launch at 2026-12-10T10:00:00.000Z did not start late in 10 minutes: launching again',
      );
      expect(runs).toHaveLength(1);
    });

    test('an issue a refused launch may still take is not started on another slot while its record lives', () => {
      const { t, runs, next } = refusedOnce();
      // Another slot's refused launch for issue 4100, whose late session may
      // still be taken for 30 minutes.
      writeFileSync(
        join(t.deps.paths.root, 'recycle-late-starts.json'),
        JSON.stringify([
          {
            role: 'backend-c',
            at: new Date(NOW).toISOString(),
            team: PROJECT.team,
            task: '4100',
            cwd: '/elsewhere',
            workspace: 'wks_00000000000000cc',
          },
        ]),
      );
      next(2, []);
      expect(runs.filter((args) => args.includes('task=4100'))).toEqual([]);
      // Past the 10-minute grace, the record still holds the issue.
      next(11, []);
      expect(runs.filter((args) => args.includes('task=4100'))).toEqual([]);
      // Past the record's 30 minutes the issue is free again.
      next(31, []);
      expect(runs.filter((args) => args.includes('task=4100'))).toHaveLength(1);
    });

    test('a slot passed over for an issue a refused launch holds starts its next ready issue', () => {
      const t = setup({
        events: [
          ready(4100, { train_priority: true }),
          ready(4101, { train_priority: true }),
        ],
        unseen: true,
        startsPerTick: 1,
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      appendLines(t.deps.paths, t.lines);
      writeFileSync(
        join(t.deps.paths.root, 'recycle-late-starts.json'),
        JSON.stringify([
          {
            role: 'backend-c',
            at: new Date(NOW).toISOString(),
            team: PROJECT.team,
            task: '4100',
            cwd: '/elsewhere',
            workspace: 'wks_00000000000000cc',
          },
        ]),
      );
      t.deps.now = () => at(2);
      recycle(t.deps, t.state);
      const started = t.calls.filter(
        (call) => call[0] === 'paseo' && call[1] === 'run',
      );
      expect(started.map((call) => call.includes('task=4101'))).toEqual([true]);
    });

    test('counts a late session with its launch’s labels as the slot’s own: nothing is launched beside it', () => {
      const { t, runs, record, lateSession, next } = refusedOnce();
      recycle(t.deps, t.state);
      expect(runs).toHaveLength(1);
      const [late] = record();
      expect(late).toMatchObject({ role: 'backend-a', task: '4100' });
      // The late session appears, only in the global listing: the task runner
      // reads it as the slot's session, so the slot is not started again, and
      // the record, which no step needed, ends with the pass.
      next(5, [lateSession('4100', late!.cwd)]);
      expect(runs).toEqual([]);
      expect(text(t.out)).toContain(
        'backend-a: its late-start wait from 2026-12-10T10:00:00.000Z ends: a live session of the slot made since the launch is listed',
      );
      expect(record()).toEqual([]);
      // Past the grace, still nothing beside it.
      next(15, [lateSession('4100', late!.cwd)]);
      expect(runs).toEqual([]);
      expect(text(t.out)).not.toContain('started backend-a:');
    });
  });

  test.each(['auto', 'bypassPermissions', 'confirmed first failure'])(
    'decides free seats after two due builders (%s)',
    (scenario) => {
      const failFirst = scenario === 'confirmed first failure';
      const mode = failFirst ? 'auto' : scenario;
      const other = 'bbbbbbbb-1111-4222-8333-444444444444';
      const t = revivalTick(['backend-b', 'frontend-a'], {
        events: [
          ready(4098, {
            claimed_by: 'backend-b:bbbbbbbb',
            claimed_at: '2026-12-10T08:00:00Z',
          }),
          {
            subject: 'agent:backend-b',
            state: 'gone',
            by: 'collector:paseo',
            fields: { agent: other, status: 'closed', heartbeats: 1 },
          },
          ready(4100, { task_role: 'frontend', train_priority: true }),
        ],
        sessions: [
          {
            id: other,
            role: 'backend-b',
            status: 'closed',
            task: '4098',
            mode,
          },
        ],
        rows: { 'backend-b': other },
        startsPerTick: mode === 'auto' ? 1 : 3,
      });
      const refused = mode !== 'auto';
      if (failFirst) {
        const run = t.deps.run;
        t.deps.run = (command, args, options) => {
          const response = run(command, args, options);
          return command === 'paseo' &&
            args[0] === 'run' &&
            args.includes('role=backend-a')
            ? { code: 1, stdout: '', stderr: 'launch rejected' }
            : response;
        };
      }
      expect(recycle(t.deps, t.state)).toBe(
        // A refused launch waits for a late start instead of failing.
        refused ? 'refused' : 'done',
      );
      expect(
        runs(t.calls).map((call) =>
          call.find((arg) => arg.startsWith('role=')),
        ),
      ).toEqual(
        refused ? ['role=backend-a'] : ['role=backend-a', 'role=backend-b'],
      );
      if (failFirst) {
        expect(archives(t.calls)).toEqual([['paseo', 'archive', other]]);
        // Kept while the refused launch may still start late.
        expect(t.calls).not.toContainEqual([
          'paseo',
          'workspace',
          'archive',
          NEW_WORKSPACE,
        ]);
        expect(text(t.out)).toContain('recycled backend-b:');
        expect(text(t.out)).toContain(
          'not started: frontend-a: 1 sessions were started this tick, the most one tick starts is 1',
        );
      } else if (refused) {
        expect(text(t.out)).toContain('recycled backend-a:');
        expect(text(t.out)).toContain(
          'REFUSED: backend-b: its mode bypassPermissions is not in the reviewed list',
        );
        expect(text(t.out)).toContain(
          'not started: frontend-a: a replacement was refused',
        );
      } else {
        expect(text(t.out)).toContain('recycled backend-a:');
        expect(text(t.out)).toContain(
          'not started: frontend-a: 2 sessions were started this tick, the most one tick starts is 1',
        );
      }
    },
  );

  test('logs dry-mode start decisions for free seats in the same tick that plans a revival', () => {
    const t = revivalTick(['backend-b'], { mode: 'dry' });
    expect(recycle(t.deps, t.state)).toBe('dry');
    expect(runs(t.calls)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).toContain('DRY: would archive 3c7d9fd3');
    expect(text(t.out)).toContain(
      'DRY: would start a fresh backend-b session for issue 4100',
    );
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

    test('a measurement goes to the lead once when measurementSelfPost is off, and is dropped by default', () => {
      withTracker(3878, () => {
        const off = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
        });
        off.deps.notices = { measurementSelfPost: false };
        off.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(off.deps, off.state);
        expect(archives(off.calls)).toEqual([['paseo', 'archive', OLD]]);
        const told = leadSends(off.calls);
        expect(told).toHaveLength(1);
        expect(told[0]![3]).toContain(
          'MEASUREMENT: backend-a finished issue #4099',
        );
        expect(told[0]![3]).toContain('verification tracker #3878');
        expect(told[0]![3]).toContain('issuecomment-900');

        const on = setup({
          events: [closedClaim],
          sessions: [idle()],
          cooldowns: only,
          ownerComments: [measurement],
        });
        on.deps.now = () => new Date('2026-12-10T10:00:00Z');
        recycle(on.deps, on.state);
        expect(archives(on.calls)).toEqual([['paseo', 'archive', OLD]]);
        expect(leadSends(on.calls)).toEqual([]);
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
        t.deps.notices = { measurementSelfPost: false };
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
        t.deps.notices = { measurementSelfPost: false };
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
        t.deps.notices = { measurementSelfPost: false };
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

  test('a pending permission keeps a finished builder in its slot even past the hard stop', () => {
    const t = setup({
      rows: { 'backend-a': OLD },
      active: { [OLD]: 120 * 60 * 60 * 1000 },
      events: [
        {
          subject: 'issue:4099',
          state: 'closed',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
        },
        ready(4100),
      ],
      sessions: [idle()],
      cooldowns: only,
    });
    const runtime = createPaseoRuntime(t.deps.run);
    const send = vi.fn<typeof runtime.send>(() => ({
      delivered: false,
      error: 'lead unavailable',
    }));
    t.deps.runtime = {
      ...runtime,
      send,
      pendingRequests: () => [
        { agentId: OLD, id: 'ask-1', name: 'Bash', description: '-' },
      ],
    };
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    recycle(t.deps, current(t.deps.paths));
    expect(archives(t.calls)).toEqual([]);
    expect(runs(t.calls)).toEqual([]);
    expect(send.mock.calls.some(([id]) => id === OLD)).toBe(false);
    expect(
      send.mock.calls.some(([, text]) => text.includes('issue #4099')),
    ).toBe(true);
    expect(
      readFileSync(join(t.deps.paths.root, 'roster.md'), 'utf8'),
    ).toContain(OLD);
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

  // The step that needs this archive (the claim release, the desk notice,
  // the workspace) is redone by the next pass while the session stays
  // listed, so a failure is reported at once and nothing is left pending.
  test('its claimed issue is closed, but the archive fails: the pass fails at once and nothing is left pending', () => {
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
      archiveFails: true,
    });
    expect(recycle(t.deps, t.state)).toBe('failed');
    expect(text(t.out)).toContain(
      'backend-a: 3c7d9fd3 could NOT be archived: archive it by hand',
    );
    expect(text(t.out)).not.toContain('is not archived yet');
    expect(
      existsSync(join(t.deps.paths.root, 'recycle-pending-archives.json')),
    ).toBe(false);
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

  function expiredCase(options: Options = {}) {
    const t = setup({
      events: [
        {
          ...ready(4099, { claimed_by: OLD_WRITER }),
          claimUntil: '2026-12-10T09:00:00Z',
        },
      ],
      sessions: [idle()],
      cooldowns: only,
      ...options,
    });
    const cwd = join(t.program, 'wt-old');
    const sends = (id: string) =>
      t.calls.filter((call) => call[1] === 'send' && call[2] === id);
    const pass = () => recycle(t.deps, t.state);
    return { ...t, cwd, sends, pass };
  }

  test.each([
    'outside',
    'checkout',
    'mismatch',
    'nonrepo',
    'subdir',
    'foreign gitdir',
    'closed',
    'peer',
    'changed',
    'moved',
    'failed',
    'dry',
    'timeout',
    'shortened',
  ])('save request respects %s', (kind) => {
    const t = expiredCase({
      folder: kind === 'outside' || kind === 'checkout' ? kind : 'own',
      sessions: [
        idle({ status: kind === 'closed' ? 'closed' : 'idle' }),
        ...(kind === 'peer' ? [idle({ id: NEW, status: 'running' })] : []),
      ],
      mode: kind === 'dry' ? 'dry' : 'on',
    });
    const cwd = t.cwd;
    if (kind !== 'nonrepo')
      execFileSync('git', ['init', '-q'], {
        cwd: kind === 'subdir' ? t.program : cwd,
      });
    if (kind === 'foreign gitdir') {
      const elsewhere = testTempDir('foreign-git-');
      execFileSync(
        'git',
        ['init', '-q', '--separate-git-dir', join(elsewhere, 'git')],
        { cwd: t.newTree },
      );
      writeFileSync(join(t.newTree, 'file'), 'work');
    }
    writeFileSync(join(cwd, 'work'), 'work');
    let inspections = 0;
    let attempts = 0;
    const run = t.deps.run;
    t.deps.run = (command, args, opts) => {
      if (command === 'paseo' && args[0] === 'send' && args[1] === OLD) {
        attempts++;
        if (kind === 'failed')
          return { code: 1, stdout: '', stderr: 'offline' };
      }
      const result = run(command, args, opts);
      if (command === 'paseo' && args[0] === 'ls' && kind === 'foreign gitdir')
        return { ...result, stdout: result.stdout.replaceAll(cwd, t.newTree) };
      if (
        command === 'paseo' &&
        args[0] === 'ls' &&
        (kind === 'shortened' || kind === 'mismatch')
      )
        return {
          ...result,
          stdout: result.stdout.replaceAll(
            cwd,
            kind === 'shortened' ? '~/' + relative(homedir(), cwd) : t.newTree,
          ),
        };
      if (command === 'paseo' && args[0] === 'inspect' && args[1] === OLD) {
        const row = JSON.parse(result.stdout) as Inspected;
        if (kind === 'changed' && ++inspections === 2) row.UpdatedAt = NOW;
        if (
          kind === 'foreign gitdir' ||
          (kind === 'moved' && ++inspections > 1)
        )
          row.Cwd = t.newTree;
        return { ...result, stdout: JSON.stringify(row) };
      }
      return result;
    };
    t.pass();
    expect(archives(t.calls)).toEqual([]);
    expect(attempts).toBe(
      ['shortened', 'failed', 'timeout'].includes(kind) ? 1 : 0,
    );
    if (kind === 'timeout' || kind === 'failed') {
      t.pass();
      expect(attempts).toBe(1);
      expect(t.sends(LEAD)).toHaveLength(kind === 'failed' ? 1 : 0);
      t.deps.now = () => new Date('2026-12-10T10:30:00Z');
      t.pass();
      t.pass();
      expect(t.sends(LEAD)).toHaveLength(1);
      expect(t.sends(LEAD)[0]?.[3]).toContain('BLOCKED:');
      expect(attempts).toBe(1);
    } else if (kind === 'changed') {
      expect(t.sends(LEAD)).toHaveLength(0);
      t.pass();
      expect(attempts).toBe(1);
      expect(t.sends(LEAD)).toHaveLength(0);
    } else if (kind === 'dry') expect(t.sends(LEAD)).toHaveLength(0);
    else if (kind !== 'shortened' && kind !== 'peer')
      expect(t.sends(LEAD)).toHaveLength(1);
  });

  test('recovery ignores inherited Git overrides and disables repository fsmonitor and optional index writes', () => {
    const t = expiredCase();
    const cwd = t.cwd;
    execFileSync('git', ['init', '-q'], { cwd });
    const hook = join(cwd, 'monitor');
    writeFileSync(hook, '#!/bin/sh\ntouch invoked\n', { mode: 0o755 });
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd });
    execFileSync('git', ['add', 'monitor'], { cwd });
    rmSync(join(cwd, 'invoked'), { force: true });
    const index = join(cwd, '.git', 'index');
    const before = readFileSync(index);
    vi.stubEnv('GIT_DIR', join(t.program, 'wrong'));
    vi.stubEnv('GIT_CONFIG_PARAMETERS', 'invalid');
    try {
      t.pass();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(t.sends(OLD)).toHaveLength(1);
    expect(existsSync(join(cwd, 'invoked'))).toBe(false);
    expect(readFileSync(index)).toEqual(before);
    expect(existsSync(index + '.lock')).toBe(false);
  });

  test.each(['reassigned', 'new attempt', 'later', 'closed'])(
    'wake under lock preserves %s claim',
    (kind) => {
      const t = setup({
        events: [
          {
            ...ready(4099, {
              claimed_by:
                kind === 'reassigned' ? 'backend-b:1234abcd' : OLD_WRITER,
            }),
            state: kind === 'closed' ? 'closed' : 'open',
            claimUntil:
              kind === 'later'
                ? '2026-12-10T16:00:00Z'
                : '2026-12-10T11:00:00Z',
          },
        ],
      });
      appendLines(t.deps.paths, t.lines);
      const before = current(t.deps.paths).subjects['issue:4099']!;
      expect(
        saveIdle(
          t.deps,
          'backend-a',
          {
            session: OLD,
            issue: '4099',
            claimedAt:
              kind === 'new attempt' ? NOW : String(before.fields.claimed_at),
          },
          true,
        ),
      ).toBe(true);
      const after = current(t.deps.paths).subjects['issue:4099']!;
      expect(after.fields.claim_until).toBe(before.fields.claim_until);
      expect(after.fields.claimed_by).toBe(before.fields.claimed_by);
    },
  );

  test.each(['dirty', 'unpushed', 'reassigned'])(
    'a stale collector after a wake protects %s work',
    (kind) => {
      const t = setup({
        events: [
          {
            ...ready(4099, {
              claimed_by:
                kind === 'reassigned' ? 'backend-b:1234abcd' : OLD_WRITER,
            }),
            claimUntil: '2026-12-10T09:00:00Z',
          },
        ],
        sessions: [idle({ updated: '2026-12-10T09:59:00Z' })],
        cooldowns: only,
      });
      const cwd = join(t.program, 'wt-old');
      execFileSync('git', ['init', '-q'], { cwd });
      execFileSync('git', ['checkout', '-qb', 'backend-a/issue-4099'], {
        cwd,
      });
      writeFileSync(join(cwd, 'work'), 'saved locally');
      if (kind === 'unpushed') {
        execFileSync('git', ['add', 'work'], { cwd });
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.org',
            'commit',
            '-qm',
            'local',
          ],
          { cwd },
        );
      }
      expect(recycle(t.deps, t.state)).toBe('idle');
      expect(archives(t.calls)).toEqual([]);
      expect(text(t.out)).toContain('woke session:');
      expect(text(t.out)).toContain(
        'worktree ' + (kind === 'reassigned' ? 'dirty' : kind),
      );
    },
  );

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
      const cwd = join(t.program, 'wt-old');
      execFileSync('git', ['init', '-q'], { cwd });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.org',
          'commit',
          '--allow-empty',
          '-qm',
          'base',
        ],
        { cwd },
      );
      execFileSync(
        'git',
        ['push', '-q', '.', 'HEAD:refs/remotes/origin/main'],
        { cwd },
      );
      expect(recycle(t.deps, t.state)).toBe('done');
      expect(archives(t.calls)).toEqual([['paseo', 'archive', OLD]]);
      expect(text(t.out)).toContain(
        'archived backend-a (3c7d9fd3): its task is finished: it holds no claim on issue 4099 (handed back, never taken, or past its TTL); worktree clean and pushed',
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

  test('an archive still visible in the list counts once through the cost book', () => {
    const restore = activeOutcomes({ claude: { ceilingPct: 60 } });
    try {
      const t = setup({
        events: [closedClaim, ready(4100)],
        sessions: [idle()],
        staleList: true,
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
      });
      recycle(t.deps, t.state);
      expect(archives(t.calls)).toHaveLength(1);
      expect(text(t.out)).toContain('outcomes on issue 4100: claude/');
      expect(runs(t.calls)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('rebuilds from an already booked archive while the listing catches up', () => {
    const restore = activeOutcomes({ claude: { ceilingPct: 60 } });
    try {
      const first = setup({ events: [closedClaim], sessions: [idle()] });
      recycle(first.deps, first.state);
      const costs = JSON.parse(
        readFileSync(join(first.home, 'task-costs.json'), 'utf8'),
      ) as CostBook;
      expect(costs.finished[OLD]?.provider).toBe('claude');
      const t = setup({
        costs,
        events: [ready(4100)],
        sessions: [idle({ status: 'running' })],
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
      });
      recycle(t.deps, t.state);
      expect(text(t.out)).toContain('outcomes on issue 4100: claude/');
      expect(runs(t.calls)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('a simulated archive retains its share in the dry pass', () => {
    const restore = activeOutcomes({ claude: { ceilingPct: 40 } });
    try {
      const t = setup({
        mode: 'dry',
        events: [closedClaim, ready(4100)],
        sessions: [idle()],
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
      });
      recycle(t.deps, t.state);
      expect(text(t.out)).toContain(
        'outcomes on issue 4100: no eligible provider within ceilings',
      );
    } finally {
      restore();
    }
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
    expect(ownWorkspace(old, [old], place([inside, undefined]))).toEqual({
      stays: 'the workspace list gives no folder',
    });
    const adjacent = join(roots[0]!, 'adjacent');
    mkdirSync(adjacent);
    expect(ownWorkspace(old, [old], place([inside, adjacent]))).toEqual({
      stays: 'the workspace folders disagree',
    });
    const subdir = join(inside, 'nested');
    mkdirSync(subdir);
    const guest = {
      ...old,
      id: 'abcdef12',
      workspaceId: 'ws-0123456789ab',
      cwd: subdir,
    };
    expect(ownWorkspace(old, [old, guest], place([inside]))).toEqual({
      stays: 'session abcdef12 also runs in it',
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

    test('a pull request of an earlier task, left by another session, does not hold a session whose own task is open', () => {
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
      // Its own claim keeps it, not the earlier task's pull request.
      expect(archived(t)).toBe(false);
      expect(text(t.out)).toContain('it holds the claim on issue 4099');
      expect(text(t.out)).not.toContain('its pull request #4200');
    });

    test('nor one whose own open task it handed back: it is finished, not held for the other task', () => {
      const t = setup({
        events: [
          ready(4099),
          ready(4000),
          pr({ owner: OTHER, refs: ['issue:4000'] }),
        ],
        sessions: [idle()],
        cooldowns: only,
      });
      recycle(t.deps, t.state);
      expect(archived(t)).toBe(true);
      expect(text(t.out)).not.toContain('its pull request #4200');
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
      expect(text(t.out)).not.toContain(
        'builder sessions run, the builder limit is',
      );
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
  /**
   * Handed back by the old session: it holds no claim. A claim that only
   * passed its TTL still holds through the closed session's own open pull
   * request (claims.ts claimantHolds), so it is not this.
   */
  const lapsed: Event = {
    subject: 'issue:4099',
    state: 'open',
    fields: { task_role: 'backend', claimed_by: null },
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
    expect(t.out).toContain(
      'archived backend-a (3c7d9fd3): its task is finished: it closed holding no claim on issue 4099 and left its pull request #4200 (review) open',
    );
    expect(text(t.out)).not.toContain('its owner marker still naming it');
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
    expect(t.out).toContain(
      `archived backend-a (3c7d9fd3): its task is finished: it closed holding no claim on issue 4099 and left its pull request ${FACTORY.repo}#245 open`,
    );
    expect(text(t.out)).not.toContain('its owner marker still naming it');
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
        {
          ...lapsed,
          fields: { ...lapsed.fields, claimed_by: OLD_WRITER },
          claimUntil: '2026-12-10T12:00:00Z',
        },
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
    const prompt = (calls: string[][]) => runs(calls)[0]!.at(-1)!;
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

    test.each([
      [
        "is not resumed on this slot while another slot's refused launch may still take it",
        'before the pass',
      ],
      ['is resumed on this slot with no such launch', undefined],
    ])('a left task %s', (_, held) => {
      const t = setup({
        events: [lapsed, review, seen('2026-12-10T09:30:00Z')],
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
      // backend-c's launch for issue 4099 was refused a minute ago.
      const hold = () =>
        writeFileSync(
          join(t.deps.paths.root, 'recycle-late-starts.json'),
          JSON.stringify([
            {
              role: 'backend-c',
              at: new Date(Date.parse(NOW) - 60_000).toISOString(),
              team: PROJECT.team,
              task: '4099',
              cwd: '/elsewhere',
              workspace: 'wks_00000000000000cc',
            },
          ]),
        );
      if (held === 'before the pass') hold();
      pass(t);
      expect(
        runs(t.calls).filter((args) =>
          args.includes(`${PRODUCT.labels.taskSession}=4099`),
        ),
      ).toHaveLength(held ? 0 : 1);
    });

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
          expect(call.at(-1)).not.toContain('First run `crewmill-task adopt');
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
        'backend-a (3c7d9fd3) also left factory-pr:245 open on issue 4099: its owner markers were cleared for adoption',
      );
    });

    describe('clears owner markers and releases claims on archive so the next tick adopts the PR (issue 314)', () => {
      const OTHER = '5d5d5d5d-9528-445d-b6e5-d61790acb7e6';
      const patchCalls = (calls: string[][]) =>
        calls.filter(
          (call) =>
            call[0] === 'gh' &&
            call[1] === 'api' &&
            call[2] === '--method' &&
            call[3] === 'PATCH',
        );
      /** Record that the old draft already got its one quiet wake before the grace period. */
      const wokeDraft = (...draftKeys: string[]): Event => ({
        subject: 'agent:backend-a',
        by: 'collector:recycle',
        fields: {
          draft_wake: {
            session: OLD,
            drafts: [...draftKeys].sort().join(','),
            at: Date.parse('2026-12-10T09:20:00Z'),
            quiet: true,
          },
        },
      });
      const draftReview: Event = {
        subject: 'pr:4200',
        state: 'draft',
        fields: {
          owner_role: 'backend-a',
          owner: OLD,
          branch: 'backend-a/issue-4099-20261210-0800',
          refs: ['issue:4099'],
        },
      };

      test('archive with an open draft product PR clears markers and claim, and the next tick adopts it', () => {
        const draftBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\n## Proof plan\n\n- Run the spec.\n\nCloses #4099\n`;
        const t = setup({
          events: [
            lapsed,
            draftReview,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          // Hold starts on tick 1 so the fresh session starts on tick 2 from persisted state.
          startsPerTick: 0,
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              body: draftBody,
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toHaveLength(1);
        expect(patchCalls(t.calls)[0]![4]).toBe(
          `repos/${PRODUCT_REPO}/pulls/4200`,
        );
        // The clear stamps this project's line (issue 342).
        expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
          `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\n## Proof plan\n\n- Run the spec.\n\nCloses #4099\n`,
        );
        const afterTick1 = current(t.deps.paths);
        expect(afterTick1.subjects['pr:4200']?.fields.owner).toBeUndefined();
        expect(
          afterTick1.subjects['pr:4200']?.fields.owner_role,
        ).toBeUndefined();
        expect(unownedPull(afterTick1.subjects['pr:4200']!)).toBe(true);
        expect(
          afterTick1.subjects['issue:4099']?.fields.claimed_by,
        ).toBeUndefined();
        // It had handed the claim back (`lapsed`), so the archive releases
        // nothing: a claim that only passed its TTL would still hold here.
        expect(
          afterTick1.subjects['issue:4099']?.fields.released_claim,
        ).toBeUndefined();
        expect(runs(t.calls)).toEqual([]);

        // Tick 2: the archived session is gone; a fresh session starts and adopts pr:4200.
        t.deps.startsPerTick = 1;
        t.deps.now = () => new Date('2026-12-10T10:10:00Z');
        expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
        expect(runs(t.calls)).toHaveLength(1);
        expect(runs(t.calls)[0]).toContain(
          `${PRODUCT.labels.taskSession}=4099`,
        );
        expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4200');

        // The fresh session adopts pr:4200 via adoptPull, and product CI notices reach NEW.
        writeFileSync(
          join(t.home, 'roster.md'),
          [
            '## Roster',
            '| Role | Agent ID | Model |',
            '| --- | --- | --- |',
            `| Lead | ${LEAD} | Claude |`,
            `| Backend A | ${NEW} | Claude (task #4099) |`,
            '',
          ].join('\n'),
        );
        const adoptRun: Deps['run'] = (command, args, opts) => {
          if (command === 'paseo' && args[0] === 'ls')
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  id: NEW,
                  status: 'running',
                  labels: {
                    team: PROJECT.team,
                    role: 'backend-a',
                    task: '4099',
                  },
                },
              ]),
              stderr: '',
            };
          return t.deps.run(command, args, opts);
        };
        const adoptedErr: string[] = [];
        expect(
          adoptPull({
            paths: t.deps.paths,
            now: () => new Date('2026-12-10T10:11:00Z'),
            run: adoptRun,
            by: `backend-a:${NEW.slice(0, 8)}`,
            actor: NEW,
            pr: '4200',
            out: () => {},
            err: (line) => adoptedErr.push(line),
          }),
        ).toBe(0);
        expect(adoptedErr).toEqual([]);
        const adoptedBody = t.pullBodies.get(`${PRODUCT_REPO}#4200`) ?? '';
        expect(adoptedBody).toContain(`<!-- factory-owner: ${NEW} -->`);
        expect(adoptedBody).toContain('<!-- factory-owner-role: backend-a -->');
        expect(
          current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
        ).toBe(`backend-a:${NEW.slice(0, 8)}`);

        const deliveries: [string, string][] = [];
        const checkRun: Deps['run'] = (command, args, opts) => {
          if (command === 'gh' && args[0] === 'api') {
            if (args[1] === 'rate_limit')
              return {
                code: 0,
                stdout: JSON.stringify({
                  resources: {
                    core: {
                      remaining: 4500,
                      limit: 5000,
                      reset: Math.floor(
                        Date.parse('2026-12-10T11:00:00Z') / 1000,
                      ),
                    },
                  },
                }),
                stderr: '',
              };
            if (args[1]?.includes('/jobs?per_page=100'))
              return {
                code: 0,
                stdout: JSON.stringify({
                  jobs: [
                    {
                      name: 'Draft checks',
                      status: 'completed',
                      conclusion: 'success',
                    },
                  ],
                  total_count: 1,
                }),
                stderr: '',
              };
            if (
              args[1]?.includes('/actions/workflows/') &&
              args[1].includes('/runs?')
            )
              return {
                code: 0,
                stdout: JSON.stringify({
                  workflow_runs: args[1].includes(PRODUCT_REPO)
                    ? [
                        {
                          id: 901,
                          run_attempt: 1,
                          event: 'pull_request',
                          head_sha: HEAD,
                          head_branch: 'backend-a/issue-4099-20261210-0800',
                          head_repository: { full_name: PRODUCT_REPO },
                          status: 'completed',
                          conclusion: 'success',
                          pull_requests: [],
                          html_url: `https://github.com/${PRODUCT_REPO}/actions/runs/901`,
                          updated_at: '2026-12-10T10:12:00Z',
                        },
                      ]
                    : [],
                }),
                stderr: '',
              };
          }
          return t.deps.run(command, args, opts);
        };
        expect(
          prCheckNotices({
            run: checkRun,
            stateFile: join(t.home, 'deliveries.json'),
            owners: new Set([NEW]),
            out: () => {},
            notify: (id, message) => {
              deliveries.push([id, message]);
              return true;
            },
          }),
        ).toBe(true);
        expect(deliveries).toHaveLength(1);
        expect(deliveries[0]![0]).toBe(NEW);
        expect(deliveries[0]![1]).toContain(`${PRODUCT_REPO}#4200`);
      });

      test('factory PR owned by a product seat: archive clears markers, next tick adopts it, and merge job notice reaches the new session', () => {
        const factoryBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nFixes: ${PRODUCT_REPO}#4099\n`;
        const t = setup({
          events: [
            lapsed,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${FACTORY.repo}#245`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          startsPerTick: 0,
          pulls: [
            {
              factory: true,
              number: 245,
              branch: 'backend-a/issue-4099-factory',
              owner: OLD,
              ownerRole: 'backend-a',
              body: factoryBody,
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toHaveLength(1);
        expect(patchCalls(t.calls)[0]![4]).toBe(
          `repos/${FACTORY.repo}/pulls/245`,
        );
        expect(t.pullBodies.get(`${FACTORY.repo}#245`)).toBe(
          `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nFixes: ${PRODUCT_REPO}#4099\n`,
        );
        expect(
          current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
        ).toBeUndefined();
        expect(runs(t.calls)).toEqual([]);

        // Tick 2 starts a fresh session for issue 4099 pointing at factory-pr:245.
        t.deps.startsPerTick = 1;
        t.deps.now = () => new Date('2026-12-10T10:10:00Z');
        expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
        expect(runs(t.calls)).toHaveLength(1);
        expect(prompt(t.calls)).toContain('crewmill-task adopt factory-pr:245');

        // The fresh session adopts factory-pr:245 via adoptPull.
        writeFileSync(
          join(t.home, 'roster.md'),
          [
            '## Roster',
            '| Role | Agent ID | Model |',
            '| --- | --- | --- |',
            `| Lead | ${LEAD} | Claude |`,
            `| Backend A | ${NEW} | Claude (task #4099) |`,
            '',
          ].join('\n'),
        );
        const adoptRun: Deps['run'] = (command, args, opts) => {
          if (command === 'paseo' && args[0] === 'ls')
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  id: NEW,
                  status: 'running',
                  labels: {
                    team: PROJECT.team,
                    role: 'backend-a',
                    task: '4099',
                  },
                },
              ]),
              stderr: '',
            };
          return t.deps.run(command, args, opts);
        };
        const adoptedOut: string[] = [];
        const adoptedErr: string[] = [];
        expect(
          adoptPull({
            paths: t.deps.paths,
            now: () => new Date('2026-12-10T10:11:00Z'),
            run: adoptRun,
            by: `backend-a:${NEW.slice(0, 8)}`,
            actor: NEW,
            pr: '245',
            factory: true,
            out: (line) => adoptedOut.push(line),
            err: (line) => adoptedErr.push(line),
          }),
        ).toBe(0);
        expect(adoptedErr).toEqual([]);
        const adoptedBody = t.pullBodies.get(`${FACTORY.repo}#245`) ?? '';
        expect(adoptedBody).toContain(`<!-- factory-owner: ${NEW} -->`);
        expect(adoptedBody).toContain('<!-- factory-owner-role: backend-a -->');
        expect(
          current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by,
        ).toBe(`backend-a:${NEW.slice(0, 8)}`);

        // The merge job's next refusal notice reaches NEW, never the dead session or desk.
        writeFileSync(join(t.home, 'factory-merge.on'), '');
        const notified: [string, string][] = [];
        const deskNotices: string[] = [];
        const mergeRun: Deps['run'] = (command, args) => {
          const ok = (stdout: string): RunResult => ({
            code: 0,
            stdout,
            stderr: '',
          });
          if (command !== 'gh' || args[0] !== 'api')
            return { code: 1, stdout: '', stderr: 'unexpected' };
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'rate_limit')
            return ok(
              JSON.stringify({
                resources: {
                  core: {
                    remaining: 4500,
                    limit: 5000,
                    reset: Math.floor(
                      Date.parse('2026-12-10T11:00:00Z') / 1000,
                    ),
                  },
                },
              }),
            );
          const factoryPrRow = {
            number: 245,
            state: 'open',
            draft: false,
            updated_at: '2026-12-10T10:11:00Z',
            created_at: '2026-12-10T08:00:00Z',
            body: adoptedBody,
            labels: [],
            head: {
              sha: HEAD,
              ref: 'backend-a/issue-4099-factory',
              repo: { full_name: FACTORY.repo },
            },
            base: { ref: FACTORY.base },
          };
          if (endpoint.startsWith(`repos/${FACTORY.repo}/pulls?state=open`))
            return ok(JSON.stringify([factoryPrRow]));
          if (endpoint === `repos/${FACTORY.repo}/pulls/245`)
            return ok(JSON.stringify(factoryPrRow));
          if (
            endpoint ===
            `repos/${FACTORY.repo}/issues/245/comments?per_page=100`
          )
            return ok(
              JSON.stringify([
                [
                  {
                    user: { login: FACTORY.reviewerLogin },
                    body: `### G5 review of #245 at ${HEAD}\n\n**APPROVE**\n`,
                  },
                ],
              ]),
            );
          if (endpoint.includes(`/commits/${HEAD}/check-runs?`))
            return ok(
              JSON.stringify({
                check_runs: FACTORY.requiredChecks.map((check) => ({
                  id: 1,
                  name: check.name,
                  head_sha: HEAD,
                  app: check.app,
                  status: 'completed',
                  conclusion: 'success',
                })),
              }),
            );
          if (
            endpoint ===
            `repos/${FACTORY.repo}/compare/${FACTORY.base}...${HEAD}`
          )
            return ok(
              JSON.stringify({
                status: 'ahead',
                behind_by: 0,
                base_commit: { sha: 'b'.repeat(40) },
                files: [
                  {
                    filename: 'scripts/factory/recycle.ts',
                    status: 'modified',
                    additions: 1,
                    deletions: 1,
                    patch: '@@ -1,1 +1,1 @@\n-old\n+new',
                  },
                ],
              }),
            );
          return ok('{}');
        };
        factoryMerge({
          run: mergeRun,
          paths: t.deps.paths,
          now: new Date('2026-12-10T10:12:00Z'),
          write: true,
          project: FACTORY,
          notify: (owner, message) => {
            notified.push([owner, message]);
            return true;
          },
          notifyDesk: (message) => {
            deskNotices.push(message);
            return true;
          },
        });
        expect(deskNotices).toEqual([]);
        expect(notified).toHaveLength(1);
        expect(notified[0]![0]).toBe(NEW);
        expect(notified[0]![1]).toContain(
          `https://github.com/${FACTORY.repo}/pull/245`,
        );
      });

      test('when a builder hands back a blocked issue leaving a draft PR, another slot adopts the cleared product PR via unownedPull once unblocked', () => {
        const draftBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
        const t = setup({
          events: [ready(4099, { blocked_label: true }), draftReview],
          sessions: [
            {
              id: OLD,
              role: 'backend-a',
              status: 'idle',
              task: '4099',
              updated: '2026-12-10T09:30:00Z',
            },
          ],
          rows: { 'backend-a': OLD },
          startsPerTick: 0,
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              body: draftBody,
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
        });
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
          `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
        );
        expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();

        // Once the block lifts, backend-b (after sighting agreement) starts on issue 4099 and adopts pr:4200 via unownedPull.
        expect(
          record(
            t.deps.paths,
            () => ({
              by: 'collector:issues',
              op: 'set',
              subject: 'issue:4099',
              fields: { blocked_label: false },
            }),
            { now: () => new Date('2026-12-10T10:05:00Z') },
          ).written,
        ).toBe(true);
        t.deps.startsPerTick = 1;
        t.deps.now = () => new Date('2026-12-10T10:10:00Z');
        recycle(t.deps, current(t.deps.paths));
        t.deps.now = () => new Date('2026-12-10T10:20:00Z');
        expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
        expect(runs(t.calls)).toHaveLength(1);
        expect(runs(t.calls)[0]).toContain('role=backend-b');
        expect(runs(t.calls)[0]).toContain(
          `${PRODUCT.labels.taskSession}=4099`,
        );
        expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4200');
      });

      test.each([
        ['product PR', false, 4200, `pr:4200`],
        ['factory PR', true, 245, `factory-pr:245`],
      ])(
        'a hold %s keeps its markers and holds back resume on the next tick, then resumes once hold lifts',
        (_name, factory, number, ref) => {
          const repo = factory ? FACTORY.repo : PRODUCT_REPO;
          const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4099\n`;
          const labels = ['hold'];
          const t = setup({
            events: [
              lapsed,
              ...(factory
                ? []
                : [
                    {
                      ...draftReview,
                      fields: { ...draftReview.fields, labels: ['hold'] },
                    },
                  ]),
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${repo}#${number}`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            pulls: [
              {
                factory,
                number,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body,
                draft: true,
                labels,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          // Tick 1: archives OLD, keeps markers, records the left stop, starts nothing.
          expect(pass(t)).toBe('done');
          expect(archivedOld(t)).toBe(true);
          expect(patchCalls(t.calls)).toEqual([]);
          expect(t.pullBodies.get(`${repo}#${number}`)).toBe(body);
          expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
            kind: 'left',
            pull: ref,
          });
          expect(text(t.out)).toContain(
            `kept owner markers on ${ref}: pull request is held`,
          );
          if (!factory)
            expect(
              current(t.deps.paths).subjects['pr:4200']?.fields.owner,
            ).toBe(OLD);
          expect(runs(t.calls)).toEqual([]);

          // Tick 2: still held, so resume stays held back, no BLOCKED notice is sent, and the stop is not dropped.
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(runs(t.calls)).toEqual([]);
          expect(toLead(t.calls)).toEqual([]);
          expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
            kind: 'left',
            pull: ref,
          });

          // Tick 3: once hold is removed (and collected on product PRs), the recorded left stop resumes and adopts the PR.
          labels.length = 0;
          if (!factory)
            expect(
              record(
                t.deps.paths,
                () => ({
                  by: 'collector:prs',
                  op: 'set',
                  subject: 'pr:4200',
                  fields: { labels: [] },
                }),
                { now: () => new Date('2026-12-10T10:15:00Z') },
              ).written,
            ).toBe(true);
          t.deps.now = () => new Date('2026-12-10T10:20:00Z');
          expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
          expect(toLead(t.calls)).toEqual([]);
          expect(runs(t.calls)).toHaveLength(1);
          expect(prompt(t.calls)).toContain(`crewmill-task adopt ${ref}`);
        },
      );

      test('a non-adoptable collected product PR without a hold or queued GitHub label keeps its markers, sends no desk notice, and resumes once adoptable again', () => {
        const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
        const t = setup({
          events: [
            lapsed,
            {
              ...draftReview,
              state: 'queued',
              fields: { ...draftReview.fields, labels: [] },
            },
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              body,
              draft: false,
              labels: [],
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        // Tick 1: archives OLD, keeps markers (collected state is non-adoptable), records left stop, starts nothing.
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toEqual([]);
        expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(body);
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });
        expect(toLead(t.calls)).toEqual([]);

        // Tick 2: still non-adoptable in the fold (despite labels: [] on GitHub), so resume stays held back with zero desk notices.
        t.deps.now = () => new Date('2026-12-10T10:10:00Z');
        recycle(t.deps, current(t.deps.paths));
        expect(runs(t.calls)).toEqual([]);
        expect(toLead(t.calls)).toEqual([]);
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });

        // Tick 3: once collected as draft again, the recorded left stop resumes and adopts pr:4200.
        expect(
          record(
            t.deps.paths,
            () => ({
              by: 'collector:prs',
              op: 'set',
              subject: 'pr:4200',
              state: 'draft',
            }),
            { now: () => new Date('2026-12-10T10:15:00Z') },
          ).written,
        ).toBe(true);
        t.deps.now = () => new Date('2026-12-10T10:20:00Z');
        expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
        expect(toLead(t.calls)).toEqual([]);
        expect(runs(t.calls)).toHaveLength(1);
        expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4200');
      });

      test('a queued left-behind PR keeps its markers, sends no desk notice while queued, and drops its stop once merged', () => {
        const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
        const pulls = [
          {
            number: 4200,
            branch: 'backend-a/issue-4099-20261210-0800',
            owner: OLD,
            ownerRole: 'backend-a',
            body,
            draft: false,
            labels: ['queued'],
          },
        ];
        const t = setup({
          events: [
            lapsed,
            {
              ...draftReview,
              state: 'queued',
              fields: { ...draftReview.fields, labels: ['queued'] },
            },
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls,
          unseen: true,
          cooldowns: only,
        });
        // Tick 1: archives OLD, keeps markers, records the left stop, starts nothing.
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toEqual([]);
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });
        expect(toLead(t.calls)).toEqual([]);

        // Tick 2: still queued, so resume stays held back and no BLOCKED notice is sent to the desk.
        t.deps.now = () => new Date('2026-12-10T10:10:00Z');
        recycle(t.deps, current(t.deps.paths));
        expect(runs(t.calls)).toEqual([]);
        expect(toLead(t.calls)).toEqual([]);
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });

        // Tick 3: once merged (no longer in open pulls), the stop drops with zero desk notices.
        pulls.length = 0;
        t.deps.now = () => new Date('2026-12-10T10:20:00Z');
        recycle(t.deps, current(t.deps.paths));
        expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();
        expect(toLead(t.calls)).toEqual([]);
      });

      test.each([
        [
          'open owner decision on the issue',
          (paths: Deps['paths']) =>
            expect(
              record(
                paths,
                () => ({
                  by: 'lead:12345678',
                  op: 'ask',
                  subject: 'ask:hold-4099',
                  links: ['issue:4099'],
                  fields: {
                    for: 'owner',
                    question: 'Keep this PR?',
                    answer_kind: 'text',
                  },
                }),
                { now: () => new Date(NOW) },
              ).written,
            ).toBe(true),
        ],
        [
          'open lead decision on the issue',
          (paths: Deps['paths']) =>
            expect(
              record(
                paths,
                () => ({
                  by: 'backend-a:3c7d9fd3',
                  op: 'ask',
                  subject: 'ask:lead-4099',
                  links: ['issue:4099'],
                  fields: {
                    for: 'lead',
                    question: 'Scope check?',
                    answer_kind: 'text',
                  },
                }),
                { now: () => new Date(NOW) },
              ).written,
            ).toBe(true),
        ],
        [
          'recorded lead handoff on the issue',
          (paths: Deps['paths']) =>
            expect(
              record(
                paths,
                () => ({
                  by: 'lead:12345678',
                  op: 'set',
                  subject: 'issue:4099',
                  fields: { desk_handoff: 'Waiting on lead review' },
                }),
                { now: () => new Date(NOW) },
              ).written,
            ).toBe(true),
        ],
        [
          'desk-owned hold label on the issue',
          (paths: Deps['paths']) =>
            expect(
              record(
                paths,
                () => ({
                  by: 'collector:desk-issues',
                  op: 'set',
                  subject: 'issue:4099',
                  fields: { desk_label_owned: true },
                }),
                { now: () => new Date(NOW) },
              ).written,
            ).toBe(true),
        ],
        [
          'open decision linked only to the PR',
          (paths: Deps['paths']) =>
            expect(
              record(
                paths,
                () => ({
                  by: 'backend-a:3c7d9fd3',
                  op: 'ask',
                  subject: 'ask:pr-4200',
                  links: ['pr:4200'],
                  fields: {
                    for: 'lead',
                    question: 'Hold this PR for a design check?',
                    answer_kind: 'text',
                  },
                }),
                { now: () => new Date(NOW) },
              ).written,
            ).toBe(true),
        ],
        [
          'open decision linked to multiple issues',
          (paths: Deps['paths']) =>
            expect(
              record(
                paths,
                () => ({
                  by: 'backend-a:3c7d9fd3',
                  op: 'ask',
                  subject: 'ask:multi-4099',
                  links: ['issue:4099', 'issue:4100'],
                  fields: {
                    for: 'owner',
                    question: 'Ship both issues together?',
                    answer_kind: 'text',
                  },
                }),
                { now: () => new Date(NOW) },
              ).written,
            ).toBe(true),
        ],
      ])(
        'a PR held by a %s keeps its markers and holds back resume on the next tick',
        (_name, addHold) => {
          const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          const t = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          appendLines(t.deps.paths, t.lines);
          addHold(t.deps.paths);
          recycle(t.deps, current(t.deps.paths));
          expect(archivedOld(t)).toBe(true);
          expect(patchCalls(t.calls)).toEqual([]);
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(body);
          expect(current(t.deps.paths).subjects['pr:4200']?.fields.owner).toBe(
            OLD,
          );
          expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
            kind: 'left',
            pull: 'pr:4200',
          });
          expect(runs(t.calls)).toEqual([]);

          // Next tick while still held: resume stays held back, no BLOCKED notice is sent, and the stop stays recorded.
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(runs(t.calls)).toEqual([]);
          expect(toLead(t.calls)).toEqual([]);
          expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
            kind: 'left',
            pull: 'pr:4200',
          });
        },
      );

      test('a resumed session second left-behind archive keeps its markers, waits on the desk, and hands back only after the lead clears it', () => {
        const first = 'bbbbbbbb-1111-4222-8333-444444444444';
        const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
        const t = setup({
          events: [
            lapsed,
            draftReview,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              body,
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
          costs: costs({
            [first]: leftStop({
              pull: 'pr:4200',
              startedAt: '2026-12-09T20:00:00Z',
              resumedAt: '2026-12-10T02:00:00Z',
              resumedBy: OLD,
            }),
          }),
        });
        // Tick 1: archives the resumed session, keeps its owner markers (second stop), records the left stop without clearedAt.
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toEqual([]);
        expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(body);
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });
        expect(kept(t.home).hardStops?.[OLD]?.clearedAt).toBeUndefined();
        expect(runs(t.calls)).toEqual([]);

        // Tick 2: stopOverdueTasks tells the desk once ("not resumed again") and starts nothing.
        t.deps.now = () => new Date('2026-12-10T10:10:00Z');
        recycle(t.deps, current(t.deps.paths));
        expect(toLead(t.calls)).toHaveLength(1);
        expect(toLeadText(t.calls)).toContain(
          'Its task was already resumed once after a stop, and it is not resumed again.',
        );
        expect(kept(t.home).hardStops?.[OLD]?.deskAt).toBe(
          '2026-12-10T10:10:00.000Z',
        );
        expect(runs(t.calls)).toEqual([]);

        // Tick 3: stop stays held, no false "lead cleared" drop, no second desk notice, and no restart.
        t.deps.now = () => new Date('2026-12-10T10:20:00Z');
        recycle(t.deps, current(t.deps.paths));
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });
        expect(text(t.out)).not.toContain('the lead cleared the owner marker');
        expect(toLead(t.calls)).toHaveLength(1);
        expect(runs(t.calls)).toEqual([]);

        // Tick 4: after the lead clears the owner marker by hand, the stop drops with the lead hand-off line and a fresh session starts.
        t.pullBodies.set(`${PRODUCT_REPO}#4200`, 'Closes #4099\n');
        record(
          t.deps.paths,
          () => ({
            by: 'collector:prs',
            op: 'set',
            subject: 'pr:4200',
            fields: { owner: null, owner_role: null },
          }),
          { now: () => new Date('2026-12-10T10:25:00Z') },
        );
        t.deps.now = () => new Date('2026-12-10T10:30:00Z');
        recycle(t.deps, current(t.deps.paths));
        expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();
        expect(text(t.out)).toContain(
          "dropped the left-behind backend-a session's stop on issue 4099: the lead cleared the owner marker of its pull request pr:4200 after the desk was told",
        );
      });

      test.each([
        ['product PR via unownedPull', false, 4200, 'pr:4200'],
        ['factory PR via factoryPullStart', true, 245, 'factory-pr:245'],
      ])(
        'a first left-behind stop cleared by recycle whose resume is skipped drops after deskAt so another slot adopts the %s',
        (_name, factory, number, ref) => {
          const repo = factory ? FACTORY.repo : PRODUCT_REPO;
          const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4099\n`;
          const t = setup({
            events: [
              lapsed,
              ...(factory ? [] : [draftReview]),
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${repo}#${number}`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                factory,
                number,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: BUILDERS.filter((slot) => slot !== 'backend-b'),
          });
          // Tick 1: archives OLD, clears the PR's owner markers, and records the left stop with clearedAt.
          expect(pass(t)).toBe('done');
          expect(archivedOld(t)).toBe(true);
          expect(t.pullBodies.get(`${repo}#${number}`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 4099\n`,
          );
          expect(kept(t.home).hardStops?.[OLD]?.clearedAt).toBe(
            '2026-12-10T10:00:00.000Z',
          );

          // Remove OLD's worktree so same-slot resume records resumeSkipped on tick 2.
          rmSync(join(t.program, 'wt-old'), { recursive: true });
          t.deps.startsPerTick = 1;
          t.deps.now = () => new Date('2026-12-10T10:05:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(kept(t.home).hardStops?.[OLD]?.resumeSkipped).toBe(
            'its worktree is gone',
          );
          expect(runs(t.calls)).toEqual([]);

          // Tick 3: stopOverdueTasks tells the desk why same-slot resume did not start and notes markers are already cleared.
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(toLead(t.calls)).toHaveLength(1);
          expect(toLeadText(t.calls)).toContain(
            'It was not resumed: its worktree is gone.',
          );
          expect(toLeadText(t.calls)).toContain(
            'Its owner markers were already cleared, so another slot can adopt it on the next tick.',
          );
          expect(kept(t.home).hardStops?.[OLD]?.deskAt).toBe(
            '2026-12-10T10:10:00.000Z',
          );
          expect(runs(t.calls)).toEqual([]);

          // Tick 4: stop drops without misattributing the clear to the lead, freeing issue 4099 for sighting.
          t.deps.now = () => new Date('2026-12-10T10:20:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(kept(t.home).hardStops?.[OLD]).toBeUndefined();
          expect(text(t.out)).toContain(
            `dropped the left-behind backend-a session's stop on issue 4099: recycle already cleared the owner markers of its pull request ${ref} and same-slot resume did not start before the desk was told`,
          );
          expect(text(t.out)).not.toContain(
            'the lead cleared the owner marker',
          );

          // Tick 5: after sighting agreement, backend-b starts on issue 4099 and adopts the PR.
          t.deps.now = () => new Date('2026-12-10T10:30:00Z');
          expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
          expect(runs(t.calls)).toHaveLength(1);
          expect(runs(t.calls)[0]).toContain('role=backend-b');
          expect(runs(t.calls)[0]).toContain(
            `${PRODUCT.labels.taskSession}=4099`,
          );
          expect(prompt(t.calls)).toContain(`crewmill-task adopt ${ref}`);
        },
      );

      test('an archived builder whose open lead ask is answered on a later tick resumes and adopts its PR', () => {
        const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
        const t = setup({
          events: [
            lapsed,
            draftReview,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              body,
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        appendLines(t.deps.paths, t.lines);
        expect(
          record(
            t.deps.paths,
            () => ({
              by: 'backend-a:3c7d9fd3',
              op: 'ask',
              subject: 'ask:lead-4099',
              links: ['issue:4099'],
              fields: {
                for: 'lead',
                question: 'Scope check?',
                answer_kind: 'text',
              },
            }),
            { now: () => new Date(NOW) },
          ).written,
        ).toBe(true);

        // Tick 1: archives OLD, keeps markers, records left stop, does not start.
        recycle(t.deps, current(t.deps.paths));
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toEqual([]);
        expect(kept(t.home).hardStops?.[OLD]).toMatchObject({
          kind: 'left',
          pull: 'pr:4200',
        });
        expect(runs(t.calls)).toEqual([]);

        // Lead resolves the ask; the decision clears and the recorded left stop resumes.
        const resolved = record(
          t.deps.paths,
          () => ({
            by: 'lead:12345678',
            op: 'resolve',
            subject: 'ask:lead-4099',
            fields: { answer: 'Proceed with option 1.' },
          }),
          { now: () => new Date('2026-12-10T10:15:00Z') },
        );
        expect(resolved.written).toBe(true);

        // Next tick: decision cleared, so the recorded left stop resumes and adopts pr:4200.
        t.deps.now = () => new Date('2026-12-10T10:20:00Z');
        expect(recycle(t.deps, current(t.deps.paths))).toBe('done');
        expect(runs(t.calls)).toHaveLength(1);
        expect(prompt(t.calls)).toContain('crewmill-task adopt pr:4200');
      });

      test('a held PR with a live claim leaves the claim untouched, and respects a custom FACTORY.holdLabel', () => {
        const liveClaimed: Event = {
          subject: 'issue:4099',
          state: 'open',
          fields: { task_role: 'backend', claimed_by: OLD_WRITER },
          claimUntil: '2026-12-10T12:00:00Z',
        };
        const t = setup({
          events: [liveClaimed],
          pulls: [
            {
              factory: true,
              number: 245,
              branch: 'backend-a/issue-4099-factory',
              owner: OLD,
              ownerRole: 'backend-a',
              draft: true,
              labels: ['do-not-merge'],
            },
          ],
        });
        appendLines(t.deps.paths, t.lines);
        const holdSpy = vi
          .spyOn(FACTORY, 'holdLabel', 'get')
          .mockReturnValue('do-not-merge');
        expect(isHeldPull(FACTORY.repo, [{ name: 'do-not-merge' }])).toBe(true);
        expect(isHeldPull(PRODUCT_REPO, [{ name: 'do-not-merge' }])).toBe(
          false,
        );
        const cleanup = clearArchivedOwnerPulls(
          t.deps,
          current(t.deps.paths),
          'backend-a',
          OLD,
          '4099',
          openTaskPulls(t.deps.run),
        );
        holdSpy.mockRestore();
        expect(cleanup.held.has('factory-pr:245')).toBe(true);
        expect(cleanup.cleared.size).toBe(0);
        expect(patchCalls(t.calls)).toEqual([]);
        const issueFields = current(t.deps.paths).subjects['issue:4099']
          ?.fields;
        expect(issueFields?.claimed_by).toBe(OLD_WRITER);
        expect(issueFields?.released_claim).toBeUndefined();
      });

      test('a PR owned by another live session is untouched, including when adopted concurrently before PATCH', () => {
        const otherBody = `<!-- factory-owner: ${OTHER} -->\n<!-- factory-owner-role: backend-b -->\n\nCloses #4099\n`;
        const t = setup({
          events: [
            lapsed,
            {
              ...draftReview,
              fields: {
                ...draftReview.fields,
                owner: OTHER,
                owner_role: 'backend-b',
              },
            },
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [
            closed('2026-12-10T09:30:00Z'),
            {
              id: OTHER,
              role: 'backend-b',
              task: '4099',
              status: 'running',
              created: '2026-12-10T09:40:00Z',
            },
          ],
          rows: { 'backend-a': OLD, 'backend-b': OTHER },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OTHER,
              ownerRole: 'backend-b',
              body: otherBody,
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        expect(pass(t)).toBe('done');
        expect(archivedOld(t)).toBe(true);
        expect(patchCalls(t.calls)).toEqual([]);
        expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(otherBody);
        expect(current(t.deps.paths).subjects['pr:4200']?.fields.owner).toBe(
          OTHER,
        );

        // Concurrent adoption between list and locked GET: fresh GET runs under the
        // state lock (serialized with adoptPull) and sees OTHER, so no PATCH runs.
        const raced = setup({
          events: [
            lapsed,
            draftReview,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        let lockedAtGet = false;
        const baseRun = raced.deps.run;
        raced.deps.run = (command, args, opts) => {
          if (
            command === 'gh' &&
            args[0] === 'api' &&
            args[1] === `repos/${PRODUCT_REPO}/pulls/4200`
          ) {
            lockedAtGet = existsSync(raced.deps.paths.lock);
            raced.pullBodies.set(`${PRODUCT_REPO}#4200`, otherBody);
          }
          return baseRun(command, args, opts);
        };
        expect(pass(raced)).toBe('done');
        expect(lockedAtGet).toBe(true);
        expect(patchCalls(raced.calls)).toEqual([]);
        expect(raced.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(otherBody);
        expect(
          current(raced.deps.paths).subjects['pr:4200']?.fields.owner,
        ).toBe(OLD);

        // Both GET and PATCH hold the state lock, preventing an interleaved adoptPull.
        const locked = setup({
          events: [
            lapsed,
            draftReview,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          startsPerTick: 0,
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              ownerRole: 'backend-a',
              draft: true,
            },
          ],
          unseen: true,
          cooldowns: only,
        });
        const lockStates: Record<string, boolean> = {};
        const lockedRun = locked.deps.run;
        locked.deps.run = (command, args, opts) => {
          if (
            command === 'gh' &&
            args[0] === 'api' &&
            args[1] === `repos/${PRODUCT_REPO}/pulls/4200`
          )
            lockStates.get = existsSync(locked.deps.paths.lock);
          if (
            command === 'gh' &&
            args[0] === 'api' &&
            args[1] === '--method' &&
            args[2] === 'PATCH' &&
            args[3] === `repos/${PRODUCT_REPO}/pulls/4200`
          )
            lockStates.patch = existsSync(locked.deps.paths.lock);
          return lockedRun(command, args, opts);
        };
        expect(pass(locked)).toBe('done');
        expect(lockStates).toEqual({ get: true, patch: true });
      });

      test('when GitHub rejects the PATCH, the fold keeps the marker and logs the manual fallback', () => {
        const t = setup({
          events: [lapsed, review, ready(4100), seen('2026-12-10T09:30:00Z')],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [productPull, factoryPull],
          pullPatchFails: new RegExp(`repos/${FACTORY.repo}/pulls/245`),
          unseen: true,
          cooldowns: only,
        });
        pass(t);
        expect(text(t.out)).toContain(
          'FAILED: backend-a: GitHub did not confirm clearing owner markers on factory-pr:245',
        );
        expect(text(t.out)).toContain(
          'backend-a (3c7d9fd3) also left factory-pr:245 open on issue 4099: its marker still names the archived session; adopt it by hand',
        );
        expect(t.pullBodies.get(`${FACTORY.repo}#245`)).toContain(OLD);
      });

      test('dry mode previews clearing eligible owner markers without patching GitHub', () => {
        const t = setup({
          mode: 'dry',
          events: [
            lapsed,
            draftReview,
            seen('2026-12-10T09:30:00Z'),
            wokeDraft(`${PRODUCT_REPO}#4200`, `${FACTORY.repo}#245`),
          ],
          sessions: [closed('2026-12-10T09:30:00Z')],
          rows: { 'backend-a': OLD },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              draft: true,
            },
            {
              factory: true,
              number: 245,
              branch: 'backend-a/issue-4099-factory',
              owner: OLD,
              draft: true,
              labels: ['hold'],
            },
          ],
          cooldowns: only,
        });
        pass(t);
        expect(patchCalls(t.calls)).toEqual([]);
        expect(text(t.out)).toContain('and clear owner markers on pr:4200');
        expect(text(t.out)).not.toContain('factory-pr:245');

        // Also previews clearing when archiving a finished task where `open` was not fetched (e.g. blocked hand-back).
        const handedBack = setup({
          mode: 'dry',
          events: [ready(4099, { blocked_label: true }), draftReview],
          sessions: [
            {
              id: OLD,
              role: 'backend-a',
              status: 'idle',
              task: '4099',
              updated: '2026-12-10T09:30:00Z',
            },
          ],
          rows: { 'backend-a': OLD },
          pulls: [
            {
              number: 4200,
              branch: 'backend-a/issue-4099-20261210-0800',
              owner: OLD,
              draft: true,
            },
          ],
          cooldowns: only,
        });
        pass(handedBack);
        expect(patchCalls(handedBack.calls)).toEqual([]);
        expect(text(handedBack.out)).toContain(
          'and clear owner markers on pr:4200',
        );
      });

      describe('retrying failed owner-marker clears', () => {
        test.each([
          ['product PR', false, 4200, 'pr:4200'],
          ['factory PR', true, 245, 'factory-pr:245'],
        ])(
          'a transient PATCH failure on tick 1 persists and is retried and cleared on tick 2 (%s)',
          (_label, factory, number, ref) => {
            const repo = factory ? FACTORY.repo : PRODUCT_REPO;
            const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4099\n`;
            let failPatch = true;
            const lockStates: Record<string, boolean> = {};
            const t = setup({
              events: [
                lapsed,
                ...(factory ? [] : [draftReview]),
                seen('2026-12-10T09:30:00Z'),
                wokeDraft(`${repo}#${number}`),
              ],
              sessions: [closed('2026-12-10T09:30:00Z')],
              rows: { 'backend-a': OLD },
              startsPerTick: 0,
              pulls: [
                {
                  factory,
                  number,
                  branch: 'backend-a/issue-4099-20261210-0800',
                  owner: OLD,
                  ownerRole: 'backend-a',
                  body,
                  draft: true,
                },
              ],
              unseen: true,
              cooldowns: only,
            });
            const baseRun = t.deps.run;
            t.deps.run = (command, args, opts) => {
              if (
                command === 'gh' &&
                args[0] === 'api' &&
                args[1] === '--method' &&
                args[2] === 'PATCH' &&
                args[3] === `repos/${repo}/pulls/${number}`
              ) {
                if (failPatch)
                  return { code: 1, stdout: '', stderr: '502 bad gateway' };
                lockStates.patch = existsSync(t.deps.paths.lock);
              }
              if (
                !failPatch &&
                command === 'gh' &&
                args[0] === 'api' &&
                args[1] === `repos/${repo}/pulls/${number}`
              ) {
                lockStates.get = existsSync(t.deps.paths.lock);
              }
              return baseRun(command, args, opts);
            };

            // Tick 1: archives OLD, PATCH fails transiently, persists pending clear.
            expect(pass(t)).toBe('done');
            expect(archivedOld(t)).toBe(true);
            expect(t.pullBodies.get(`${repo}#${number}`)).toBe(body);
            expect(kept(t.home).hardStops?.[OLD]?.clearedAt).toBeUndefined();
            expect(readPendingOwnerClears(t.deps.paths)).toEqual([
              {
                archivedId: OLD,
                slot: 'backend-a',
                issue: '4099',
                scope: 'pulls',
                refs: [ref],
                at: '2026-12-10T10:00:00.000Z',
              },
            ]);

            // Tick 2: PATCH succeeds under recordBatch lock, clears markers, updates clearedAt, drops pending record.
            failPatch = false;
            t.deps.now = () => new Date('2026-12-10T10:10:00Z');
            recycle(t.deps, current(t.deps.paths));
            expect(lockStates).toEqual({ get: true, patch: true });
            expect(t.pullBodies.get(`${repo}#${number}`)).toBe(
              `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 4099\n`,
            );
            if (!factory) {
              expect(
                current(t.deps.paths).subjects[`pr:${number}`]?.fields.owner,
              ).toBeUndefined();
            }
            expect(kept(t.home).hardStops?.[OLD]?.clearedAt).toBe(
              '2026-12-10T10:10:00.000Z',
            );
            expect(readPendingOwnerClears(t.deps.paths)).toEqual([]);
          },
        );

        test('a transient fresh GET failure on tick 1 is persisted and cleared on tick 2', () => {
          const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          let failGet = true;
          const t = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun = t.deps.run;
          t.deps.run = (command, args, opts) => {
            if (
              failGet &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === `repos/${PRODUCT_REPO}/pulls/4200`
            )
              return { code: 1, stdout: '', stderr: '503 service unavailable' };
            return baseRun(command, args, opts);
          };

          expect(pass(t)).toBe('done');
          expect(archivedOld(t)).toBe(true);
          expect(patchCalls(t.calls)).toEqual([]);
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([
            {
              archivedId: OLD,
              slot: 'backend-a',
              issue: '4099',
              scope: 'pulls',
              refs: ['pr:4200'],
              at: '2026-12-10T10:00:00.000Z',
            },
          ]);

          failGet = false;
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
          );
          expect(
            current(t.deps.paths).subjects['pr:4200']?.fields.owner,
          ).toBeUndefined();
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([]);
        });

        test('an unreadable open PR list on tick 1 persists a sweep record and clears on tick 2', () => {
          const body = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          let failList = true;
          const t = setup({
            events: [ready(4099, { blocked_label: true }), draftReview],
            sessions: [
              {
                id: OLD,
                role: 'backend-a',
                status: 'idle',
                task: '4099',
                updated: '2026-12-10T09:30:00Z',
              },
            ],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun = t.deps.run;
          t.deps.run = (command, args, opts) => {
            if (
              failList &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1]?.includes('/pulls?')
            )
              return { code: 1, stdout: '', stderr: 'rate limit' };
            return baseRun(command, args, opts);
          };

          expect(pass(t)).toBe('done');
          expect(archivedOld(t)).toBe(true);
          expect(patchCalls(t.calls)).toEqual([]);
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([
            {
              archivedId: OLD,
              slot: 'backend-a',
              issue: '4099',
              scope: 'all',
              at: '2026-12-10T10:00:00.000Z',
            },
          ]);

          failList = false;
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
          );
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([]);
        });

        test('a pull request adopted by another session before or during retry drops the pending record without patching', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          const adoptedBody = `<!-- factory-owner: ${OTHER} -->\n<!-- factory-owner-role: backend-b -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`;

          // Case 1: Adopted before tick 2's open PR list read.
          let failPatch = true;
          const beforeList = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun1 = beforeList.deps.run;
          beforeList.deps.run = (command, args, opts) => {
            if (
              failPatch &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH'
            )
              return { code: 1, stdout: '', stderr: '500' };
            return baseRun1(command, args, opts);
          };
          expect(pass(beforeList)).toBe('done');
          expect(readPendingOwnerClears(beforeList.deps.paths)).toHaveLength(1);

          failPatch = false;
          const patchesBefore = patchCalls(beforeList.calls).length;
          beforeList.pullBodies.set(`${PRODUCT_REPO}#4200`, adoptedBody);
          beforeList.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(beforeList.deps, current(beforeList.deps.paths));
          expect(patchCalls(beforeList.calls).length).toBe(patchesBefore);
          expect(beforeList.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            adoptedBody,
          );
          expect(readPendingOwnerClears(beforeList.deps.paths)).toEqual([]);

          // Case 2: Adopted concurrently between list and locked fresh GET on tick 2.
          let failPatch2 = true;
          const raced = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun2 = raced.deps.run;
          raced.deps.run = (command, args, opts) => {
            if (
              failPatch2 &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH'
            )
              return { code: 1, stdout: '', stderr: '500' };
            if (
              !failPatch2 &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === `repos/${PRODUCT_REPO}/pulls/4200`
            ) {
              raced.pullBodies.set(`${PRODUCT_REPO}#4200`, adoptedBody);
            }
            return baseRun2(command, args, opts);
          };
          expect(pass(raced)).toBe('done');
          expect(readPendingOwnerClears(raced.deps.paths)).toHaveLength(1);

          failPatch2 = false;
          const patchesBefore2 = patchCalls(raced.calls).length;
          raced.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(raced.deps, current(raced.deps.paths));
          expect(patchCalls(raced.calls).length).toBe(patchesBefore2);
          expect(raced.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            adoptedBody,
          );
          expect(readPendingOwnerClears(raced.deps.paths)).toEqual([]);
        });

        test('a pull request closed before or during retry drops the pending record without patching', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;

          // Case 1: Closed and absent from open PR list on tick 2.
          let failPatch = true;
          let closedInList = false;
          const absent = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun1 = absent.deps.run;
          absent.deps.run = (command, args, opts) => {
            if (
              failPatch &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH'
            )
              return { code: 1, stdout: '', stderr: '500' };
            if (
              closedInList &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1]?.includes('/pulls?')
            )
              return { code: 0, stdout: '[]', stderr: '' };
            return baseRun1(command, args, opts);
          };
          expect(pass(absent)).toBe('done');
          expect(readPendingOwnerClears(absent.deps.paths)).toHaveLength(1);

          failPatch = false;
          closedInList = true;
          const patchesBefore1 = patchCalls(absent.calls).length;
          absent.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(absent.deps, current(absent.deps.paths));
          expect(patchCalls(absent.calls).length).toBe(patchesBefore1);
          expect(readPendingOwnerClears(absent.deps.paths)).toEqual([]);

          // Case 2: Closed concurrently between list and locked fresh GET on tick 2.
          let failPatch2 = true;
          const racedClosed = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun2 = racedClosed.deps.run;
          racedClosed.deps.run = (command, args, opts) => {
            if (
              failPatch2 &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH'
            )
              return { code: 1, stdout: '', stderr: '500' };
            if (
              !failPatch2 &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === `repos/${PRODUCT_REPO}/pulls/4200`
            ) {
              const reply = baseRun2(command, args, opts);
              const parsed = JSON.parse(reply.stdout);
              parsed.state = 'closed';
              return { ...reply, stdout: JSON.stringify(parsed) };
            }
            return baseRun2(command, args, opts);
          };
          expect(pass(racedClosed)).toBe('done');
          expect(readPendingOwnerClears(racedClosed.deps.paths)).toHaveLength(
            1,
          );

          failPatch2 = false;
          const patchesBefore2 = patchCalls(racedClosed.calls).length;
          racedClosed.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(racedClosed.deps, current(racedClosed.deps.paths));
          expect(patchCalls(racedClosed.calls).length).toBe(patchesBefore2);
          expect(readPendingOwnerClears(racedClosed.deps.paths)).toEqual([]);
        });

        test('a pull request held before retry keeps its markers and drops the pending record; a targeted retry keeps another held PR claim', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          let failPatch = true;
          const t = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun = t.deps.run;
          t.deps.run = (command, args, opts) => {
            if (
              failPatch &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH'
            )
              return { code: 1, stdout: '', stderr: '500' };
            return baseRun(command, args, opts);
          };
          expect(pass(t)).toBe('done');
          expect(readPendingOwnerClears(t.deps.paths)).toHaveLength(1);

          // Before tick 2, an owner decision holds issue 4099.
          expect(
            record(
              t.deps.paths,
              () => ({
                by: 'backend-a:3c7d9fd3',
                op: 'ask',
                subject: 'ask:hold-4099',
                links: ['issue:4099'],
                fields: {
                  for: 'owner',
                  question: 'Hold this PR?',
                  answer_kind: 'text',
                },
              }),
              { now: () => new Date('2026-12-10T10:05:00Z') },
            ).written,
          ).toBe(true);

          failPatch = false;
          const patchesBefore = patchCalls(t.calls).length;
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(patchCalls(t.calls).length).toBe(patchesBefore);
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(oldBody);
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([]);

          // Targeted retry of factory-pr:245 (issue 4100) must not release a live claim held by held pr:4200 (issue 4099).
          const liveClaimed: Event = {
            subject: 'issue:4099',
            state: 'open',
            fields: { task_role: 'backend', claimed_by: OLD_WRITER },
            claimUntil: '2026-12-10T12:00:00Z',
          };
          const liveOther: Event = {
            subject: 'issue:4100',
            state: 'open',
            fields: { task_role: 'backend', claimed_by: OLD_WRITER },
            claimUntil: '2026-12-10T12:00:00Z',
          };
          let failFactory = true;
          const mixed = setup({
            events: [liveClaimed, liveOther],
            sessions: [],
            rows: {},
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
                labels: ['hold'],
              },
              {
                factory: true,
                number: 245,
                branch: 'backend-a/issue-4100-factory',
                owner: OLD,
                ownerRole: 'backend-a',
                body: `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4100\n`,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          appendLines(mixed.deps.paths, mixed.lines);
          const mixedBaseRun = mixed.deps.run;
          mixed.deps.run = (command, args, opts) => {
            if (
              failFactory &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH' &&
              args[3] === `repos/${FACTORY.repo}/pulls/245`
            )
              return { code: 1, stdout: '', stderr: '502' };
            return mixedBaseRun(command, args, opts);
          };
          const cleanup = clearArchivedOwnerPulls(
            mixed.deps,
            current(mixed.deps.paths),
            'backend-a',
            OLD,
            '4099',
            openTaskPulls(mixed.deps.run),
          );
          expect(cleanup.held.has('pr:4200')).toBe(true);
          expect(cleanup.failed.has('factory-pr:245')).toBe(true);
          expect(
            current(mixed.deps.paths).subjects['issue:4099']?.fields.claimed_by,
          ).toBe(OLD_WRITER);
          expect(
            current(mixed.deps.paths).subjects['issue:4100']?.fields.claimed_by,
          ).toBe(OLD_WRITER);

          failFactory = false;
          mixed.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(mixed.deps, current(mixed.deps.paths));
          expect(mixed.pullBodies.get(`${FACTORY.repo}#245`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 4100\n`,
          );
          expect(mixed.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(oldBody);
          expect(
            current(mixed.deps.paths).subjects['issue:4099']?.fields.claimed_by,
          ).toBe(OLD_WRITER);
          expect(
            current(mixed.deps.paths).subjects['issue:4100']?.fields.claimed_by,
          ).toBeUndefined();
          expect(
            current(mixed.deps.paths).subjects['issue:4100']?.fields
              .released_claim,
          ).toBe(OLD_WRITER);
          expect(readPendingOwnerClears(mixed.deps.paths)).toEqual([]);
        });

        test('a pending clear naming a live listed session is refused and dropped, and skipIssues survives a scope-all retry', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;

          // Live-owner session guard: OLD is still listed in Paseo.
          const live = setup({
            events: [ready(4099), draftReview],
            sessions: [
              {
                id: OLD,
                role: 'backend-a',
                status: 'running',
                task: '4099',
              },
            ],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          writeFileSync(
            join(live.deps.paths.root, PENDING_OWNER_CLEARS),
            JSON.stringify([
              {
                archivedId: OLD,
                slot: 'backend-a',
                issue: '4099',
                scope: 'pulls',
                refs: ['pr:4200'],
                at: '2026-12-10T09:50:00.000Z',
              },
            ]) + '\n',
          );
          pass(live);
          expect(patchCalls(live.calls)).toEqual([]);
          expect(live.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(oldBody);
          expect(text(live.out)).toContain(
            'dropped pending owner-marker clear for backend-a (3c7d9fd3): session is still listed',
          );
          expect(readPendingOwnerClears(live.deps.paths)).toEqual([]);

          // skipIssues preserved across a scope: 'all' retry.
          const second = setup({
            events: [lapsed, draftReview],
            sessions: [],
            rows: {},
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          writeFileSync(
            join(second.deps.paths.root, PENDING_OWNER_CLEARS),
            JSON.stringify([
              {
                archivedId: OLD,
                slot: 'backend-a',
                issue: '4099',
                scope: 'all',
                skipIssues: ['4099'],
                at: '2026-12-10T09:50:00.000Z',
              },
            ]) + '\n',
          );
          pass(second);
          expect(patchCalls(second.calls)).toEqual([]);
          expect(second.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(oldBody);
          expect(readPendingOwnerClears(second.deps.paths)).toEqual([]);
        });

        test('dry mode leaves pending clears untouched, repeated transient failures retry on tick 3, and malformed entries are ignored', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          let failPatch = true;
          const t = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const baseRun = t.deps.run;
          t.deps.run = (command, args, opts) => {
            if (
              failPatch &&
              command === 'gh' &&
              args[0] === 'api' &&
              args[1] === '--method' &&
              args[2] === 'PATCH'
            )
              return { code: 1, stdout: '', stderr: '502' };
            return baseRun(command, args, opts);
          };

          // Tick 1: fails PATCH and persists pending record.
          expect(pass(t)).toBe('done');
          const pendingAfterTick1 = readPendingOwnerClears(t.deps.paths);
          expect(pendingAfterTick1).toHaveLength(1);

          // Dry tick: leaves GitHub and pending record untouched.
          const patchesBeforeDry = patchCalls(t.calls).length;
          t.deps.mode = 'dry';
          t.deps.now = () => new Date('2026-12-10T10:05:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(patchCalls(t.calls).length).toBe(patchesBeforeDry);
          expect(readPendingOwnerClears(t.deps.paths)).toEqual(
            pendingAfterTick1,
          );

          // Tick 2 (live): still fails PATCH -> stays pending.
          t.deps.mode = 'on';
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(readPendingOwnerClears(t.deps.paths)).toEqual(
            pendingAfterTick1,
          );

          // Inject malformed entries alongside the valid one: read ignores malformed entries.
          writeFileSync(
            join(t.deps.paths.root, PENDING_OWNER_CLEARS),
            JSON.stringify([
              {
                archivedId: 'not-a-uuid',
                slot: 'backend-a',
                issue: null,
                scope: 'all',
                at: NOW,
              },
              {
                archivedId: OLD,
                slot: 'lead',
                issue: null,
                scope: 'all',
                at: NOW,
              },
              {
                archivedId: OLD,
                slot: 'backend-a',
                issue: null,
                scope: 'pulls',
                refs: ['bad:1'],
                at: NOW,
              },
              ...pendingAfterTick1,
            ]) + '\n',
          );
          expect(readPendingOwnerClears(t.deps.paths)).toEqual(
            pendingAfterTick1,
          );

          // Tick 3: PATCH succeeds, clears markers, drops pending record.
          failPatch = false;
          t.deps.now = () => new Date('2026-12-10T10:20:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
          );
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([]);
        });

        test('LockBusyError on recordBatch or releaseArchivedClaim degrades to a next-tick retry without aborting archive or sweep', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          const otherBody = `<!-- factory-owner: ${OTHER} -->\n<!-- factory-owner-role: backend-b -->\n\nCloses #4100\n`;

          // 1a. Tick 1 archive hits LockBusyError inside recordBatch: persists pending clear and hardStop, clears on tick 2.
          const tick1 = setup({
            events: [
              lapsed,
              draftReview,
              seen('2026-12-10T09:30:00Z'),
              wokeDraft(`${PRODUCT_REPO}#4200`),
            ],
            sessions: [closed('2026-12-10T09:30:00Z')],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const realRecordBatch = stateModule.recordBatch;
          let busyOnce = true;
          const batchSpy1 = vi
            .spyOn(stateModule, 'recordBatch')
            .mockImplementation((...args) => {
              if (busyOnce) {
                busyOnce = false;
                throw new LockBusyError('held by adoptPull');
              }
              return realRecordBatch(...args);
            });
          try {
            expect(pass(tick1)).toBe('done');
          } finally {
            batchSpy1.mockRestore();
          }
          expect(archivedOld(tick1)).toBe(true);
          expect(kept(tick1.home).hardStops?.[OLD]).toMatchObject({
            kind: 'left',
            pull: 'pr:4200',
          });
          expect(kept(tick1.home).hardStops?.[OLD]?.clearedAt).toBeUndefined();
          expect(readPendingOwnerClears(tick1.deps.paths)).toEqual([
            {
              archivedId: OLD,
              slot: 'backend-a',
              issue: '4099',
              scope: 'pulls',
              refs: ['pr:4200'],
              at: '2026-12-10T10:00:00.000Z',
            },
          ]);

          tick1.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(tick1.deps, current(tick1.deps.paths));
          expect(tick1.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
          );
          expect(kept(tick1.home).hardStops?.[OLD]?.clearedAt).toBe(
            '2026-12-10T10:10:00.000Z',
          );
          expect(readPendingOwnerClears(tick1.deps.paths)).toEqual([]);

          // 1b. Tick 2 sweep: first entry clears, second hits LockBusyError; clearedAt persists for first and second stays pending.
          const tick2 = setup({
            events: [lapsed, draftReview],
            sessions: [],
            rows: {},
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
              {
                number: 4201,
                branch: 'backend-b/issue-4100-20261210-0800',
                owner: OTHER,
                ownerRole: 'backend-b',
                body: otherBody,
                draft: true,
              },
            ],
            costs: costs({ [OLD]: leftStop({ pull: 'pr:4200' }) }),
            unseen: true,
            cooldowns: only,
          });
          writeFileSync(
            join(tick2.deps.paths.root, PENDING_OWNER_CLEARS),
            JSON.stringify([
              {
                archivedId: OLD,
                slot: 'backend-a',
                issue: '4099',
                scope: 'pulls',
                refs: ['pr:4200'],
                at: '2026-12-10T09:50:00.000Z',
              },
              {
                archivedId: OTHER,
                slot: 'backend-b',
                issue: '4100',
                scope: 'pulls',
                refs: ['pr:4201'],
                at: '2026-12-10T09:50:00.000Z',
              },
            ]) + '\n',
          );
          let batchCalls = 0;
          const batchSpy2 = vi
            .spyOn(stateModule, 'recordBatch')
            .mockImplementation((...args) => {
              batchCalls += 1;
              if (batchCalls === 2)
                throw new LockBusyError('held by adoptPull');
              return realRecordBatch(...args);
            });
          try {
            pass(tick2);
          } finally {
            batchSpy2.mockRestore();
          }
          expect(tick2.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
          );
          expect(kept(tick2.home).hardStops?.[OLD]?.clearedAt).toBe(
            '2026-12-10T10:00:00.000Z',
          );
          expect(tick2.pullBodies.get(`${PRODUCT_REPO}#4201`)).toBe(otherBody);
          expect(readPendingOwnerClears(tick2.deps.paths)).toEqual([
            {
              archivedId: OTHER,
              slot: 'backend-b',
              issue: '4100',
              scope: 'pulls',
              refs: ['pr:4201'],
              at: '2026-12-10T09:50:00.000Z',
            },
          ]);

          // 1c. LockBusyError on releaseArchivedClaim persists deferred retry and releases claim on the next tick.
          const claimBusy = setup({
            events: [
              {
                subject: 'issue:4099',
                state: 'open',
                fields: { task_role: 'backend', claimed_by: OLD_WRITER },
                claimUntil: '2026-12-10T12:00:00Z',
              },
            ],
            sessions: [],
            rows: {},
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          appendLines(claimBusy.deps.paths, claimBusy.lines);
          const recordSpy = vi
            .spyOn(stateModule, 'record')
            .mockImplementation(() => {
              throw new LockBusyError('held during claim release');
            });
          let cleanup: ReturnType<typeof clearArchivedOwnerPulls>;
          try {
            cleanup = clearArchivedOwnerPulls(
              claimBusy.deps,
              current(claimBusy.deps.paths),
              'backend-a',
              OLD,
              '4099',
              openTaskPulls(claimBusy.deps.run),
            );
          } finally {
            recordSpy.mockRestore();
          }
          expect(cleanup.cleared.has('pr:4200')).toBe(true);
          expect(cleanup.claimLockBusy).toBe(true);
          expect(
            current(claimBusy.deps.paths).subjects['issue:4099']?.fields
              .claimed_by,
          ).toBe(OLD_WRITER);
          expect(readPendingOwnerClears(claimBusy.deps.paths)).toEqual([
            {
              archivedId: OLD,
              slot: 'backend-a',
              issue: '4099',
              scope: 'all',
              at: '2026-12-10T10:00:00.000Z',
            },
          ]);

          claimBusy.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(claimBusy.deps, current(claimBusy.deps.paths));
          expect(
            current(claimBusy.deps.paths).subjects['issue:4099']?.fields
              .claimed_by,
          ).toBeUndefined();
          expect(
            current(claimBusy.deps.paths).subjects['issue:4099']?.fields
              .released_claim,
          ).toBe(OLD_WRITER);
          expect(readPendingOwnerClears(claimBusy.deps.paths)).toEqual([]);
        });

        test.each([
          ['Fixes: issue N', 'Fixes: issue 4099', undefined],
          ['Part of issue N', 'Part of issue 4099', undefined],
          ['plan_id task ref', 'Refs: task:P-1', 'P-1'],
          ['normalizedIssue fallback', 'No issue number here', undefined],
        ])(
          'held and transiently failed PRs preserve linked claims resolved via %s',
          (_label, bodyNote, planId) => {
            const heldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\n${bodyNote}\n`;
            const liveClaimed: Event = {
              subject: 'issue:4099',
              state: 'open',
              fields: {
                task_role: 'backend',
                claimed_by: OLD_WRITER,
                ...(planId ? { plan_id: planId } : {}),
              },
              claimUntil: '2026-12-10T12:00:00Z',
            };
            const liveOther: Event = {
              subject: 'issue:4100',
              state: 'open',
              fields: { task_role: 'backend', claimed_by: OLD_WRITER },
              claimUntil: '2026-12-10T12:00:00Z',
            };

            // Case A: Held PR skipped during targeted retry of factory-pr:245 must keep issue:4099 claimed.
            let failFactory = true;
            const heldCase = setup({
              events: [liveClaimed, liveOther],
              sessions: [],
              rows: {},
              startsPerTick: 0,
              pulls: [
                {
                  number: 4200,
                  branch: 'backend-a/work-without-number',
                  owner: OLD,
                  ownerRole: 'backend-a',
                  body: heldBody,
                  draft: true,
                  labels: ['hold'],
                },
                {
                  factory: true,
                  number: 245,
                  branch: 'backend-a/issue-4100-factory',
                  owner: OLD,
                  ownerRole: 'backend-a',
                  body: `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nRefs: issue 4100\n`,
                  draft: true,
                },
              ],
              unseen: true,
              cooldowns: only,
            });
            appendLines(heldCase.deps.paths, heldCase.lines);
            const baseHeldRun = heldCase.deps.run;
            heldCase.deps.run = (command, args, opts) => {
              if (
                failFactory &&
                command === 'gh' &&
                args[0] === 'api' &&
                args[1] === '--method' &&
                args[2] === 'PATCH' &&
                args[3] === `repos/${FACTORY.repo}/pulls/245`
              )
                return { code: 1, stdout: '', stderr: '502' };
              return baseHeldRun(command, args, opts);
            };
            clearArchivedOwnerPulls(
              heldCase.deps,
              current(heldCase.deps.paths),
              'backend-a',
              OLD,
              '4099',
              openTaskPulls(heldCase.deps.run),
            );
            expect(
              current(heldCase.deps.paths).subjects['issue:4099']?.fields
                .claimed_by,
            ).toBe(OLD_WRITER);

            failFactory = false;
            heldCase.deps.now = () => new Date('2026-12-10T10:10:00Z');
            recycle(heldCase.deps, current(heldCase.deps.paths));
            expect(
              current(heldCase.deps.paths).subjects['issue:4099']?.fields
                .claimed_by,
            ).toBe(OLD_WRITER);
            expect(
              current(heldCase.deps.paths).subjects['issue:4100']?.fields
                .claimed_by,
            ).toBeUndefined();
            expect(readPendingOwnerClears(heldCase.deps.paths)).toEqual([]);

            // Case B: Transiently failed fresh GET on pr:4200 preserves issue:4099 claim on tick 1 and releases it on tick 2.
            let failGet = true;
            const failedCase = setup({
              events: [liveClaimed],
              sessions: [],
              rows: {},
              startsPerTick: 0,
              pulls: [
                {
                  number: 4200,
                  branch: 'backend-a/work-without-number',
                  owner: OLD,
                  ownerRole: 'backend-a',
                  body: heldBody,
                  draft: true,
                },
              ],
              unseen: true,
              cooldowns: only,
            });
            appendLines(failedCase.deps.paths, failedCase.lines);
            const baseFailedRun = failedCase.deps.run;
            failedCase.deps.run = (command, args, opts) => {
              if (
                failGet &&
                command === 'gh' &&
                args[0] === 'api' &&
                args[1] === `repos/${PRODUCT_REPO}/pulls/4200`
              )
                return { code: 1, stdout: '', stderr: '503' };
              return baseFailedRun(command, args, opts);
            };
            const first = clearArchivedOwnerPulls(
              failedCase.deps,
              current(failedCase.deps.paths),
              'backend-a',
              OLD,
              '4099',
              openTaskPulls(failedCase.deps.run),
            );
            expect(first.failed.has('pr:4200')).toBe(true);
            expect(
              current(failedCase.deps.paths).subjects['issue:4099']?.fields
                .claimed_by,
            ).toBe(OLD_WRITER);

            failGet = false;
            failedCase.deps.now = () => new Date('2026-12-10T10:10:00Z');
            recycle(failedCase.deps, current(failedCase.deps.paths));
            expect(
              current(failedCase.deps.paths).subjects['issue:4099']?.fields
                .claimed_by,
            ).toBeUndefined();
            expect(
              current(failedCase.deps.paths).subjects['issue:4099']?.fields
                .released_claim,
            ).toBe(OLD_WRITER);
            expect(readPendingOwnerClears(failedCase.deps.paths)).toEqual([]);
          },
        );

        test('an unread slot defers its pending clear without patching until roster inspection succeeds', () => {
          const oldBody = `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nCloses #4099\n`;
          let failInspect = true;
          const t = setup({
            events: [lapsed, draftReview],
            sessions: [],
            rows: { 'backend-a': OLD },
            startsPerTick: 0,
            pulls: [
              {
                number: 4200,
                branch: 'backend-a/issue-4099-20261210-0800',
                owner: OLD,
                ownerRole: 'backend-a',
                body: oldBody,
                draft: true,
              },
            ],
            unseen: true,
            cooldowns: only,
          });
          const pendingRecord = [
            {
              archivedId: OLD,
              slot: 'backend-a',
              issue: '4099',
              scope: 'pulls' as const,
              refs: ['pr:4200'],
              at: '2026-12-10T09:50:00.000Z',
            },
          ];
          writeFileSync(
            join(t.deps.paths.root, PENDING_OWNER_CLEARS),
            JSON.stringify(pendingRecord) + '\n',
          );
          const baseRun = t.deps.run;
          t.deps.run = (command, args, opts) => {
            if (
              command === 'paseo' &&
              args[0] === 'inspect' &&
              args[1] === OLD
            ) {
              if (failInspect)
                return { code: 1, stdout: '', stderr: 'daemon busy' };
              return {
                code: 0,
                stdout: JSON.stringify({
                  Id: OLD,
                  Name: 'SHOP backend-a',
                  Archived: true,
                  Cwd: join(t.program, 'wt-old'),
                  CreatedAt: '2026-12-10T08:00:00Z',
                  UpdatedAt: '2026-12-10T09:30:00Z',
                }),
                stderr: '',
              };
            }
            return baseRun(command, args, opts);
          };

          // Tick 1: roster session for backend-a cannot be inspected (unread) -> defers without patching.
          pass(t);
          expect(patchCalls(t.calls)).toEqual([]);
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(oldBody);
          expect(readPendingOwnerClears(t.deps.paths)).toEqual(pendingRecord);

          // Tick 2: inspect succeeds showing Archived: true -> sweeps, clears marker, drops pending record.
          failInspect = false;
          t.deps.now = () => new Date('2026-12-10T10:10:00Z');
          recycle(t.deps, current(t.deps.paths));
          expect(t.pullBodies.get(`${PRODUCT_REPO}#4200`)).toBe(
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nCloses #4099\n`,
          );
          expect(readPendingOwnerClears(t.deps.paths)).toEqual([]);
        });
      });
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
      // A clear keeps the pull request's project line (issue 342).
      const unowned = {
        ...factoryPull,
        owner: '',
        body: `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
      };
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
      ['a bad clearedAt time', { clearedAt: 'not-a-time' }],
      [
        'a clearedAt on a hard stop',
        { kind: undefined, pull: undefined, clearedAt: '2026-12-10T09:00:00Z' },
      ],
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
  // This project's factory pull request, as pr-open stamps its project (issue 342).
  const pull = {
    number: 94,
    draft: false,
    body: `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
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
      expect(runs(t.calls)[0]?.at(-1)).toContain(handoverPath(t.program));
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
      expect(runs(t.calls)).toHaveLength(0);
      expect(sendsTo(t.calls, OLD)).toHaveLength(1);
      expect(sendsTo(t.calls, OLD)[0]?.[3]).toContain(
        `https://github.com/${FACTORY.repo}/pull/94 has new activity (${kind})`,
      );
      // Staying closed on the next tick triggers one handover replacement.
      t.deps.now = () => new Date('2026-12-10T09:52:00Z');
      recycle(t.deps, current(t.deps.paths));
      expect(sendsTo(t.calls, OLD)).toHaveLength(1);
      expect(runs(t.calls)).toHaveLength(1);
      expect(runs(t.calls)[0]?.at(-1)).toContain(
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
    const marked = {
      ...pull,
      draft: true,
      state: 'open',
      labels: [],
      base: { ref: FACTORY.base },
      body: `<!-- factory-owner: ${OLD} -->\n<!-- factory-owner-role: backend-a -->\n\nFixes: ${PRODUCT_REPO}#4099`,
    };
    openPulls(t, FACTORY.repo, [marked]);
    factoryActivity(t);
    const run = t.deps.run;
    const movedAt = '2026-12-10T09:59:59Z';
    t.deps.run = (command, args) => {
      if (command === 'paseo' && args[0] === 'archive' && args[1] === OLD)
        moveClaim(t, movedAt);
      if (command === 'gh' && args[1] === `repos/${FACTORY.repo}/pulls/94`)
        return { code: 0, stderr: '', stdout: JSON.stringify(marked) };
      if (command === 'gh' && args[1] === '--method' && args[2] === 'PATCH')
        throw new Error(
          'must not transfer PR markers after refusing the quiet retry claim',
        );
      return run(command, args);
    };
    recycle(t.deps, current(t.deps.paths));
    expect(runs(t.calls)).toHaveLength(1);
    const fields = current(t.deps.paths).subjects['issue:4099']?.fields;
    expect(fields?.claimed_by).toBe('backend-a:aaaaaaaa');
    expect(fields?.claimed_at).toBe(movedAt);
    expect(fields?.quiet_retry).toBeUndefined();
    expect(text(t.out)).toContain('the claim changed before the handover');
    expect(text(t.out)).toContain(
      'owner transfer skipped: claim was not handed over',
    );
    expect(
      JSON.parse(
        readFileSync(join(t.deps.paths.root, 'recycle-replaced.json'), 'utf8'),
      )[0]?.transfer,
    ).toBeUndefined();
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
    expect(
      Date.parse(
        String(
          current(t.deps.paths).subjects['issue:4099']?.fields.claim_until,
        ),
      ),
    ).toBe(Date.parse('2026-12-10T14:00:00Z'));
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
    // Another session's pull request on another issue does not keep the
    // claimant working either, so its idle claim is woken all the same.
    ['nobody holds its issue', false, 1],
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

  test('under a check request a builder is told to request checks once per review round', () => {
    const request = {
      kind: 'label' as const,
      label: 'run-heavy',
      checks: ['Heavy suite'],
    };
    const sentence =
      'Run the checks you can locally first, then, once your head is ready for review, run `crewmill-task request-checks pr:<N>` once per review round, not after every push';
    for (const predecessor of [undefined, 'limited'] as const) {
      const prompt = (checkRequest: typeof request | null) =>
        slotPrompt({
          slot: 'platform',
          program: '/p',
          issue: '4100',
          predecessor,
          checkRequest,
        });
      expect(prompt(request)).toContain(sentence);
      expect(prompt(null)).not.toContain('request-checks');
    }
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
        'Never open a question dialog. Use crewmill send lead with DECISION: or BLOCKED: and your question.',
        "Do not repeat status checks of a run or a pull request in a loop, and do not use `gh run watch`: the factory sends the result. A single read of an issue, a comment, a review, a run's status or a job log is always fine. Asking for checks with the documented command, once per review round, is part of the work and not polling.",
        'Your task is issue #4100. Claim it first with `crewmill-task claim 4100`. If it says another session has already claimed the issue, end your session. For any other refusal, report the reason to the lead and wait. Do not claim another issue.',
        `Read AGENTS.md at the root of your checkout, then docs/agents/README.md. Read the issue next. For factory operations, see ${new URL('../../../docs/notes/README.md', import.meta.url).pathname}.`,
        'Keep /p/handover/platform.md current for this task at each milestone (push, review verdict, queue change): if you stop at a usage limit, a fresh session continues your task from it.',
        "Work to the issue's completion criteria and take the time to finish properly. There is no token limit to plan around. The factory checks in after three hours with your elapsed time. After seven and a half hours of active work or 23 hours in all, save your work. At eight active hours or 24 hours in all, push first, then finish your handover within ten minutes.",
        'Build it, open its pull request, and answer the review verdicts, queue failures and landing notice that come to you as messages. ' +
          'Open builder drafts with `crewmill-task pr-open <branch> --title <title>` (add `--repo factory` for a factory PR). ' +
          'Edit descriptions with `crewmill-task pr-edit <pr:N|factory-pr:N>`. Both read your description from $FACTORY_SCRATCH/pr-body-$PASEO_AGENT_ID.md outside the worktree. Both commands stamp the owner markers from your Paseo session.',
        "Before you ask for a final review, run `crewmill review '<owner/repo>#<pr>' --checklist`, check your diff against every item and record the result in the pull request body. Then ask once with `crewmill review '<owner/repo>#<pr>' --head <sha>`, which asks every gate the change needs, and wait for each of them to answer before you push a fix.",
        'After pushing, wait for the factory notice with the check result for your current head, including while the PR is a draft. Do not ask the lead for the result. Once your pull request is approved and green, take your own landing step as the rules say (mark a draft ready; queue it where its repository has a merge queue), then end your turn and wait for the message that comes to you (the landing, a queue failure, or why GitHub refused the merge).',
        'If the task ends waiting for an owner decision, post the question and options on issue #4100 and ask the desk to record the decision with `--link issue:4100` so the factory holds it. If your pull request lands and the remaining work belongs to the lead, post a `### Handoff to the lead` comment with a `Blocked reason:` line and ask the desk to accept it. For other handoffs, post the reason and add the blocked label. After the hold is recorded, run `crewmill-task release 4100`, and end. For one dependency, use `crewmill-task wait issue:123`, `pr:456`, or `factory-pr:456`. For multiple dependencies, put a line like "Depends on: #123, PR #456" in the current section of your handover or your last reply.',
        'Your session ends when the pull request for issue 4100 has landed, when the issue is closed, or when you hand it back with `crewmill-task release 4100`: then stop, and take no other task (never a second `crewmill-task next`). The task runner archives this session once it sees the landing (15 minutes after a factory landing, its revert window) and starts a fresh one for the next issue.',
      ].join('\n'),
    );
  });

  test('a project with a verification tracker instructs builders to self-post by default, and tells the lead when off', () => {
    const selfPrompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      verificationIssue: 3878,
    });
    expect(selfPrompt).toContain(
      'post the measurement comment directly on the verification tracker #3878 (referencing issue #4100',
    );
    expect(selfPrompt).not.toContain('The factory tells the lead');

    const prompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      verificationIssue: 3878,
      measurementSelfPost: false,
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

  test('a session on an issue whose open pull request another role owns adopts it instead of opening a second (issue 505)', () => {
    const line =
      'Issue #4100 already has an open pull request, #4334, owned by a session of another builder role. Do not open a second pull request for it. Run `crewmill-task adopt pr:4334` first; if it refuses because that pull request has another live owner or role, ask the lead to hand it to you (`crewmill-task adopt pr:4334 --to platform`) and wait.';
    for (const predecessor of [undefined, 'limited', 'closed'] as const)
      expect(
        slotPrompt({
          slot: 'platform',
          program: '/p',
          issue: '4100',
          predecessor,
          otherPull: 'pr:4334',
          verificationIssue: null,
        }),
      ).toContain(line);
    expect(
      slotPrompt({
        slot: 'platform',
        program: '/p',
        issue: '4100',
        predecessor: 'limited',
        verificationIssue: null,
      }),
    ).not.toContain('Do not open a second pull request');
    // Only a checked reference is ever put in the prompt.
    expect(
      slotPrompt({
        slot: 'platform',
        program: '/p',
        issue: '4100',
        otherPull: 'pr:4334; rm -rf /',
        verificationIssue: null,
      }),
    ).not.toContain('Do not open a second pull request');
  });

  test('a fresh session on an issue whose pull request no session owns adopts it before it works', () => {
    const prompt = slotPrompt({
      slot: 'platform',
      program: '/p',
      issue: '4100',
      unownedPull: 'pr:4334',
      verificationIssue: null,
    });
    expect(prompt).toContain('Claim it first with `crewmill-task claim 4100`.');
    expect(prompt).toContain(
      'Issue #4100 already has an open pull request, #4334, that no live session owns. After you claim the issue, run `crewmill-task adopt pr:4334`',
    );
    expect(prompt).toContain('instead of opening another');
    // A factory pull request by its repository's name (issue 4987).
    expect(
      slotPrompt({
        slot: 'platform',
        program: '/p',
        issue: '4100',
        unownedPull: 'factory-pr:251',
        verificationIssue: null,
      }),
    ).toContain(
      `Issue #4100 already has an open pull request, ${FACTORY.repo}#251, that no live session owns. After you claim the issue, run \`crewmill-task adopt factory-pr:251\``,
    );
    // Only a checked reference is ever put in the prompt.
    for (const unownedPull of ['4334', 'pr:4334; rm -rf /', 'factory-pr:0'])
      expect(
        slotPrompt({
          slot: 'platform',
          program: '/p',
          issue: '4100',
          unownedPull,
          verificationIssue: null,
        }),
      ).not.toContain('no live session owns');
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
    const dirs = {
      ...defaultContextDirs(home),
      agentsDir: join(home, '.paseo', 'agents'),
    };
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
      'BLOCKED: backend-a on issue 4099 has run for 3h 5m. Status: blocked (details in the handover). Session in a turn. It has no open pull request. See handover/backend-a.md.',
    );
    at('2026-12-10T10:20:00Z');
    expect(sends(t.calls)).toHaveLength(2);
    expect(archives(t.calls)).toEqual([]);
  });

  describe('an unanswered check-in and the pull request it moves', () => {
    const head = 'd69d13370db6134f90d32844ce2931370580c715';
    const newer = 'a9818cd41fd3f09d2a3629c189c282c2a028504b';
    const moving = (more: Event[] = []) => {
      const t = setup({
        events: [claimed, ...more],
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
      const pull = {
        number: 4007,
        state: 'open',
        draft: true,
        head: {
          sha: head,
          ref: 'backend-a/issue-4099',
          repo: { full_name: PRODUCT_REPO },
        },
        body: `<!-- factory-owner: ${OLD} -->`,
        updated_at: NOW,
      };
      const live = {
        pulls: [pull] as (typeof pull)[] | null,
        status: 'running' as string | null,
      };
      const run = t.deps.run;
      t.deps.run = (command, args) => {
        const list = (repo: string) =>
          command === 'gh' &&
          args[1] === `repos/${repo}/pulls?state=open&per_page=100`;
        if (list(PRODUCT_REPO))
          return live.pulls
            ? { code: 0, stderr: '', stdout: JSON.stringify(live.pulls) }
            : { code: 1, stderr: 'rate limited', stdout: '' };
        if (list(FACTORY.repo)) return { code: 0, stderr: '', stdout: '[]' };
        const result = run(command, args);
        // The session's state as Paseo lists it from now on (null: gone).
        if (command === 'paseo' && args[0] === 'ls' && result.code === 0) {
          const agents = JSON.parse(result.stdout) as PaseoAgent[];
          return {
            ...result,
            stdout: JSON.stringify(
              agents.flatMap((one) =>
                one.id !== OLD
                  ? [one]
                  : live.status === null
                    ? []
                    : [{ ...one, status: live.status }],
              ),
            ),
          };
        }
        return result;
      };
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, t.state);
      };
      const desk = () =>
        sends(t.calls)
          .filter((call) => call[2] === LEAD)
          .map((call) => call[3]);
      return { t, pull, at, desk, live };
    };

    test('a push since the check-in holds the relay of a stale handover until the pull request is quiet for an hour', () => {
      const { t, pull, at, desk } = moving();
      at(NOW);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      expect(kept(t.home).backstops?.[OLD]?.heads).toEqual({
        [`${PRODUCT_REPO}#4007`]: head,
      });
      // The handover still describes older work; the builder pushes.
      pull.head.sha = newer;
      at('2026-12-10T10:15:00Z');
      expect(desk()).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]).toMatchObject({
        heads: { [`${PRODUCT_REPO}#4007`]: newer },
        movedAt: '2026-12-10T10:15:00.000Z',
      });
      at('2026-12-10T11:14:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T11:16:00Z');
      expect(desk()).toEqual([
        'BLOCKED: backend-a on issue 4099 has run for 4h 16m. Status: no handover reply yet. Session in a turn. Pull requests: #4007 (draft, head a9818cd); last moved 1h 1m ago. See handover/backend-a.md.',
      ]);
      at('2026-12-10T11:30:00Z');
      expect(desk()).toHaveLength(1);
    });

    test('two check-ins under a reused name keep the first observed head', () => {
      const { t, at, desk } = moving();
      const transitions = [
        PRODUCT_REPO,
        'example/intermediate',
        PRODUCT_REPO,
      ].map((slug, i) => {
        const ts = `2026-12-09T08:00:0${i}Z`;
        return JSON.stringify({
          v: 1,
          ts,
          op: 'repository',
          by: 'collector:repository',
          subject: 'collector:repository',
          fields: { slug, id: i ? 102 : 101, ...(i === 1 ? { cut: ts } : {}) },
        });
      });
      appendLines(t.deps.paths, transitions);
      foldLines(t.state, transitions);
      at(NOW);
      expect(kept(t.home).backstops?.[OLD]?.heads).toEqual({
        [`${PRODUCT_REPO}#4007`]: head,
      });
      at('2026-12-10T10:10:00Z');
      at('2026-12-10T10:20:00Z');
      expect(desk()).toHaveLength(1);
      expect(kept(t.home).backstops?.[OLD]?.heads).toEqual({
        [`${PRODUCT_REPO}#4007`]: head,
      });
      expect(kept(t.home).backstops?.[OLD]?.movedAt).toBeUndefined();
    });

    test('a repository rename alone does not reset the session movement clock', () => {
      const { t, at, desk } = moving();
      at(NOW);
      const book = kept(t.home);
      const note = book.backstops![OLD]!;
      const prior = 'example/before';
      note.heads = { [`${prior}#4007`]: head };
      writeFileSync(join(t.home, 'task-costs.json'), JSON.stringify(book));
      appendLines(
        t.deps.paths,
        [prior, PRODUCT_REPO].map((slug, i) =>
          JSON.stringify({
            v: 1,
            op: 'repository',
            by: 'collector:repository',
            subject: 'collector:repository',
            fields: { slug, id: 123 },
            ts: `2026-12-10T10:00:0${i}Z`,
          }),
        ),
      );
      Object.assign(t.state, current(t.deps.paths));
      at('2026-12-10T10:10:00Z');
      expect(desk()).toHaveLength(1);
      expect(kept(t.home).backstops?.[OLD]?.movedAt).toBeUndefined();
    });

    test('with no push since the check-in the relay goes after the usual reply wait and says so', () => {
      const { at, desk } = moving();
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([
        'BLOCKED: backend-a on issue 4099 has run for 3h 10m. Status: no handover reply yet. Session in a turn. Pull requests: #4007 (draft, head d69d133); no push, review, check or queue change seen since the check-in. See handover/backend-a.md.',
      ]);
    });

    test("the builder's own blocked answer reaches the desk while its pull request moves", () => {
      const { t, pull, at, desk } = moving();
      at(NOW);
      pull.head.sha = newer;
      at('2026-12-10T10:15:00Z');
      expect(desk()).toEqual([]);
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        `# Current\nTASK BACKSTOP ${OLD} blocked: waiting on a fixture\n## History\n`,
      );
      at('2026-12-10T10:16:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain('Status: blocked (details in the handover)');
    });

    test('a pull request first opened after the check-in is a move and holds the relay', () => {
      const { t, at, desk, live, pull } = moving();
      live.pulls = [];
      at(NOW);
      expect(kept(t.home).backstops?.[OLD]?.heads).toEqual({});
      live.pulls = [pull];
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]).toMatchObject({
        heads: { [`${PRODUCT_REPO}#4007`]: head },
        movedAt: '2026-12-10T10:10:00.000Z',
      });
      at('2026-12-10T11:09:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T11:11:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain('last moved 1h 1m ago');
    });

    test('a check-in whose pull request read failed records no heads, so a later first read is no move', () => {
      const { t, at, desk, live, pull } = moving();
      live.pulls = null;
      at(NOW);
      expect(kept(t.home).backstops?.[OLD]?.heads).toBeUndefined();
      live.pulls = [pull];
      at('2026-12-10T10:10:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain(
        'no push, review, check or queue change seen',
      );
    });

    // A collector change on the pull request (here its checks) at `ts`.
    const checksAt = (ts: string): Event[] => [
      {
        subject: 'pr:4007',
        state: 'draft',
        ts: '2026-12-10T08:00:00Z',
        fields: {
          owner: OLD,
          owner_role: 'backend-a',
          branch: 'backend-a/issue-4099',
          ci: 'pending',
        },
      },
      { subject: 'pr:4007', state: 'draft', ts, fields: { ci: 'success' } },
    ];

    test('a check result after the check-in holds the relay until an hour after it', () => {
      const { at, desk } = moving(checksAt('2026-12-10T10:05:00Z'));
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T11:04:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T11:06:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain('last moved 1h 1m ago');
    });

    test('a check result before the check-in does not hold the relay', () => {
      const { at, desk } = moving(checksAt('2026-12-10T09:50:00Z'));
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toHaveLength(1);
    });

    // The pull request as the collector last saw it, before the check-in.
    const older = 'c'.repeat(40);
    const onHead = (fields: Record<string, unknown>, sha = head): Event[] => [
      {
        subject: 'pr:4007',
        state: 'draft',
        sha,
        ts: '2026-12-10T08:00:00Z',
        fields: {
          owner: OLD,
          owner_role: 'backend-a',
          branch: 'backend-a/issue-4099',
          ci: 'success',
          labels: [],
          ...fields,
        },
      },
    ];
    // A final review of the pull request in the review runner's list.
    const reviewRow = (status: string, reviewHead = head) => ({
      id: 'ffffffff-1111-4222-8333-000000004007',
      repo: PRODUCT_REPO,
      number: 4007,
      reviewer: 'g5',
      proofPlan: false,
      head: reviewHead,
      requestedAt: '2026-12-10T09:30:00Z',
      status,
      attempts: status === 'queued' ? 0 : 1,
    });
    const reviewing = (home: string, rows: object[]) =>
      writeFileSync(join(home, 'review-sessions.json'), JSON.stringify(rows));

    test.each<[string, Event[], object[], boolean]>([
      [
        'in the merge queue',
        onHead({ draft: false, labels: ['queued'] }),
        [],
        false,
      ],
      ['running checks on its head', onHead({ ci: 'pending' }), [], true],
      [
        'in a review queued on its head',
        onHead({}),
        [reviewRow('queued')],
        true,
      ],
      [
        'in a review starting on its head',
        onHead({}),
        [reviewRow('starting')],
        true,
      ],
      [
        'in a review running on its head',
        onHead({}),
        [reviewRow('active')],
        true,
      ],
    ])(
      'a pull request %s holds the relay as long as it waits (issue 54)',
      (_, events, rows, draft) => {
        const { t, at, desk, pull } = moving(events);
        pull.draft = draft;
        reviewing(t.home, rows);
        at(NOW);
        at('2026-12-10T10:10:00Z');
        expect(desk()).toEqual([]);
        // Well past the hour a move holds it for: the wait still holds it.
        at('2026-12-10T12:30:00Z');
        expect(desk()).toEqual([]);
        expect(kept(t.home).backstops?.[OLD]?.deskAt).toBeUndefined();
      },
    );

    test.each<[string, Event[], object[]]>([
      ['green checks and no review asked', onHead({}), []],
      ['red checks', onHead({ ci: 'failure' }), []],
      ['checks running on an older head', onHead({ ci: 'pending' }, older), []],
      [
        'the queued label on an older head',
        onHead({ labels: ['queued'] }, older),
        [],
      ],
      ['a review of an older head', onHead({}), [reviewRow('queued', older)]],
      ['a finished review', onHead({}), [reviewRow('finished')]],
    ])(
      'a pull request with %s and no change since the check-in is relayed as blocked (issue 54)',
      (_, events, rows) => {
        const { t, at, desk } = moving(events);
        reviewing(t.home, rows);
        at(NOW);
        at('2026-12-10T10:10:00Z');
        expect(desk()).toEqual([
          'BLOCKED: backend-a on issue 4099 has run for 3h 10m. Status: no handover reply yet. Session in a turn. Pull requests: #4007 (draft, head d69d133); no push, review, check or queue change seen since the check-in. See handover/backend-a.md.',
        ]);
      },
    );

    test("a wait does not hold the builder's own blocked answer (issue 54)", () => {
      const { t, at, desk } = moving(onHead({ ci: 'pending' }));
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([]);
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        `# Current\nTASK BACKSTOP ${OLD} blocked: waiting on a fixture\n## History\n`,
      );
      at('2026-12-10T10:20:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain('Status: blocked (details in the handover)');
    });

    test('a review lost past its limit is a move: its own notice tells the builder, and the relay waits an hour (issue 54)', () => {
      const { t, at, desk } = moving(onHead({}));
      reviewing(t.home, [reviewRow('active')]);
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([]);
      // The review runner gives up on the session (review-runner.ts), and
      // lostReviewNotice tells the builder to ask again.
      reviewing(t.home, [
        {
          ...reviewRow('failed'),
          finishedAt: '2026-12-10T10:30:00.000Z',
        },
      ]);
      at('2026-12-10T10:40:00Z');
      at('2026-12-10T11:29:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T11:31:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain('last moved 1h 1m ago');
    });

    test('a review lost before the check-in, or of an older head, is no move (issue 54)', () => {
      const { t, at, desk } = moving(onHead({}));
      reviewing(t.home, [
        { ...reviewRow('failed'), finishedAt: '2026-12-10T09:50:00.000Z' },
        {
          ...reviewRow('failed', older),
          id: 'ffffffff-1111-4222-8333-000000004008',
          finishedAt: '2026-12-10T10:05:00.000Z',
        },
      ]);
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain(
        'no push, review, check or queue change seen',
      );
    });

    test('a queue wait past its own limit is reported by its own notice, not as blocked (issue 54)', () => {
      const { t, at, desk, pull } = moving(
        onHead({
          draft: false,
          labels: ['queued'],
          queueDeadChecks: ['Pre-queue checks: cancelled'],
          queueDeadSince: '2026-12-10T09:00:00Z',
        }),
      );
      pull.draft = false;
      at(NOW);
      at('2026-12-10T12:30:00Z');
      expect(desk()).toEqual([]);
      expect(
        approvedWaitingLines(
          t.state,
          new Date('2026-12-10T12:30:00Z'),
          // The factory asked Mergify to queue the head at 09:00.
          () => Date.parse('2026-12-10T09:00:00Z'),
        ),
      ).toEqual([
        `ACTION approved-waiting pr:4007 ${head}:Pre-queue_checks=cancelled 210`,
      ]);
    });

    test('a push to the pull request ends the wait on its old head (issue 54)', () => {
      const { at, desk, pull } = moving(onHead({ ci: 'pending' }));
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([]);
      // The push is a move, held for its hour; the old head's checks are not a wait.
      pull.head.sha = newer;
      at('2026-12-10T10:20:00Z');
      at('2026-12-10T11:19:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T11:21:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain('last moved 1h 1m ago');
    });

    test.each([
      ['closed', 'Session closed.'],
      [null, 'Session no longer listed.'],
    ] as const)(
      'a session that is %s is relayed although its pull request moves',
      (status, says) => {
        const { at, desk, live, pull } = moving();
        at(NOW);
        pull.head.sha = newer;
        live.status = status;
        at('2026-12-10T10:15:00Z');
        expect(desk()).toHaveLength(1);
        expect(desk()[0]).toContain(says);
      },
    );

    test.each([
      // An idle session is woken first (rule 6), and relayed only when it
      // stays silent for another reply wait.
      [
        'idle',
        'Session idle, woken 10m ago with no answer. Pull requests: #4007',
      ],
      ['running', 'Session in a turn. Pull requests: #4007'],
    ] as const)(
      'the relay names a %s session and its pull requests',
      (status, says) => {
        const { t, at, desk, live } = moving();
        at(NOW);
        live.status = status;
        at('2026-12-10T10:10:00Z');
        at('2026-12-10T10:20:00Z');
        expect(desk()).toHaveLength(1);
        expect(desk()[0]).toContain(says);
        // A session in a turn is at work, so it is no silent owner.
        expect(silentSessions(t.home).has(OLD)).toBe(status === 'idle');
      },
    );

    // Rule 6 (issue 3): the mover's record of the head (pr-mover.json, the
    // watch tick's), and the head's CI as GitHub lists it.
    const moverAt = (home: string, state: string, since: string) =>
      writeFileSync(
        join(home, 'pr-mover.json'),
        JSON.stringify({
          v: 1,
          prs: {
            4007: {
              head,
              headSince: '2026-12-10T08:00:00.000Z',
              state,
              since,
              owner: OLD,
              actions: [],
            },
          },
          passes: [],
          hours: {},
        }),
      );
    /** One run of the head whose job has waited since `queuedAt`, on a pool whose runners are `busy`. */
    const runnersBusy = (
      t: ReturnType<typeof moving>['t'],
      queuedAt: string,
      busy: boolean[],
    ) => {
      const run = t.deps.run;
      const ok = (value: unknown): RunResult => ({
        code: 0,
        stdout: JSON.stringify(value),
        stderr: '',
      });
      const labels = ['self-hosted', 'shop-fleet-light'];
      const reads: string[] = [];
      t.deps.run = (command, args, options) => {
        const path = command === 'gh' && args[0] === 'api' ? args[1] : '';
        if (path?.includes('/actions/')) reads.push(path);
        if (
          path ===
          `repos/${PRODUCT_REPO}/actions/runs?head_sha=${head}&per_page=100`
        )
          return ok({
            total_count: 1,
            workflow_runs: [
              { id: 7001, head_sha: head, status: 'in_progress' },
            ],
          });
        if (
          path ===
          `repos/${PRODUCT_REPO}/actions/runs/7001/jobs?filter=latest&per_page=100`
        )
          return ok({
            total_count: 1,
            jobs: [
              {
                id: 9002,
                name: 'checks-web',
                status: 'queued',
                created_at: queuedAt,
                runner_id: null,
                runner_name: null,
                labels,
              },
            ],
          });
        if (path === `repos/${PRODUCT_REPO}/actions/runners?per_page=100`)
          return ok({
            total_count: busy.length,
            runners: busy.map((one, i) => ({
              id: i + 1,
              status: 'online',
              busy: one,
              labels: labels.map((name) => ({ name })),
            })),
          });
        if (path?.startsWith('orgs/'))
          return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
        return run(command, args, options);
      };
      /** How many times the head's runs were listed. */
      return () =>
        reads.filter((one) => one.includes('/actions/runs?head_sha=')).length;
    };
    const toSession = (t: ReturnType<typeof moving>['t']) =>
      sends(t.calls)
        .filter((call) => call[2] === OLD)
        .map((call) => call[3]!);

    test("an idle session that has not answered is woken once with its pull request's state, and the desk hears only if it stays silent (rule 6)", () => {
      const { t, at, desk, live } = moving();
      moverAt(t.home, 'draft-red', '2026-12-10T09:17:00.000Z');
      live.status = 'idle';
      at(NOW);
      expect(toSession(t)).toHaveLength(1);
      at('2026-12-10T10:10:00Z');
      expect(desk()).toEqual([]);
      expect(toSession(t)).toHaveLength(2);
      expect(toSession(t)[1]).toBe(
        `CHECK-IN: your elapsed-time check-in on issue 4099 has no answer in your handover yet. #4007 (draft, head d69d133, draft-red for 53m): its checks are red on this head: fix them and push. In the current section of your handover, add one line starting TASK BACKSTOP ${OLD} followed by "done soon", "blocked: <what>", or "needs more time: <why>", then keep working.`,
      );
      expect(kept(t.home).backstops?.[OLD]?.wokeAt).toBe(
        '2026-12-10T10:10:00.000Z',
      );
      // Once per check-in, and the desk waits a reply wait after the wake.
      at('2026-12-10T10:15:00Z');
      expect(toSession(t)).toHaveLength(2);
      expect(desk()).toEqual([]);
      expect(silentSessions(t.home)).toEqual(new Set());
      at('2026-12-10T10:20:00Z');
      // Silent after its wake: no live owner for the seat routing.
      expect(silentSessions(t.home)).toEqual(new Set([OLD]));
      expect(kept(t.home).backstops?.[OLD]?.silentAt).toBe(
        '2026-12-10T10:20:00.000Z',
      );
      expect(desk()).toEqual([
        'BLOCKED: backend-a on issue 4099 has run for 3h 20m. Status: no handover reply yet. Session idle, woken 10m ago with no answer. Pull requests: #4007 (draft, head d69d133, draft-red for 1h 3m); no push, review, check or queue change seen since the check-in. See handover/backend-a.md.',
      ]);
      at('2026-12-10T10:30:00Z');
      expect(desk()).toHaveLength(1);
      expect(toSession(t)).toHaveLength(2);
    });

    test('a session that answers after the wake is not relayed as silent (rule 6)', () => {
      const { t, at, desk, live } = moving();
      live.status = 'idle';
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(toSession(t)[1]).toContain(
        '#4007 (draft, head d69d133). In the current section',
      );
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        `# Current\nTASK BACKSTOP ${OLD} done soon\n## History\n`,
      );
      at('2026-12-10T10:20:00Z');
      expect(desk()).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]?.deskAt).toBe(
        '2026-12-10T10:20:00.000Z',
      );
      expect(silentSessions(t.home)).toEqual(new Set());
    });

    test('a wake that is not delivered is tried again on the next pass (rule 6)', () => {
      const { t, at, desk, live } = moving();
      live.status = 'idle';
      at(NOW);
      const run = t.deps.run;
      let refused = 0;
      t.deps.run = (command, args, options) =>
        command === 'paseo' &&
        args[0] === 'send' &&
        args[1] === OLD &&
        args.some((arg) => arg.startsWith('CHECK-IN:')) &&
        refused++ === 0
          ? { code: 1, stdout: '', stderr: 'temporarily unavailable' }
          : run(command, args, options);
      at('2026-12-10T10:10:00Z');
      expect(kept(t.home).backstops?.[OLD]?.wokeAt).toBeUndefined();
      at('2026-12-10T10:12:00Z');
      expect(kept(t.home).backstops?.[OLD]?.wokeAt).toBe(
        '2026-12-10T10:12:00.000Z',
      );
      expect(desk()).toEqual([]);
    });

    test("the relay names a head's job waiting on a full runner pool, with the pool's free runners (rule 6)", () => {
      const { t, at, desk, live } = moving();
      moverAt(t.home, 'working', '2026-12-10T09:00:00.000Z');
      runnersBusy(t, '2026-12-10T09:27:00Z', [true, true]);
      at(NOW);
      // A closed session cannot answer: it is relayed without a wake, and
      // is no live owner for the seat routing.
      live.status = 'closed';
      at('2026-12-10T10:10:00Z');
      expect(toSession(t)).toHaveLength(1);
      expect(silentSessions(t.home)).toEqual(new Set([OLD]));
      expect(desk()).toEqual([
        'BLOCKED: backend-a on issue 4099 has run for 3h 10m. Status: no handover reply yet. Session closed. Pull requests: #4007 (draft, head d69d133, working for 1h 10m, waiting 43 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free); no push, review, check or queue change seen since the check-in. See handover/backend-a.md.',
      ]);
    });

    test('a pool with a free runner, or a job under its limit, is no wait in the relay (rule 6)', () => {
      for (const [queuedAt, busy] of [
        ['2026-12-10T09:27:00Z', [true, false]],
        ['2026-12-10T09:50:00Z', [true, true]],
      ] as const) {
        const { t, at, desk, live } = moving();
        runnersBusy(t, queuedAt, [...busy]);
        at(NOW);
        live.status = 'closed';
        at('2026-12-10T10:10:00Z');
        expect(desk()).toHaveLength(1);
        expect(desk()[0]).toContain(
          'Pull requests: #4007 (draft, head d69d133);',
        );
      }
    });

    test('a wake that is never delivered gives way to the desk after two reply waits, and every try keeps the pool wait (rule 6)', () => {
      const { t, at, desk, live } = moving();
      const listed = runnersBusy(t, '2026-12-10T09:27:00Z', [true, true]);
      live.status = 'idle';
      at(NOW);
      const run = t.deps.run;
      const tried: string[] = [];
      t.deps.run = (command, args, options) => {
        const wake = args.find((arg) => arg.startsWith('CHECK-IN:'));
        if (command === 'paseo' && args[0] === 'send' && wake) {
          tried.push(wake);
          return { code: 1, stdout: '', stderr: 'temporarily unavailable' };
        }
        return run(command, args, options);
      };
      at('2026-12-10T10:10:00Z');
      expect(kept(t.home).backstops?.[OLD]?.wakeTriedAt).toBe(
        '2026-12-10T10:10:00.000Z',
      );
      at('2026-12-10T10:20:00Z');
      expect(desk()).toEqual([]);
      // The retried wake still names the wait, read only once.
      expect(tried).toHaveLength(2);
      expect(tried[0]).toContain(
        "waiting 43 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free, which is the pool's wait, not yours.",
      );
      expect(tried[1]).toContain(
        "waiting 53 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free, which is the pool's wait, not yours.",
      );
      expect(listed()).toBe(1);
      at('2026-12-10T10:30:00Z');
      expect(desk()).toEqual([
        'BLOCKED: backend-a on issue 4099 has run for 3h 30m. Status: no handover reply yet. Session idle, and a wake could not be delivered. Pull requests: #4007 (draft, head d69d133, waiting 63 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free); no push, review, check or queue change seen since the check-in. See handover/backend-a.md.',
      ]);
      expect(listed()).toBe(1);
      expect(silentSessions(t.home)).toEqual(new Set([OLD]));
      at('2026-12-10T10:40:00Z');
      expect(desk()).toHaveLength(1);
    });

    test('a woken session in a turn still has its reply wait before the desk hears (rule 6)', () => {
      const { t, at, desk, live } = moving();
      live.status = 'idle';
      at(NOW);
      at('2026-12-10T10:10:00Z');
      expect(kept(t.home).backstops?.[OLD]?.wokeAt).toBeDefined();
      // The wake started a turn, and a pass comes early.
      live.status = 'running';
      at('2026-12-10T10:15:00Z');
      expect(desk()).toEqual([]);
      at('2026-12-10T10:20:00Z');
      expect(desk()).toHaveLength(1);
      expect(desk()[0]).toContain(
        'Session in a turn, woken 10m ago with no answer.',
      );
      // At work, so not silent.
      expect(silentSessions(t.home)).toEqual(new Set());
    });

    test("the heads' runs are read once before the wake and once after it, and not again for a queued or retried line (rule 6)", () => {
      for (const digest of [0, 60]) {
        const { t, at, live } = moving();
        t.deps.notices = { taskDigestMinutes: digest };
        const listed = runnersBusy(t, '2026-12-10T09:27:00Z', [true, true]);
        live.status = 'idle';
        at(NOW);
        const run = t.deps.run;
        // The desk cannot be reached, so each pass tries the line again.
        const tries: string[] = [];
        t.deps.run = (command, args, options) => {
          if (command === 'paseo' && args[0] === 'send' && args[1] === LEAD) {
            tries.push(args.join(' '));
            return { code: 1, stdout: '', stderr: 'temporarily unavailable' };
          }
          return run(command, args, options);
        };
        at('2026-12-10T10:10:00Z');
        expect(listed()).toBe(1);
        for (const time of ['10:20', '10:30', '10:40', '10:50'])
          at(`2026-12-10T${time}:00Z`);
        expect(listed()).toBe(2);
        // A retried line keeps the wait its read found, counted to its time.
        if (digest === 0) {
          expect(tries.length).toBeGreaterThan(1);
          expect(tries.at(-1)).toContain(
            'waiting 83 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free',
          );
        }
        expect(kept(t.home).backstops?.[OLD]?.pools).toEqual({
          [`${PRODUCT_REPO}#4007`]: {
            head,
            since: '2026-12-10T09:27:00.000Z',
            labels: ['self-hosted', 'shop-fleet-light'],
            total: 2,
            free: 0,
          },
        });
      }
    });

    test('a session marked silent is no longer silent once it answers, works or pushes (rule 6)', () => {
      const signs: [
        string,
        (
          t: ReturnType<typeof moving>['t'],
          live: ReturnType<typeof moving>['live'],
        ) => void,
      ][] = [
        [
          'answers',
          (t) =>
            writeFileSync(
              join(t.program, 'handover', 'backend-a.md'),
              `# Current\nTASK BACKSTOP ${OLD} needs more time: a long run\n## History\n`,
            ),
        ],
        ['works', (_, live) => (live.status = 'running')],
        [
          'pushes',
          (t) => {
            t.state.subjects['pr:4007']!.sha = newer;
          },
        ],
      ];
      for (const [, sign] of signs) {
        const { t, at, desk, live } = moving(onHead({}));
        at(NOW);
        live.status = 'closed';
        at('2026-12-10T10:10:00Z');
        expect(desk()).toHaveLength(1);
        expect(silentSessions(t.home)).toEqual(new Set([OLD]));
        at('2026-12-10T10:20:00Z');
        expect(silentSessions(t.home)).toEqual(new Set([OLD]));
        sign(t, live);
        at('2026-12-10T10:30:00Z');
        expect(silentSessions(t.home)).toEqual(new Set());
        expect(desk()).toHaveLength(1);
      }
    });

    test('a dry run says the wake it would send and sends and records nothing (rule 6)', () => {
      const { t, at, desk, live } = moving();
      live.status = 'idle';
      at(NOW);
      t.deps.mode = 'dry';
      at('2026-12-10T10:10:00Z');
      expect(text(t.out)).toContain(
        'DRY: would wake backend-a on issue 4099: CHECK-IN: your elapsed-time check-in on issue 4099 has no answer in your handover yet. #4007 (draft, head d69d133).',
      );
      expect(toSession(t)).toHaveLength(1);
      expect(desk()).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]?.wokeAt).toBeUndefined();
    });

    test('the relay says when the pull requests could not be read', () => {
      const { at, desk, live } = moving();
      at(NOW);
      live.pulls = null;
      at('2026-12-10T10:10:00Z');
      expect(desk()[0]).toContain(
        'Session in a turn. Its pull requests could not be read.',
      );
    });

    test('heads keep only keys the cost book accepts, so one odd repository cannot void it', () => {
      const pr = (repo: string, number: number, sha = head) =>
        ({ repo, number, head: sha, draft: true }) as Parameters<
          typeof pullHeads
        >[0] extends readonly (infer P)[] | null
          ? P
          : never;
      expect(pullHeads(null)).toBeNull();
      expect(pullHeads([])).toEqual({});
      expect(
        pullHeads([
          pr(PRODUCT_REPO, 4007),
          pr('owner/.hidden', 1),
          pr(PRODUCT_REPO, 12_345_678),
          pr(PRODUCT_REPO, 4008, 'abc1234'),
        ]),
      ).toEqual({ [`${PRODUCT_REPO}#4007`]: head });
    });

    test('dry mode records no heads', () => {
      const { t, pull, at, desk } = moving();
      at(NOW);
      t.deps.mode = 'dry';
      pull.head.sha = newer;
      at('2026-12-10T10:15:00Z');
      expect(desk()).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]?.heads).toEqual({
        [`${PRODUCT_REPO}#4007`]: head,
      });
      expect(kept(t.home).backstops?.[OLD]?.movedAt).toBeUndefined();
    });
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

  describe('counts active turns, not waiting (product model trial, 2026-12-21)', () => {
    const session = (status: string, created = '2026-12-10T02:00:00Z') => ({
      id: OLD,
      role: 'backend-a',
      task: '4099',
      status,
      created,
    });
    const warnings = (t: ReturnType<typeof setup>) =>
      sends(t.calls).filter((call) => call[3]?.startsWith('TASK HARD STOP:'));
    const activeOf = (t: ReturnType<typeof setup>) =>
      (
        JSON.parse(readFileSync(join(t.home, 'task-costs.json'), 'utf8')) as {
          active?: Record<string, { ms: number }>;
        }
      ).active?.[OLD]?.ms;

    test.each([
      ['active', WORKED - 30 * 60_000, '2026-12-10T02:30:00Z'],
      ['wall', 0, '2026-12-09T11:00:00Z'],
    ] as const)(
      'warns once at the %s deadline across passes',
      (_, ms, created) => {
        const t = setup({
          events: [claimed],
          sessions: [session('idle', created)],
          active: { [OLD]: ms },
          cooldowns: only,
        });
        appendLines(t.deps.paths, t.lines);
        for (const iso of [NOW, '2026-12-10T10:05:00Z']) {
          t.deps.now = () => new Date(iso);
          recycle(t.deps, current(t.deps.paths));
        }
        const messages = sends(t.calls).filter((call) =>
          call[3]?.startsWith('TASK WARNING:'),
        );
        expect(messages.map((call) => call[2])).toEqual([OLD]);
        expect(messages[0]?.[3]).toContain('Commit and push');
        expect(warnings(t)).toEqual([]);
      },
    );

    test.each([
      ['queued', true, 0],
      ['landed', true, 0],
      ['review', true, 0],
      ['landed', false, 1],
      ['closed', false, 1],
    ] as const)(
      'advance notice for a %s pull request with a queue label (current task: %s)',
      (state, own, count) => {
        const t = setup({
          events: [
            claimed,
            {
              subject: 'pr:4200',
              state,
              by: 'collector:slots',
              fields: {
                refs: [own ? 'issue:4099' : 'issue:4100'],
                owner_role: 'backend-a',
                labels: ['queued'],
                owner: OLD,
                fixedIssues: [own ? 4099 : 4100],
                landed_at: NOW,
              },
            },
          ],
          sessions: [session('idle')],
          active: { [OLD]: WORKED - 30 * 60_000 },
          cooldowns: only,
        });
        appendLines(t.deps.paths, t.lines);
        recycle(t.deps, current(t.deps.paths));
        expect(
          sends(t.calls).filter((call) => call[3]?.startsWith('TASK WARNING:')),
        ).toHaveLength(count);
      },
    );

    test('a session that waited most of its eight hours is not stopped', () => {
      const t = setup({
        events: [claimed],
        sessions: [session('idle')],
        active: { [OLD]: 2 * 60 * 60_000 },
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      t.deps.now = () => new Date('2026-12-10T10:30:00Z');
      recycle(t.deps, current(t.deps.paths));
      expect(warnings(t)).toEqual([]);
      // An idle pass adds nothing.
      expect(activeOf(t)).toBe(2 * 60 * 60_000);
    });

    test('a running session adds the time since the last pass, at most fifteen minutes a pass, and is stopped at eight hours of it', () => {
      const t = setup({
        events: [claimed],
        sessions: [session('running')],
        active: { [OLD]: WORKED - 20 * 60_000 },
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      const at = (iso: string) => {
        t.deps.now = () => new Date(iso);
        recycle(t.deps, current(t.deps.paths));
      };
      at('2026-12-10T10:10:00Z');
      expect(activeOf(t)).toBe(WORKED - 10 * 60_000);
      expect(warnings(t)).toEqual([]);
      // A two-hour gap (a sleeping Mac) counts as one pass's worth.
      at('2026-12-10T12:10:00Z');
      expect(activeOf(t)).toBe(WORKED + 5 * 60_000);
      expect(warnings(t).map((call) => call[2])).toEqual([OLD]);
      expect(warnings(t)[0]?.[3]).toContain('of active work');
    });

    test('a session without a listed creation time is still stopped from what inspect reads', () => {
      const t = setup({
        events: [claimed],
        sessions: [{ ...session('idle'), listed: null }],
        active: { [OLD]: WORKED },
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(warnings(t).map((call) => call[2])).toEqual([OLD]);
      expect(warnings(t)[0]?.[3]).toContain('of active work');
    });

    test('eight hours of active work does not stop a session inspect shows is under eight hours old', () => {
      const t = setup({
        events: [claimed],
        sessions: [
          {
            ...session('idle', '2026-12-10T03:00:00Z'),
            listed: '2026-12-10T01:00:00Z',
          },
        ],
        active: { [OLD]: WORKED },
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(warnings(t)).toEqual([]);
    });

    test('a dry pass samples nothing and writes no active time', () => {
      const t = setup({
        mode: 'dry',
        events: [claimed],
        sessions: [session('running')],
        active: { [OLD]: 60 * 60_000 },
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      const path = join(t.home, 'task-costs.json');
      const before = readFileSync(path, 'utf8');
      t.deps.now = () => new Date('2026-12-10T10:10:00Z');
      recycle(t.deps, current(t.deps.paths));
      expect(readFileSync(path, 'utf8')).toBe(before);
    });

    test('a cost book with malformed active time is rejected', () => {
      const good = { finished: {}, told: {} };
      expect(
        parseCostBook({ ...good, active: { [OLD]: { ms: 1, seenAt: NOW } } }),
      ).not.toBeNull();
      for (const active of [
        [],
        'x',
        { 'not-a-session': { ms: 1, seenAt: NOW } },
        { [OLD]: { ms: -1, seenAt: NOW } },
        { [OLD]: { ms: 1.5, seenAt: NOW } },
        { [OLD]: { ms: 1, seenAt: 'later' } },
      ])
        expect(parseCostBook({ ...good, active })).toBeNull();
    });

    test('a task waiting twenty-four hours in all is stopped whatever its active time', () => {
      const t = setup({
        events: [claimed],
        sessions: [session('idle', '2026-12-09T09:59:00Z')],
        active: { [OLD]: 60 * 60_000 },
        cooldowns: only,
      });
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      expect(warnings(t).map((call) => call[2])).toEqual([OLD]);
      expect(warnings(t)[0]?.[3]).toContain('in all');
    });
  });

  test.each(['pushed', 'unpushed', 'dirty', 'unknown', 'prefix'])(
    'saves the %s worktree after grace and keeps it',
    (status) => {
      const t = setup({
        active: { [OLD]: WORKED },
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
      const cwd = join(t.program, 'wt-old');
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      if (status !== 'unknown') {
        git('init', '-q', '-b', 'topic');
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.org',
          'commit',
          '--allow-empty',
          '-qm',
          'work',
        );
        if (status === 'prefix')
          git('update-ref', 'refs/remotes/origin/topic/other', 'HEAD');
        if (status === 'dirty') writeFileSync(join(cwd, 'local'), 'save me');
      }
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, current(t.deps.paths));
      const message = sends(t.calls).find((call) =>
        call[3]?.startsWith('TASK HARD STOP:'),
      )![3]!;
      expect(message).toContain('Commit and push');
      if (status !== 'unknown') expect(message).toContain('topic');
      if (status === 'pushed')
        git('update-ref', 'refs/remotes/origin/topic', 'HEAD');
      t.deps.now = () => new Date('2026-12-10T10:10:00Z');
      recycle(t.deps, current(t.deps.paths));
      const work = kept(t.home).hardStops?.[OLD]?.work;
      if (status === 'unknown') expect(work).toEqual({});
      else
        expect(work).toEqual({
          branch: 'topic',
          head: git('rev-parse', 'HEAD'),
          clean: status !== 'dirty',
          pushed: status === 'pushed',
        });
      expect(existsSync(cwd)).toBe(true);
      expect(
        sends(t.calls).find(
          (call) => call[2] === LEAD && call[3]?.includes('hard stop'),
        )?.[3],
      ).toContain('Worktree');
    },
  );

  test('the eight-hour stop asks for a handover once, then archives and releases once after grace', () => {
    const t = setup({
      active: { [OLD]: WORKED },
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

  test('a hard stop keeps the claim until the archived session finishes cancelling requests', () => {
    const t = setup({
      active: { [OLD]: WORKED },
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
    const inner = createPaseoRuntime(t.deps.run);
    const old = inner.list().find((one) => one.id === OLD)!;
    const archive = vi.fn<typeof inner.archive>((id, options) => {
      inner.archive(id, options);
      if (archive.mock.calls.length === 1)
        throw new RuntimeError('relay ledger locked');
    });
    t.deps.runtime = { ...inner, kind: 'standalone', archive };
    const pass = (time: string) => {
      t.deps.now = () => new Date(time);
      return recycle(t.deps, current(t.deps.paths));
    };
    const owner = () =>
      current(t.deps.paths).subjects['issue:4099']?.fields.claimed_by;
    pass(NOW);
    expect(pass('2026-12-10T10:10:00Z')).toBe('failed');
    expect(inner.inspect(OLD).archived).toBe(true);
    const cwd = join(t.program, 'wt-old');
    execFileSync('git', ['init', '-q', '-b', 'reconciled'], { cwd });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        'commit',
        '--allow-empty',
        '-qm',
        'saved',
      ],
      { cwd },
    );
    const archived = [old];
    t.deps.runtime = {
      ...inner,
      kind: 'standalone',
      archive,
      list: (scope) => (scope?.includeArchived ? archived : []),
    };
    expect(owner()).toBe('backend-a:' + OLD.slice(0, 8));
    pass('2026-12-10T10:11:00Z');
    expect(kept(t.home).hardStops?.[OLD]?.work).toMatchObject({
      branch: 'reconciled',
      clean: true,
      pushed: false,
    });
    expect(archive).toHaveBeenCalledTimes(2);
    expect(archive).toHaveBeenNthCalledWith(2, OLD, {
      force: true,
      keepWorkspace: true,
    });
    expect(owner()).toBeUndefined();
  });

  test('a hard stop whose archive fails fails the pass at once and leaves nothing pending', () => {
    const t = setup({
      active: { [OLD]: WORKED },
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
      archiveFails: true,
    });
    appendLines(t.deps.paths, t.lines);
    t.deps.now = () => new Date(NOW);
    recycle(t.deps, current(t.deps.paths));
    t.deps.now = () => new Date('2026-12-10T10:10:00Z');
    t.out.length = 0;
    expect(recycle(t.deps, current(t.deps.paths))).toBe('failed');
    expect(text(t.out)).toContain(
      'could not archive backend-a (3c7d9fd3) at its task hard stop: next tick',
    );
    expect(text(t.out)).not.toContain('is not archived yet');
    expect(
      existsSync(join(t.deps.paths.root, 'recycle-pending-archives.json')),
    ).toBe(false);
  });

  test('the hard-stop notice carries a handoff the builder posted, in one message', () => {
    const t = setup({
      active: { [OLD]: WORKED },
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
      active: { [OLD]: WORKED },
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
        active: { [OLD]: WORKED },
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
      active: { [OLD]: WORKED },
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
    const prompt = (calls: string[][]) => runs(calls)[0]!.at(-1)!;

    test.each([
      ['free', 'assigned'],
      ['busy', 'assigned'],
      ['unread', 'assigned'],
      ['released', 'missing'],
      ['offline', 'missing'],
      ['offline', 'stale'],
      ['offline', 'fork'],
      ['offline', 'closed'],
      ['offline', 'unread'],
    ] as const)(
      'resumes a hard stop when the runner is %s and the old branch or pull is %s',
      (work, source) => {
        const adopted = 'backend-a/adopted';
        const t = setup({
          events: [ready(4099), openPull(adopted)],
          pulls:
            source === 'closed'
              ? []
              : [
                  {
                    number: 4010,
                    branch: adopted,
                    owner: OLD,
                    ownerRole: 'backend-a',
                    fork: source === 'fork',
                  },
                ],
          cooldowns: only,
          costs: {
            ...book([]),
            hardStops: { [OLD]: stopped({ deskAt: '2026-12-10T09:56:00Z' }) },
          },
        });
        appendLines(t.deps.paths, t.lines);
        const inner = createPaseoRuntime(t.deps.run);
        if (source === 'unread') {
          const run = t.deps.run;
          t.deps.run = (command, args, ...rest) =>
            command === 'gh' && args[1]?.includes('/pulls?')
              ? { code: 1, stdout: '', stderr: 'unavailable' }
              : run(command, args, ...rest);
        }
        const branch = 'backend-a/issue-4099-20261210-0200';
        const cwd = '/runner/worktrees/assigned';
        const host = 'build';
        writeInstallationSettings(t.home, {
          runtime: 'standalone',
          hosts:
            work === 'offline' || work === 'released'
              ? []
              : [
                  {
                    name: host,
                    ssh: 'build',
                    roles: ['builder'],
                    providers: ['claude'],
                    maxTurns: 2,
                  },
                ],
        });
        writeFileSync(
          join(t.home, 'runtime-roles.json'),
          JSON.stringify({ version: 1, maxTurns: 6, roles: {} }),
        );
        const git = (...args: string[]) =>
          execFileSync('git', args, {
            cwd: t.newTree,
            encoding: 'utf8',
          }).trim();
        if (source === 'missing' || source === 'stale') {
          git('init', '-q');
          const commit = (message: string) =>
            git(
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.org',
              'commit',
              '--allow-empty',
              '-qm',
              message,
            );
          commit('old');
          if (source === 'stale') git('branch', 'origin/' + branch);
          commit('adopted');
          git('branch', 'origin/' + adopted);
        }
        const create = vi.fn<typeof inner.workspace.create>((spec) => {
          if (
            (source === 'missing' || source === 'stale') &&
            spec.isolation === 'worktree'
          ) {
            expect(git('rev-parse', spec.base)).toBe(git('rev-parse', 'HEAD'));
          }
          return {
            id: NEW_WORKSPACE,
            cwd: work === 'offline' || work === 'released' ? t.newTree : cwd,
          };
        });
        const start = vi.fn<typeof inner.start>(() => ({ id: NEW }));
        const old = {
          id: OLD,
          workspaceId: OLD_WORKSPACE,
          cwd,
          host,
          status: 'closed',
          createdAt: stopped().startedAt,
          ...(work === 'released'
            ? {
                released: {
                  at: '2026-12-10T09:55:00Z',
                  reason: 'lost runner',
                  acceptedLoss: false,
                  branch,
                  head: 'a'.repeat(40),
                },
              }
            : {}),
          held: 'host-unreachable',
          heldAt: '2026-12-10T06:00:00Z',
        };
        t.deps.runtime = {
          ...inner,
          kind: 'standalone',
          start,
          list: (scope) => (scope?.includeArchived ? [old] : inner.list(scope)),
          inspect: (id) => ({
            ...inner.inspect(id),
            cwd,
            createdAt: old.createdAt,
            archived: true,
          }),
          remoteWork: () => (work === 'released' ? 'busy' : work),
          paths: () => ({
            file: (path) => '/runner/shared' + path,
            scratch: '/runner/scratch',
          }),
          workspace: {
            ...inner.workspace,
            create,
            list: () => [{ id: OLD_WORKSPACE, cwd, host, branch }],
          },
        };
        recycle(t.deps, t.state);
        if (source === 'unread' || work === 'busy' || work === 'unread') {
          expect(create).not.toHaveBeenCalled();
          expect(start).not.toHaveBeenCalled();
          return;
        }
        expect(create, t.out.join('\n')).toHaveBeenCalledTimes(1);
        if (work === 'free') {
          expect(create.mock.calls[0]![0]).toMatchObject({
            isolation: 'local',
            path: cwd,
            host,
          });
          expect(start.mock.calls[0]![0].host).toBe(host);
        } else {
          expect(create.mock.calls[0]![0]).toMatchObject({
            isolation: 'worktree',
            branch: source === 'closed' || source === 'fork' ? branch : adopted,
            base:
              'origin/' +
              (source === 'closed' || source === 'fork' ? branch : adopted),
          });
          expect(start.mock.calls[0]?.[0].prompt, t.out.join('\n')).toContain(
            'Unpushed commits',
          );
        }
      },
    );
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
        active: { [OLD]: WORKED },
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

    test.each([
      [2, 'b', true],
      [1, 'b', false],
      [2, 'a', false],
    ] as const)(
      'limit %i and current head %s decide the second resume',
      (limit, head, starts) => {
        const savedLimit = TASK_PROJECT.maxResumes;
        TASK_PROJECT.maxResumes = limit;
        try {
          const first = 'bbbbbbbb-1111-4222-8333-444444444444';
          const t = setup({
            events: [ready(4099), openPull()],
            cooldowns: only,
            costs: {
              ...book([]),
              hardStops: {
                [first]: stopped({
                  resumedAt: '2026-12-10T01:59:00Z',
                  resumedBy: OLD,
                  work: { head: 'a'.repeat(40) },
                }),
                [OLD]: stopped({
                  work: {
                    head: head.repeat(40),
                    clean: false,
                    pushed: false,
                    branch: 'topic',
                  },
                }),
              },
            },
          });
          appendLines(t.deps.paths, t.lines);
          recycle(t.deps, current(t.deps.paths));
          expect(runs(t.calls)).toHaveLength(starts ? 1 : 0);
          if (starts)
            expect(prompt(t.calls)).toContain('dirty, unpublished commits');
          else
            expect(toLead(t.calls)[0]?.[3]).toContain(
              limit === 1 ? 'resume limit' : 'no new commit',
            );
        } finally {
          TASK_PROJECT.maxResumes = savedLimit;
        }
      },
    );

    test('a second hard stop on the same issue goes to the desk and is not resumed again', () => {
      const t = setup({
        active: { [NEW]: WORKED },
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
      expect(toLead(t.calls)[0]![3]).toContain(
        'commit progress could not be verified',
      );
      expect(toLead(t.calls)[0]![3]).toContain('not resumed again');
      expect(kept(t.home).hardStops?.[NEW]?.resumedAt).toBeUndefined();
    });

    test.each([
      ["another slot's pull request", openPull('platform/issue-4099-x')],
      ['no pull request', ready(4098)],
    ])('%s: the desk is told as before and nothing is resumed', (_, pull) => {
      const t = setup({
        active: { [OLD]: WORKED },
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
        active: { [OLD]: WORKED },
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
          // In a turn: an idle one is woken before the desk hears (rule 6).
          status: 'running',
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
          // In a turn: an idle one is woken before the desk hears (rule 6).
          status: 'running',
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
    // It hands the issue back unlanded: the issue stays open (issue 200).
    const task = t.state.subjects['issue:4099']!.fields;
    delete task.claimed_by;
    delete task.claimed_at;
    delete task.claim_until;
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

  describe('a check-in on a task that landed (issue 200)', () => {
    const landing = (home: string, at: string, handoffIssues?: string[]) =>
      writeFileSync(
        join(home, 'factory-merge.json'),
        JSON.stringify({
          followups: {
            [FACTORY.repo]: {
              83: {
                landing: {
                  owner: OLD,
                  at: Date.parse(at),
                  ...(handoffIssues ? { handoffIssues } : {}),
                },
              },
            },
          },
        }),
      );
    const overdue = () =>
      setup({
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

    test('reaches no desk once its issue closed by the landing, before and after the archive', () => {
      const t = overdue();
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      // It lands without answering and waits out the revert window.
      landing(t.deps.paths.root, '2026-12-10T10:05:00Z');
      t.state.subjects['issue:4099']!.state = 'closed';
      t.deps.now = () => new Date('2026-12-10T10:15:00Z');
      recycle(t.deps, t.state);
      expect(archives(t.calls)).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
      expect(text(t.out)).toContain(
        'dropped the check-in on backend-a for issue 4099: its task landed',
      );
      t.deps.now = () => new Date('2026-12-10T10:25:00Z');
      recycle(t.deps, t.state);
      expect(archives(t.calls).map((call) => call[2])).toEqual([OLD]);
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
    });

    test('drops a pending check-in when its factory landing is recorded and the issue close is still a fold away', () => {
      const t = overdue();
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      landing(t.deps.paths.root, '2026-12-10T10:05:00Z');
      // Past the reply wait, inside the revert window, the issue still open.
      t.deps.now = () => new Date('2026-12-10T10:15:00Z');
      recycle(t.deps, t.state);
      expect(text(t.out)).toContain(
        'dropped the check-in on backend-a for issue 4099: its task landed',
      );
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
    });

    test.each([
      ['closed', 'closed'],
      ['still open, its close a fold away', 'open'],
    ])(
      'is not sent to a session waiting out its landing revert window, the issue %s',
      (_, issueState) => {
        const t = overdue();
        landing(t.deps.paths.root, '2026-12-10T09:55:00Z');
        t.state.subjects['issue:4099']!.state = issueState;
        recycle(t.deps, t.state);
        expect(text(t.out)).toContain(
          'factory PR #83 landed under 15 minutes ago',
        );
        expect(sends(t.calls)).toEqual([]);
        expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
      },
    );

    test('is still sent when the landing leaves the issue to hand off, or came before the session', () => {
      const handoff = overdue();
      landing(handoff.deps.paths.root, '2026-12-10T09:55:00Z', ['4099']);
      recycle(handoff.deps, handoff.state);
      expect(sends(handoff.calls).map((call) => call[2])).toEqual([OLD]);
      const earlier = overdue();
      landing(earlier.deps.paths.root, '2026-12-10T05:55:00Z');
      recycle(earlier.deps, earlier.state);
      expect(sends(earlier.calls).map((call) => call[2])).toEqual([OLD]);
    });

    test('drops a BLOCKED line already queued in the digest when the task lands', () => {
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
        costs: {
          finished: {},
          told: {},
          backstops: {
            [OLD]: {
              slot: 'backend-a',
              issue: '4099',
              startedAt: '2026-12-10T06:00:00Z',
              checkedAt: '2026-12-10T09:40:00Z',
            },
          },
          // A digest went out within the hour, so the line waits in it.
          digest: {
            lastSentAt: '2026-12-10T09:50:00Z',
            pending: [
              {
                key: `backstop:${OLD}`,
                line: 'BLOCKED: backend-a on issue 4099 has run for 4h 0m. Status: no handover reply yet. See handover/backend-a.md.',
                at: '2026-12-10T09:55:00Z',
              },
            ],
          },
        },
      });
      t.deps.notices = { taskDigestMinutes: 60 };
      t.state.subjects['issue:4099']!.state = 'closed';
      recycle(t.deps, t.state);
      expect(kept(t.home).digest?.pending ?? []).toEqual([]);
      expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
      t.deps.now = () => new Date('2026-12-10T11:00:00Z');
      recycle(t.deps, t.state);
      expect(sends(t.calls).filter((call) => call[2] === LEAD)).toEqual([]);
    });

    test('reaches no desk when its fixing pull request landed before its issue reads closed', () => {
      const t = overdue();
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      foldLines(t.state, [
        JSON.stringify({
          v: 1,
          ts: '2026-12-10T10:05:00Z',
          op: 'set',
          by: 'collector:github',
          subject: 'pr:4007',
          state: 'landed',
          fields: { fixedIssues: [4099], landed_at: '2026-12-10T10:05:00Z' },
        }),
      ]);
      t.deps.now = () => new Date('2026-12-10T10:15:00Z');
      recycle(t.deps, t.state);
      expect(archives(t.calls).map((call) => call[2])).toEqual([OLD]);
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      expect(kept(t.home).backstops?.[OLD]).toBeUndefined();
    });

    test('a landing from before the session started leaves its check-in to the desk', () => {
      const t = overdue();
      foldLines(t.state, [
        JSON.stringify({
          v: 1,
          ts: '2026-12-10T05:00:00Z',
          op: 'set',
          by: 'collector:github',
          subject: 'pr:4006',
          state: 'landed',
          fields: { fixedIssues: [4099], landed_at: '2026-12-10T05:00:00Z' },
        }),
      ]);
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD]);
      t.deps.now = () => new Date('2026-12-10T10:10:00Z');
      recycle(t.deps, t.state);
      t.deps.now = () => new Date('2026-12-10T10:20:00Z');
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((call) => call[2])).toEqual([OLD, OLD, LEAD]);
      expect(sends(t.calls)[2]![3]).toContain(
        'Session idle, woken 10m ago with no answer. It has no open pull request.',
      );
    });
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

  test('TASK COST and time checks batch into one hourly digest by default and send individually when digest=0', () => {
    const OTHER = '4d8e0fe4-2222-4000-8000-000000000002';
    const claimB = {
      ...claimed,
      subject: 'issue:4100',
      fields: { ...claimed.fields, claimed_by: 'platform:4d8e0fe4' },
    };
    const t = setup({
      events: [claimed, claimB],
      sessions: [
        { id: OLD, role: 'backend-a', task: '4099', cost: 40 },
        { id: OTHER, role: 'platform', task: '4100', cost: 35 },
      ],
      cooldowns: only,
      costs: book([5, 5, 5, 5, 5]),
    });
    // Both exceed cost on the same tick: one combined digest message.
    recycle(t.deps, t.state);
    const first = sends(t.calls).filter((c) => c[2] === LEAD);
    expect(first).toHaveLength(1);
    expect(first[0]![3]).toContain('TASK DIGEST (2 items):');
    expect(first[0]![3]).toContain('issue 4099');
    expect(first[0]![3]).toContain('issue 4100');

    // A backstop 20 minutes later is held until 60m after lastSentAt, then flushes.
    const saved = kept(t.home);
    saved.backstops = {
      [OLD]: {
        slot: 'backend-a',
        issue: '4099',
        startedAt: '2026-12-10T06:00:00Z',
        checkedAt: '2026-12-10T10:05:00Z',
      },
    };
    writeFileSync(
      join(t.home, 'task-costs.json'),
      JSON.stringify(saved, null, 2),
    );
    t.calls.length = 0;
    t.deps.now = () => new Date('2026-12-10T10:20:00Z');
    recycle(t.deps, t.state);
    expect(sends(t.calls).filter((c) => c[2] === LEAD)).toEqual([]);
    t.deps.now = () => new Date('2026-12-10T11:00:00Z');
    recycle(t.deps, t.state);
    const second = sends(t.calls).filter((c) => c[2] === LEAD);
    expect(second).toHaveLength(1);
    expect(second[0]![3]).toContain('BLOCKED: backend-a on issue 4099');

    // With taskDigestMinutes=0, each cost notice sends as its own immediate message.
    const off = setup({
      events: [claimed, claimB],
      sessions: [
        { id: OLD, role: 'backend-a', task: '4099', cost: 40 },
        { id: OTHER, role: 'platform', task: '4100', cost: 35 },
      ],
      cooldowns: only,
      costs: book([5, 5, 5, 5, 5]),
    });
    off.deps.notices = { taskDigestMinutes: 0 };
    recycle(off.deps, off.state);
    expect(sends(off.calls).filter((c) => c[2] === LEAD)).toHaveLength(2);
  });

  test('time checks are skipped while handover status is done soon or needs more time, unless disabled', () => {
    for (const status of [
      'Status: done soon',
      'Status: needs more time (waiting on CI)',
    ]) {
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
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        `# Current\n${status}\n## History\n`,
      );
      recycle(t.deps, t.state);
      expect(sends(t.calls)).toEqual([]);
      // Turning skipBackstopOnProgress off restores the check-in and lead notice.
      t.deps.notices = { skipBackstopOnProgress: false };
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((c) => c[2])).toEqual([OLD]);
      writeFileSync(
        join(t.program, 'handover', 'backend-a.md'),
        `# Current\nTASK BACKSTOP ${OLD} done soon\n## History\n`,
      );
      t.deps.now = () => new Date('2026-12-10T10:05:00Z');
      recycle(t.deps, t.state);
      expect(sends(t.calls).map((c) => c[2])).toEqual([OLD, LEAD]);
      expect(sends(t.calls)[1]![3]).toContain('Status: done soon');
    }
    // A builder replying "done soon" or "needs more time" after check-in also sends no lead notice by default.
    const reply = setup({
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
    recycle(reply.deps, reply.state);
    expect(sends(reply.calls).map((c) => c[2])).toEqual([OLD]);
    writeFileSync(
      join(reply.program, 'handover', 'backend-a.md'),
      `# Current\nTASK BACKSTOP ${OLD} needs more time: splitting PR\n## History\n`,
    );
    reply.deps.now = () => new Date('2026-12-10T10:05:00Z');
    recycle(reply.deps, reply.state);
    expect(sends(reply.calls).map((c) => c[2])).toEqual([OLD]);
    expect(kept(reply.home).backstops?.[OLD]?.deskAt).toBe(
      '2026-12-10T10:05:00.000Z',
    );
    // A stale Status line from before the session started does not suppress check-in.
    const staleHandover = setup({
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
    const staleFile = join(staleHandover.program, 'handover', 'backend-a.md');
    writeFileSync(staleFile, '# Current\nStatus: done soon\n## History\n');
    const earlier = new Date('2026-12-10T05:00:00Z');
    utimesSync(staleFile, earlier, earlier);
    recycle(staleHandover.deps, staleHandover.state);
    expect(sends(staleHandover.calls).map((c) => c[2])).toEqual([OLD]);
    // parseCostBook rejects malformed digest keys.
    expect(
      parseCostBook({
        finished: {},
        told: {},
        digest: {
          pending: [{ key: 'bad:key', line: 'x', at: NOW }],
        },
      }),
    ).toBeNull();
    // Symlink handover cannot suppress 3h check-in via the Status: branch either.
    const sym = setup({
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
    const symTarget = join(sym.program, 'linked-status.md');
    writeFileSync(symTarget, '# Current\nStatus: done soon\n## History\n');
    symlinkSync(symTarget, join(sym.program, 'handover', 'backend-a.md'));
    recycle(sym.deps, sym.state);
    expect(sends(sym.calls).map((c) => c[2])).toEqual([OLD]);
    // Queued backstop digest item is untouched in dry mode, dropped on done soon in on mode,
    // and never duplicated when switching taskDigestMinutes to 0.
    const queued = setup({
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
      costs: {
        finished: {},
        told: {},
        backstops: {
          [OLD]: {
            slot: 'backend-a',
            issue: '4099',
            startedAt: '2026-12-10T06:00:00Z',
            checkedAt: '2026-12-10T09:40:00Z',
          },
        },
        digest: {
          lastSentAt: '2026-12-10T09:50:00Z',
          pending: [
            {
              key: `backstop:${OLD}`,
              line: 'BLOCKED: backend-a on issue 4099 has run for 4h 0m. Status: no handover reply yet. See handover/backend-a.md.',
              at: '2026-12-10T09:55:00Z',
            },
          ],
        },
      },
    });
    writeFileSync(
      join(queued.program, 'handover', 'backend-a.md'),
      `# Current\nTASK BACKSTOP ${OLD} done soon\n## History\n`,
    );
    const beforeDry = readFileSync(
      join(queued.home, 'task-costs.json'),
      'utf8',
    );
    queued.deps.mode = 'dry';
    recycle(queued.deps, queued.state);
    expect(readFileSync(join(queued.home, 'task-costs.json'), 'utf8')).toBe(
      beforeDry,
    );
    queued.deps.mode = 'on';
    recycle(queued.deps, queued.state);
    expect(kept(queued.home).digest?.pending ?? []).toEqual([]);
    queued.deps.now = () => new Date('2026-12-10T11:00:00Z');
    recycle(queued.deps, queued.state);
    expect(sends(queued.calls).filter((c) => c[2] === LEAD)).toEqual([]);
    // Switching taskDigestMinutes to 0 while a backstop is already queued sends once, not twice.
    const toggle = setup({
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
      costs: {
        finished: {},
        told: {},
        backstops: {
          [OLD]: {
            slot: 'backend-a',
            issue: '4099',
            startedAt: '2026-12-10T06:00:00Z',
            checkedAt: '2026-12-10T09:40:00Z',
          },
        },
        digest: {
          lastSentAt: '2026-12-10T09:50:00Z',
          pending: [
            {
              key: `backstop:${OLD}`,
              line: 'BLOCKED: backend-a on issue 4099 has run for 4h 0m. Status: no handover reply yet. See handover/backend-a.md.',
              at: '2026-12-10T09:55:00Z',
            },
          ],
        },
      },
    });
    toggle.deps.notices = { taskDigestMinutes: 0 };
    recycle(toggle.deps, toggle.state);
    expect(sends(toggle.calls).filter((c) => c[2] === LEAD)).toHaveLength(1);
    // Non-lowercase-UUID agent IDs in tellCost fall back to direct send and never corrupt task-costs.json.
    const upperId = OLD.toUpperCase();
    const nonUuid = setup({
      events: [claimed],
      sessions: [
        {
          id: upperId,
          role: 'backend-a',
          task: '4099',
          cost: 40,
          created: '2026-12-10T09:55:00Z',
        },
      ],
      cooldowns: only,
      costs: book([5, 5, 5, 5, 5]),
    });
    recycle(nonUuid.deps, nonUuid.state);
    expect(sends(nonUuid.calls).filter((c) => c[2] === LEAD)).toHaveLength(1);
    const nonUuidBook = parseCostBook(
      JSON.parse(readFileSync(join(nonUuid.home, 'task-costs.json'), 'utf8')),
    );
    expect(nonUuidBook).not.toBeNull();
    expect(nonUuidBook?.digest).toBeUndefined();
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
        routing: {
          account: 'codex',
          effort: null,
          startedAt: '2026-12-10T08:00:00Z',
          role: 'backend',
          size: 'unknown',
          paths: [],
          landedAt: null,
          rounds: { g5: 0, g6: 0 },
          ciFailures: 0,
        },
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
      routing: {
        account: 'claude',
        effort: null,
        startedAt: '2026-12-10T08:00:00Z',
        role: 'backend',
        size: 'unknown',
        paths: [],
        landedAt: null,
        rounds: { g5: 0, g6: 0 },
        ciFailures: 0,
      },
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

  test('task-costs.json forgets a check-in the desk has had for 30 days', () => {
    const t = setup({
      events: [closed],
      sessions: [{ id: OLD, role: 'backend-a', task: '4099', cost: 7.5 }],
      cooldowns: only,
    });
    const notice = (deskAt?: string) => ({
      slot: 'backend-a',
      issue: '4100',
      startedAt: '2026-11-01T06:00:00Z',
      checkedAt: '2026-11-01T09:00:00Z',
      ...(deskAt ? { deskAt } : {}),
    });
    const kept30 = '11111111-2222-4333-8444-000000000001';
    const old = '11111111-2222-4333-8444-000000000002';
    const pending = '11111111-2222-4333-8444-000000000003';
    writeFileSync(
      join(t.home, 'task-costs.json'),
      JSON.stringify({
        ...book([]),
        backstops: {
          [kept30]: notice('2026-11-10T10:00:01Z'),
          [old]: notice('2026-11-10T10:00:00Z'),
          [pending]: notice(),
        },
      }),
    );
    recycle(t.deps, t.state);
    expect(kept(t.home).finished[OLD]?.cost).toBe(7.5);
    expect(Object.keys(kept(t.home).backstops ?? {}).sort()).toEqual([
      kept30,
      pending,
    ]);
  });

  const validBackstop = {
    slot: 'backend-a',
    issue: '4099',
    startedAt: '2026-12-10T06:00:00Z',
    checkedAt: NOW,
  };
  const backstopRecord = (
    override: Partial<typeof validBackstop> & Record<string, unknown>,
  ) =>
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

  test('round-trips progress and the two advance notice times', () => {
    const record = JSON.parse(
      hardStopRecord({
        resumes: 1,
        work: {
          branch: 'topic',
          head: 'a'.repeat(40),
          clean: false,
          pushed: true,
        },
      }),
    );
    record.active = {
      [NEW]: { ms: 1, seenAt: NOW, activeWarnedAt: NOW, wallWarnedAt: NOW },
    };
    expect(parseCostBook(JSON.parse(JSON.stringify(record)))).toEqual(record);
  });

  test.each([
    ['negative resumes', hardStopRecord({ resumes: -1 })],
    [
      'a worktree with an invalid commit',
      hardStopRecord({ work: { head: 'HEAD' } }),
    ],
    [
      'a worktree with a numeric branch',
      hardStopRecord({ work: { branch: 42 } }),
    ],
    [
      'a worktree with invalid cleanliness',
      hardStopRecord({ work: { clean: 0 } }),
    ],
    [
      'a worktree with invalid publication',
      hardStopRecord({ work: { pushed: 'yes' } }),
    ],
    ...['activeWarnedAt', 'wallWarnedAt'].map((field) => [
      'invalid ' + field,
      JSON.stringify({
        finished: {},
        told: {},
        active: { [OLD]: { ms: 1, seenAt: NOW, [field]: 'never' } },
      }),
    ]),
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
      'a backstop with a short head',
      backstopRecord({ heads: { 'owner/repo#4007': 'abc1234' } }),
    ],
    [
      'a backstop head keyed by a path',
      backstopRecord({ heads: { '../repo#4007': 'a'.repeat(40) } }),
    ],
    ['a backstop with a bad move time', backstopRecord({ movedAt: 'soon' })],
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

  test('a builder with a prompt is busy despite its green-light wait for checks, so no second seat opens', () => {
    const t = waitingSeat();
    const runtime = createPaseoRuntime(t.deps.run);
    let open = true;
    t.deps.runtime = {
      ...runtime,
      send: () => ({ delivered: false, error: 'offline' }),
      pendingRequests: () =>
        open
          ? [{ agentId: OLD, id: 'ask-1', name: 'Bash', description: '-' }]
          : [],
    };
    recycle(t.deps, t.state);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(archives(t.calls)).toEqual([]);
    expect(text(t.out)).not.toContain('second session: #77');
    open = false;
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a-2: its seat's other session only waits",
    );
    t.deps.now = () => new Date(Date.parse(NOW) + 10 * 60000);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-a-2']]);
  });

  test('only once two ticks see the first session waiting', () => {
    const t = waitingSeat({ unseen: true });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a-2: its seat's other session only waits (#77 is running checks) and issue 4100 is ready",
    );
  });

  test('keeps two-tick agreement for a second session even on a train-priority issue', () => {
    const t = waitingSeat({
      unseen: true,
      events: [firstTask, pull(), ready(4100, { train_priority: true })],
    });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([]);
    expect(text(t.out)).toContain(
      "waiting: backend-a-2: its seat's other session only waits (#77 is running checks) and issue 4100 is ready; it is started only if the next tick agrees",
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

  test('a second session starts only with spare margin on its own account despite the deprecated cap', () => {
    vi.spyOn(
      TASK_PROJECT,
      'maxBuilderSessionsWithoutAccount',
      'get',
    ).mockReturnValue({ account: 'codex', limit: 6 });
    const codex = {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinking: 'high',
      mode: 'auto-review',
    };
    const near = 100 - 10;
    for (const usedPct of [near - 1, near]) {
      const t = waitingSeat();
      delete t.deps.maxBuilderSessions;
      t.deps.routes = { ...t.deps.routes, 'backend-b': [codex] };
      t.deps.seenLimits = () => [
        {
          account: 'codex',
          until: new Date('2026-12-10T12:00:00Z'),
          seen: new Date(NOW),
          session: OLD,
        },
      ];
      usage(t.home, usedPct);
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(usedPct < near ? [['role=backend-a-2']] : []);
      if (usedPct === near)
        expect(text(t.out)).toContain(
          'not started: backend-a-2: no second session: no account has room to spare',
        );
    }
  });

  test('existing builders count toward the configured ceiling regardless of the deprecated cap', () => {
    vi.spyOn(
      TASK_PROJECT,
      'maxBuilderSessionsWithoutAccount',
      'get',
    ).mockReturnValue({ account: 'codex', limit: 1 });
    const codex = {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinking: 'high',
      mode: 'auto-review',
    };
    const ceilingSetting = vi.spyOn(TASK_PROJECT, 'maxBuilderSessions', 'get');
    for (const ceiling of [1, 2]) {
      ceilingSetting.mockReturnValue(ceiling);
      const t = setup({
        events: [ready(4100), ready(4101)],
        sessions: [
          { id: OLD, role: 'backend-b', task: '4090', status: 'running' },
          { id: NEW, role: 'backend-b-2', task: '4091', status: 'running' },
        ],
        cooldowns: BUILDERS.filter((slot) => slot !== 'backend-a'),
      });
      delete t.deps.maxBuilderSessions;
      t.deps.routes = { ...t.deps.routes, 'frontend-a': [codex] };
      t.deps.seenLimits = () => [
        {
          account: 'codex',
          until: new Date('2026-12-10T12:00:00Z'),
          seen: new Date(NOW),
          session: OLD,
        },
      ];
      recycle(t.deps, t.state);
      expect(started(t)).toEqual(ceiling === 1 ? [] : [['role=backend-a']]);
      if (ceiling === 1)
        expect(text(t.out)).toContain(
          'not started: backend-a: 1 builder sessions run, the builder limit is 1 (maxBuilderSessions)',
        );
    }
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

  test("the lead's adopt request for a second slot beside a working session keeps the issue from nobody", () => {
    const request: Event[] = [
      ready(4200, { train_priority: true }),
      {
        subject: 'pr:4210',
        state: 'draft',
        by: 'collector:github',
        fields: {
          refs: ['issue:4200'],
          branch: 'backend-c/issue-4200-x',
          owner: null,
          owner_role: 'backend-c',
        },
      },
      {
        subject: 'issue:4200',
        by: 'lead:b1b75648',
        ts: NOW,
        fields: { adopt_request: { pr: 4210, slot: 'backend-a-2', at: NOW } },
      },
    ];
    // backend-a works (its checks failed): its second slot cannot start.
    const t = setup({
      events: [firstTask, pull({ ci: 'failure' }), ...request],
      sessions: [{ id: OLD, role: 'backend-a', task: '4090' }],
      rows: { 'backend-a': OLD },
      cooldowns: BUILDERS.filter(
        (slot) => slot !== 'backend-a-2' && slot !== 'backend-b',
      ),
      pulls: [OWN],
      startsPerTick: 1,
    });
    appendLines(t.deps.paths, t.lines);
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-b']]);
    expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4200`);
  });

  test.each([
    ['its route has no margin for a second session', 'margin'],
    ['the second-session cap is reached', 'cap'],
  ])(
    "the lead's adopt request for a second slot that cannot start this pass lets another slot start the issue: %s",
    (_why, gate) => {
      const request: Event[] = [
        ready(4200, { train_priority: true }),
        {
          subject: 'pr:4210',
          state: 'draft',
          by: 'collector:github',
          fields: {
            refs: ['issue:4200'],
            branch: 'backend-c/issue-4200-x',
            owner: null,
            owner_role: 'backend-c',
          },
        },
        {
          subject: 'issue:4200',
          by: 'lead:b1b75648',
          ts: NOW,
          fields: {
            adopt_request: { pr: 4210, slot: 'backend-a-2', at: NOW },
          },
        },
      ];
      // backend-a only waits, so its second slot reaches the launch, where
      // one gate stops it.
      const t = waitingSeat({
        events: [firstTask, pull(), ready(4100), ...request],
        cooldowns: BUILDERS.filter(
          (slot) =>
            slot !== 'backend-a-2' &&
            slot !== 'backend-b' &&
            !(gate === 'cap' && slot.startsWith('backend-c')),
        ),
        ...(gate === 'cap'
          ? {
              maxSecondSessions: 1,
              sessions: [
                { id: OLD, role: 'backend-a', task: '4090' },
                {
                  id: 'aaaaaaaa-1111-4222-8333-000000000001',
                  role: 'backend-c',
                  task: '4091',
                  status: 'running',
                },
                {
                  id: 'aaaaaaaa-1111-4222-8333-000000000002',
                  role: 'backend-c-2',
                  task: '4092',
                  status: 'running',
                },
              ],
            }
          : {}),
      });
      if (gate === 'margin') usage(t.home, 90);
      appendLines(t.deps.paths, t.lines);
      recycle(t.deps, t.state);
      expect(text(t.out)).toContain(
        gate === 'cap'
          ? 'not started: backend-a-2: 1 seats run a second session, the most is 1 (maxSecondSessions)'
          : 'not started: backend-a-2: no second session: no account has room to spare',
      );
      expect(started(t)).toEqual([['role=backend-b']]);
      expect(runs(t.calls)[0]).toContain(`${PRODUCT.labels.taskSession}=4200`);
    },
  );

  test('a seat with no session is served before a second session', () => {
    const t = waitingSeat({ cooldowns: [], startsPerTick: 1 });
    recycle(t.deps, t.state);
    expect(started(t)).toEqual([['role=backend-b']]);
  });

  test('a recovered task restricted to a second seat does not outrank an idle free seat', () => {
    const recovery = {
      repo: FACTORY.repo,
      number: 251,
      head: HEAD,
      owner: NEW,
      notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
    };
    const t = setup({
      events: [
        ready(4090, {
          task_role: 'platform',
          claimed_by: `platform:${OLD.slice(0, 8)}`,
        }),
        pull({ owner_role: 'platform', branch: 'platform/issue-4090-x' }),
        ready(4099, { rank: 2 }),
        ready(4100, {
          rank: 2,
          required_capabilities: ['ci-host-access'],
          pr_recovery: recovery,
        }),
      ],
      sessions: [{ id: OLD, role: 'platform', task: '4090' }],
      rows: { platform: OLD },
      pulls: [
        { ...OWN, branch: 'platform/issue-4090-x' },
        {
          factory: true,
          number: 251,
          branch: 'platform/issue-4100-x',
          owner: NEW,
          body: [
            `<!-- factory-owner: ${NEW} -->`,
            '<!-- factory-owner-role: platform -->',
            `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
            'Refs: issue 4100',
          ].join('\n'),
        },
      ],
      startsPerTick: 1,
    });
    appendLines(t.deps.paths, t.lines);
    expect(recycle(t.deps, t.state)).toBe('done');
    expect(started(t)).toEqual([['role=backend-a']]);
    expect(runs(t.calls)[0]).toContain('task=4099');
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
      'not started: backend-a-2: 1 seats run a second session, the most is 1 (maxSecondSessions)',
    );
  });

  test('stops second sessions before current usage reaches 100%, while first sessions still start', () => {
    const margin = 10;
    const near = 100 - margin;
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

  test('second session never waits on projected quota and respects operating secondSessionMarginPct (issue 316)', () => {
    const weeklyReset = new Date(
      Date.parse(NOW) + 84 * 60 * 60_000,
    ).toISOString();
    // 40% weekly at mid-week projects 80% + 1% live session + 1% new start = 82%:
    // over 90 - 10 = 80, yet still starts and logs over-target projection.
    const projected = waitingSeat();
    writeFileSync(
      join(projected.home, 'subscription-usage.json'),
      JSON.stringify({
        checkedAt: NOW,
        readings: [
          {
            account: 'claude',
            window: 'weekly',
            usedPct: 40,
            resetsAt: weeklyReset,
            observedAt: '2026-12-10T09:59:00Z',
          },
        ],
        notified: {},
      }),
    );
    recycle(projected.deps, projected.state);
    expect(started(projected)).toEqual([['role=backend-a-2']]);
    expect(text(projected.out)).toContain(
      'every account with room projects over target',
    );

    // At 90% current 5-hour usage, default secondSessionMarginPct (10) refuses
    // the second session, while operating secondSessionMarginPct 0 admits it.
    const refused = waitingSeat();
    usage(refused.home, 90);
    recycle(refused.deps, refused.state);
    expect(started(refused)).toEqual([]);
    expect(text(refused.out)).toContain(
      'not started: backend-a-2: no second session: no account has room to spare: no account has room: claude has no weekly reading (limited until 2026-12-10T12:00:00.000Z)',
    );

    const previousPolicy = USAGE_POLICY.routingPolicy;
    USAGE_POLICY.routingPolicy = { secondSessionMarginPct: 0 };
    try {
      const admitted = waitingSeat();
      usage(admitted.home, 90);
      recycle(admitted.deps, admitted.state);
      expect(started(admitted)).toEqual([['role=backend-a-2']]);
    } finally {
      if (previousPolicy === undefined) delete USAGE_POLICY.routingPolicy;
      else USAGE_POLICY.routingPolicy = previousPolicy;
    }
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

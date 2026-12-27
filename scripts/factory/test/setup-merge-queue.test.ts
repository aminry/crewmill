import { writeFileSync } from 'node:fs';
import { setupStatePath } from '../setup/state-file.ts';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PULL_QUERY, QUEUE_QUERY } from '../merge-queue/github.ts';
import type { RunResult, Runner } from '../runner.ts';
import type { SetupCaller } from '../setup/approval.ts';
import { readsOnly } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import { checkProjectText } from '../setup/github-read.ts';
import type { Change, Question, SetupStep } from '../setup/step.ts';
import {
  ADMIT_SCRIPT,
  createMergeQueueStep,
} from '../setup/steps/merge-queue.ts';
import { admitTestPull } from '../setup/steps/merge-queue-admit.ts';
import {
  ENGINE_BRANCH_PREFIX,
  TEST_BRANCH_PREFIX,
} from '../setup/steps/merge-queue-read.ts';
import {
  addMergeGroupTrigger,
  checkTimeoutMinutes,
  githubQueueAvailability,
  mergeQueueRule,
  starterMergifyConfig,
  suggestEngine,
  TEST_MARKER_PATH,
  withLandingQueue,
} from '../setup/steps/merge-queue-edits.ts';
import { starterProjectFile } from '../setup/steps/project-file.ts';
import {
  ORIGIN,
  ownerProof,
  passkeyApply,
  withDashboard,
} from './setup-passkey.ts';

import { defaultProjectYaml, projectFixture } from './project-fixture.ts';
import { loadSetupState } from '../setup/state-file.ts';

const REPO = 'acme/shop';
const ACTIONS = 15368;
const MERGIFY_APP = 10562;
const NOW = Date.parse('2026-12-25T08:00:00Z');
const DAY = 24 * 60 * 60_000;
const CHECK = 'CI result';

const blobSha = (content: string) =>
  createHash('sha1').update(`blob ${content.length}\0${content}`).digest('hex');

const STARTER = starterProjectFile({
  repo: REPO,
  base: 'main',
  preset: 'solo',
  roles: ['platform'],
  checks: [CHECK],
});

/**
 * A project file whose own merge job runs Mergify from a deprecated
 * `factory.mergeQueue`, with the factory block the schema asks for beside it.
 */
const FACTORY_MERGIFY =
  STARTER.replace(/landing:\n(?: .*\n)+/, '') +
  String.raw`factory:
  repo: acme/shop
  label: Shop
  base: main
  reviewerLogin: acme-owner
  reviewers:
    g5:
      name: G5
      header:
        source: '^### G5 review of #(?<number>\d+) at (?<sha>[0-9a-f]{40})'
        flags: ''
      verdict:
        approves:
          source: '^APPROVE$'
          flags: ''
        word:
          source: '\*\*(APPROVE|CHANGES)'
          flags: ''
    g6:
      name: G6
      header:
        source: '^g6-approved (?<sha>[0-9a-f]{40})\b'
        flags: ''
  requiredChecks:
    - name: CI result
      app:
        id: 15368
        slug: github-actions
  mergeMethod: squash
  holdLabel: hold
  mergeQueue:
    bot: mergify[bot]
    branchPrefix: mergify/merge-queue/
    variable: FACTORY_MERGE_QUEUE
    value: mergify
    freezeVariable: FACTORY_MERGE_QUEUE_FREEZE
`;

const WORKFLOW = [
  'name: CI',
  '# Runs on every pull request.',
  'on:',
  '  pull_request:',
  '  push:',
  '    branches: [main]',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo ok',
  '',
].join('\n');

interface MockRun {
  name: string;
  appId?: number;
  appSlug?: string;
  path?: string;
  minutes?: number;
  status?: 'completed' | 'in_progress';
  conclusion?: string | null;
}

interface MockPull {
  number: number;
  branch: string;
  head: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: number | null;
  createdAt: number;
  mergeCommit: string | null;
  queued: boolean;
  byQueue: boolean;
  labels: string[];
}

interface Ruleset {
  id: number;
  name: string;
  rules: { type: string; parameters?: Record<string, unknown> }[];
}

interface Write {
  command: string;
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface MockOptions {
  ownerType?: 'User' | 'Organization';
  visibility?: 'public' | 'private';
  plan?: string | null;
  admin?: boolean;
  /** The project file on the base; null: none. */
  projectFile?: string | null;
  files?: Record<string, string>;
  /** Landings in the window: how many, and their CI minutes. */
  landings?: { count: number; minutes: number; mergify?: boolean };
  rulesets?: Ruleset[];
  variables?: Record<string, string>;
  /** Pull requests in Mergify's queue (open, labelled queued). */
  mergifyQueued?: number;
  /** Pull requests in GitHub's merge queue. */
  githubQueued?: number;
  /** Polls until the queued ones have landed. */
  drainAfterPolls?: number;
  /** Mergify reports a Summary check on new pull requests. */
  mergifyInstalled?: boolean;
  /** The checks a new pull request gets. */
  newPullChecks?: MockRun[];
  /** GitHub's queue takes a pull request out instead of landing it. */
  queueFails?: string;
  /** Writes (`DELETE <path>`) GitHub refuses. */
  refuse?: string[];
}

const protectMain = (extra: Ruleset['rules'] = []): Ruleset => ({
  id: 7,
  name: 'protect-main',
  rules: [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: false,
        required_status_checks: [{ context: CHECK, integration_id: ACTIONS }],
      },
    },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 0,
        allowed_merge_methods: ['squash'],
      },
    },
    ...extra,
  ],
});

/**
 * A GitHub with one repository: commits as file snapshots, branches, pull
 * requests with check runs, rulesets, variables and GitHub's merge queue,
 * answering the calls the step makes and recording every write.
 */
function mockGitHub(options: MockOptions = {}) {
  let counter = 0;
  const nextSha = () => (++counter).toString(16).padStart(40, 'a');
  const commits = new Map<string, Map<string, string>>();
  const branches = new Map<string, string>();
  const checkRuns = new Map<string, MockRun[]>();
  const pulls: MockPull[] = [];
  const rulesets: Ruleset[] = options.rulesets ?? [protectMain()];
  const variables = new Map<string, { value: string; updated: number }>(
    Object.entries(options.variables ?? {}).map(([name, value]) => [
      name,
      { value, updated: NOW - DAY },
    ]),
  );
  const writes: Write[] = [];
  const reads: string[][] = [];
  let polls = 0;
  const commit = (files: Map<string, string>) => {
    const sha = nextSha();
    commits.set(sha, files);
    return sha;
  };
  const main = commit(
    new Map(
      Object.entries({
        ...(options.projectFile === null
          ? {}
          : { '.factory/project.yml': options.projectFile ?? STARTER }),
        '.github/workflows/ci.yml': WORKFLOW,
        'README.md': '# Shop\n',
        ...options.files,
      }),
    ),
  );
  branches.set('main', main);
  const landings = options.landings ?? { count: 3, minutes: 10 };
  for (let i = 0; i < landings.count; i++) {
    const head = commit(new Map(commits.get(main)!));
    const mergedAt = NOW - (i + 1) * Math.floor((13 * DAY) / landings.count);
    pulls.push({
      number: 100 + i,
      branch: `topic-${i}`,
      head,
      state: 'closed',
      merged: true,
      mergedAt,
      createdAt: mergedAt - DAY,
      mergeCommit: nextSha(),
      queued: false,
      byQueue: false,
      labels: [],
    });
    checkRuns.set(head, [
      { name: 'lint', minutes: landings.minutes / 2 },
      { name: CHECK, minutes: landings.minutes },
      ...(landings.mergify
        ? [{ name: 'Summary', appId: MERGIFY_APP, appSlug: 'mergify' }]
        : []),
    ]);
  }
  for (let i = 0; i < (options.githubQueued ?? 0); i++)
    pulls.push({
      number: 300 + i,
      branch: `in-queue-${i}`,
      head: commit(new Map(commits.get(main)!)),
      state: 'open',
      merged: false,
      mergedAt: null,
      createdAt: NOW - DAY,
      mergeCommit: null,
      queued: true,
      byQueue: false,
      labels: [],
    });
  for (let i = 0; i < (options.mergifyQueued ?? 0); i++)
    pulls.push({
      number: 200 + i,
      branch: `queued-${i}`,
      head: commit(new Map(commits.get(main)!)),
      state: 'open',
      merged: false,
      mergedAt: null,
      createdAt: NOW - DAY,
      mergeCommit: null,
      queued: false,
      byQueue: false,
      labels: ['queued'],
    });

  const ok = (value: unknown): RunResult => ({
    code: 0,
    stdout: JSON.stringify(value),
    stderr: '',
  });
  const fail = (status: number, message = 'Not Found'): RunResult => ({
    code: 1,
    stdout: '',
    stderr: `gh: ${message} (HTTP ${status})\n`,
  });
  const iso = (ms: number | null) =>
    ms === null ? null : new Date(ms).toISOString();
  const resolve = (ref: string) =>
    branches.get(ref) ?? (commits.has(ref) ? ref : undefined);
  const suiteOf = (sha: string, path: string) =>
    createHash('sha1').update(`${sha} ${path}`).digest().readUInt32BE(0);
  const pullRow = (pull: MockPull) => ({
    number: pull.number,
    head: { sha: pull.head, ref: pull.branch, repo: { full_name: REPO } },
    created_at: iso(pull.createdAt),
    updated_at: iso(pull.mergedAt ?? pull.createdAt),
    merged_at: iso(pull.mergedAt),
    labels: pull.labels.map((name) => ({ name })),
  });
  /** GitHub's queue lands a queued pull request: the base takes its head's files. */
  const land = (pull: MockPull) => {
    pull.state = 'closed';
    pull.merged = true;
    pull.queued = false;
    pull.byQueue = true;
    pull.mergedAt = NOW;
    const sha = commit(new Map(commits.get(pull.head)!));
    branches.set('main', sha);
    pull.mergeCommit = sha;
  };
  /** A read of a queue: after enough of them, its pull requests have landed. */
  const drain = (queue: 'github' | 'mergify') => {
    polls++;
    if (polls >= (options.drainAfterPolls ?? 1))
      for (const pull of pulls)
        if (
          queue === 'mergify' ? pull.labels.includes('queued') : pull.queued
        ) {
          pull.labels = [];
          pull.queued = false;
          pull.state = 'closed';
        }
  };

  const graphql = (args: readonly string[]): RunResult => {
    const fields = new Map<string, string>();
    for (let i = 2; i < args.length; i += 2) {
      const [name, ...rest] = args[i + 1]!.split('=');
      fields.set(name!, rest.join('='));
    }
    const query = fields.get('query');
    if (query === QUEUE_QUERY) {
      drain('github');
      const queued = pulls.filter(
        (pull) => pull.queued || pull.labels.includes('queued'),
      );
      return ok({
        data: {
          repository: {
            mergeQueue: {
              entries: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: queued.map((pull) => ({
                  state: 'QUEUED',
                  pullRequest: { number: pull.number },
                })),
              },
            },
          },
        },
      });
    }
    if (query === PULL_QUERY) {
      const pull = pulls.find(
        (one) => one.number === Number(fields.get('number')),
      );
      if (!pull) return ok({ data: { repository: { pullRequest: null } } });
      if (pull.queued) {
        if (options.queueFails) {
          pull.queued = false;
          (pull as MockPull & { removed?: string }).removed =
            options.queueFails;
        } else land(pull);
      }
      const removed = (pull as MockPull & { removed?: string }).removed;
      return ok({
        data: {
          repository: {
            pullRequest: {
              id: `PR_${pull.number}`,
              number: pull.number,
              state: pull.merged
                ? 'MERGED'
                : pull.state === 'open'
                  ? 'OPEN'
                  : 'CLOSED',
              merged: pull.merged,
              mergedAt: iso(pull.mergedAt),
              mergedBy: pull.merged ? { login: 'someone' } : null,
              headRefOid: pull.head,
              mergeCommit: pull.mergeCommit ? { oid: pull.mergeCommit } : null,
              mergeQueueEntry: pull.queued ? { state: 'QUEUED' } : null,
              timelineItems: {
                nodes: pull.byQueue
                  ? [
                      {
                        __typename: 'RemovedFromMergeQueueEvent',
                        createdAt: iso(NOW),
                        reason: 'merged',
                        actor: {
                          __typename: 'Bot',
                          login: 'github-merge-queue',
                        },
                        beforeCommit: { oid: pull.mergeCommit },
                      },
                    ]
                  : removed
                    ? [
                        {
                          __typename: 'RemovedFromMergeQueueEvent',
                          createdAt: iso(NOW),
                          reason: removed,
                          actor: {
                            __typename: 'Bot',
                            login: 'github-merge-queue',
                          },
                          beforeCommit: { oid: pull.head },
                        },
                      ]
                    : [],
              },
            },
          },
        },
      });
    }
    if (query?.startsWith('mutation') && query.includes('enqueuePullRequest')) {
      writes.push({
        command: 'gh api graphql',
        method: 'MUTATION',
        path: 'enqueuePullRequest',
        body: { id: fields.get('id'), head: fields.get('head') },
      });
      const pull = pulls.find((one) => `PR_${one.number}` === fields.get('id'));
      if (!pull || pull.head !== fields.get('head'))
        return ok({ errors: [{ message: 'head moved' }] });
      pull.queued = true;
      return ok({
        data: {
          enqueuePullRequest: {
            mergeQueueEntry: {
              state: 'QUEUED',
              enqueuedAt: iso(NOW),
              headCommit: { oid: pull.head },
            },
          },
        },
      });
    }
    throw new Error(`unexpected GraphQL ${String(query).slice(0, 40)}`);
  };

  const run: Runner = (command, args, runOptions) => {
    if (command === process.execPath && args.includes(ADMIT_SCRIPT)) {
      const [repo, base, branch] = args.slice(args.indexOf(ADMIT_SCRIPT) + 1);
      writes.push({
        command: 'admit',
        method: 'COMMAND',
        path: branch!,
        body: {},
      });
      const error = admitTestPull(run, repo!, base!, branch!);
      return error
        ? { code: 1, stdout: '', stderr: `merge queue test: ${error}\n` }
        : { code: 0, stdout: '', stderr: '' };
    }
    if (command !== 'gh' || args[0] !== 'api')
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    if (args[1] === 'graphql') {
      reads.push([...args]);
      return graphql(args);
    }
    let method = 'GET';
    let target = '';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--method') method = args[++i]!;
      else if (args[i] === '--input') i++;
      else if (!args[i]!.startsWith('--')) target = args[i]!;
    }
    const url = new URL(`https://api.github.com/${target}`);
    const query = url.searchParams;
    const rest = decodeURIComponent(url.pathname).replace(`/repos/${REPO}`, '');
    const body = runOptions?.input
      ? (JSON.parse(runOptions.input) as Record<string, unknown>)
      : {};
    if (method === 'GET') reads.push([target]);
    else {
      writes.push({ command: 'gh api', method, path: target, body });
      if (options.refuse?.includes(`${method} ${target}`))
        return fail(403, 'Resource not accessible by integration');
    }

    if (target === 'repos/acme/other' && method === 'GET') return fail(404);
    if (rest === '' && method === 'GET')
      return ok({
        full_name: REPO,
        default_branch: 'main',
        owner: { type: options.ownerType ?? 'Organization' },
        visibility: options.visibility ?? 'public',
        archived: false,
        permissions: { admin: options.admin !== false, push: true },
      });
    if (url.pathname === '/orgs/acme')
      return options.plan ? ok({ plan: { name: options.plan } }) : fail(404);
    if (rest === '/branches/main')
      return ok({ name: 'main', commit: { sha: branches.get('main') } });
    const contents = /^\/contents(?:\/(.*))?$/.exec(rest);
    if (contents && method === 'GET') {
      const files = commits.get(resolve(query.get('ref') ?? 'main') ?? '');
      if (!files) return fail(404);
      const path = contents[1] ?? '';
      const text = files.get(path);
      if (text !== undefined)
        return ok({
          type: 'file',
          sha: blobSha(text),
          encoding: 'base64',
          content: Buffer.from(text).toString('base64'),
        });
      const prefix = path ? `${path}/` : '';
      const names = [
        ...new Set(
          [...files.keys()]
            .filter((file) => file.startsWith(prefix))
            .map((file) => file.slice(prefix.length).split('/')[0]!),
        ),
      ];
      if (!names.length) return fail(404);
      return ok(
        names.map((name) => ({
          name,
          type: files.has(prefix + name) ? 'file' : 'dir',
        })),
      );
    }
    if (contents && method === 'PUT') {
      const path = contents[1]!;
      const branch = String(body.branch);
      const head = branches.get(branch);
      if (!head) return fail(404, 'Branch not found');
      const files = new Map(commits.get(head)!);
      const current = files.get(path);
      if (current !== undefined && body.sha !== blobSha(current))
        return fail(409, 'does not match');
      if (current === undefined && body.sha !== undefined) return fail(422);
      files.set(
        path,
        Buffer.from(String(body.content), 'base64').toString('utf8'),
      );
      branches.set(branch, commit(files));
      return ok({ content: { path } });
    }
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (ref) {
      const sha = branches.get(ref[1]!);
      return sha
        ? ok({ ref: `refs/heads/${ref[1]}`, object: { sha } })
        : fail(404);
    }
    if (rest === '/git/refs' && method === 'POST') {
      const name = String(body.ref).replace('refs/heads/', '');
      if (branches.has(name)) return fail(422, 'Reference already exists');
      branches.set(name, String(body.sha));
      return ok({ ref: body.ref });
    }
    if (rest === '/pulls' && method === 'GET') {
      const state = query.get('state');
      // Mergify's queue (its labelled pull requests) empties as the step reads it.
      if (
        state === 'open' &&
        pulls.some((pull) => pull.labels.includes('queued'))
      )
        drain('mergify');
      const head = query.get('head');
      const rows = pulls
        .filter((pull) => pull.state === state)
        .filter(
          (pull) => !head || `${REPO.split('/')[0]}:${pull.branch}` === head,
        )
        .sort(
          (a, b) => (b.mergedAt ?? b.createdAt) - (a.mergedAt ?? a.createdAt),
        );
      const page = Number(query.get('page') ?? 1);
      const per = Number(query.get('per_page') ?? 30);
      const slice = rows.slice((page - 1) * per, page * per).map(pullRow);
      return ok(args.includes('--slurp') ? [slice] : slice);
    }
    if (rest === '/pulls' && method === 'POST') {
      const branch = String(body.head);
      const head = branches.get(branch);
      if (!head) return fail(422, 'head missing');
      const number = Math.max(0, ...pulls.map((pull) => pull.number)) + 1;
      pulls.push({
        number,
        branch,
        head,
        state: 'open',
        merged: false,
        mergedAt: null,
        createdAt: NOW,
        mergeCommit: null,
        queued: false,
        byQueue: false,
        labels: [],
      });
      checkRuns.set(head, [
        ...(options.newPullChecks ?? [{ name: CHECK, minutes: 5 }]),
        ...(options.mergifyInstalled
          ? [{ name: 'Summary', appId: MERGIFY_APP, appSlug: 'mergify' }]
          : []),
      ]);
      return ok({ number });
    }
    const pullFiles = /^\/pulls\/(\d+)\/files$/.exec(rest);
    if (pullFiles) {
      const pull = pulls.find((one) => one.number === Number(pullFiles[1]));
      if (!pull) return fail(404);
      const theirs = commits.get(pull.head)!;
      const ours = commits.get(branches.get('main')!)!;
      const changed = [...new Set([...theirs.keys(), ...ours.keys()])]
        .filter((path) => theirs.get(path) !== ours.get(path))
        .map((filename) => ({
          filename,
          status: !theirs.has(filename)
            ? 'removed'
            : ours.has(filename)
              ? 'modified'
              : 'added',
        }));
      return ok(args.includes('--slurp') ? [changed] : changed);
    }
    const runs = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(rest);
    if (runs) {
      const sha = runs[1]!;
      return ok({
        check_runs: (checkRuns.get(sha) ?? []).map((one) => ({
          name: one.name,
          app: {
            id: one.appId ?? ACTIONS,
            slug: one.appSlug ?? 'github-actions',
          },
          check_suite: {
            id: suiteOf(sha, one.path ?? '.github/workflows/ci.yml'),
          },
          status: one.status ?? 'completed',
          conclusion: one.conclusion === undefined ? 'success' : one.conclusion,
          started_at: iso(NOW - 2 * DAY),
          completed_at: iso(NOW - 2 * DAY + (one.minutes ?? 1) * 60_000),
        })),
      });
    }
    if (rest === '/actions/runs') {
      const sha = query.get('head_sha')!;
      const paths = new Set(
        (checkRuns.get(sha) ?? [])
          .filter((one) => (one.appId ?? ACTIONS) === ACTIONS)
          .map((one) => one.path ?? '.github/workflows/ci.yml'),
      );
      return ok({
        workflow_runs: [...paths].map((path) => ({
          path,
          check_suite_id: suiteOf(sha, path),
        })),
      });
    }
    if (rest === '/rules/branches/main')
      return ok(
        rulesets.flatMap((ruleset) =>
          ruleset.rules.map((rule) => ({ ...rule, ruleset_id: ruleset.id })),
        ),
      );
    if (rest === '/rulesets' && method === 'GET')
      return ok([
        rulesets.map((ruleset) => ({
          id: ruleset.id,
          name: ruleset.name,
          target: 'branch',
          source_type: 'Repository',
          enforcement: 'active',
        })),
      ]);
    const ruleset = /^\/rulesets\/(\d+)$/.exec(rest);
    if (ruleset) {
      const found = rulesets.find((one) => one.id === Number(ruleset[1]));
      if (!found) return fail(404);
      if (method === 'PUT') {
        found.rules = body.rules as Ruleset['rules'];
        return ok({ id: found.id });
      }
      return ok({
        id: found.id,
        name: found.name,
        target: 'branch',
        source_type: 'Repository',
        enforcement: 'active',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: found.rules,
        bypass_actors: [],
        updated_at: iso(NOW - DAY),
      });
    }
    const variable = /^\/actions\/variables(?:\/(.+))?$/.exec(rest);
    if (variable) {
      const name = variable[1];
      if (method === 'GET') {
        const found = name ? variables.get(name) : undefined;
        return found
          ? ok({ name, value: found.value, updated_at: iso(found.updated) })
          : fail(404);
      }
      if (method === 'POST') {
        variables.set(String(body.name), {
          value: String(body.value),
          updated: NOW,
        });
        return ok({});
      }
      if (method === 'PATCH') {
        if (!variables.has(name!)) return fail(404);
        variables.set(name!, { value: String(body.value), updated: NOW });
        return ok({});
      }
      if (method === 'DELETE') {
        variables.delete(name!);
        return ok({});
      }
    }
    throw new Error(`unexpected gh api ${method} ${target}`);
  };
  return {
    run,
    writes,
    reads,
    pulls,
    branches,
    variables,
    rulesets,
    checkRuns,
    fileOn: (branch: string, path: string) =>
      commits.get(branches.get(branch)!)?.get(path),
    /** A person merges a pull request: the base takes its head's files. */
    merge(number: number) {
      const pull = pulls.find((one) => one.number === number)!;
      pull.state = 'closed';
      pull.merged = true;
      pull.mergedAt = NOW;
      const sha = commit(new Map(commits.get(pull.head)!));
      branches.set('main', sha);
      pull.mergeCommit = sha;
    },
    openPulls: () => pulls.filter((pull) => pull.state === 'open'),
  };
}

function harness(
  gh: ReturnType<typeof mockGitHub>,
  options: {
    checkout?: string;
    interactive?: boolean;
    typed?: string[];
    caller?: SetupCaller;
  } = {},
) {
  const home = testTempDir('setup-merge-queue-');
  const out: string[] = [];
  const err: string[] = [];
  const shown: Question[] = [];
  const typed = [...(options.typed ?? [])];
  const people: Change[] = [];
  let slept = 0;
  const checkout = options.checkout ?? join(home, 'no-checkout');
  const step = createMergeQueueStep({
    checkout,
    now: () => NOW,
    sleep: async () => {
      slept++;
    },
    pollMs: 0,
  });
  const io: SetupIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    interactive: options.interactive ?? false,
    ask: async (question) => {
      shown.push(question);
      return typed.shift() ?? '';
    },
    confirm: async () => true,
    waitForPerson: async (change) => {
      if (!options.interactive)
        throw new Error(`setup: "${change.summary}" needs a person`);
      people.push(change);
    },
    now: () => new Date(NOW),
  };
  const deps: EngineDeps = {
    steps: [step as SetupStep],
    home,
    userHome: home,
    uid: 501,
    env: { FACTORY_HOME: home, FACTORY_PRODUCT_DIR: checkout },
    caller: options.caller ?? { kind: 'owner' },
    run: gh.run,
    io,
  };
  return { deps, home, out, err, shown, people, slept: () => slept, step };
}

const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: true,
  planJson: false,
  answers: { repo: REPO },
  ...overrides,
});

const answering = (mergeQueue: string, overrides: Partial<SetupOptions> = {}) =>
  options({ answers: { repo: REPO, mergeQueue }, ...overrides });

/** The step's entry in the `--plan --json` output. */
const planned = (h: { out: string[] }) =>
  (
    JSON.parse(h.out.join('\n')) as {
      steps: {
        detected: { lines: string[] };
        questions: Record<string, unknown>[];
      }[];
    }
  ).steps[0]!;

const writesOf = (gh: ReturnType<typeof mockGitHub>) =>
  gh.writes.map((write) =>
    write.command === 'admit'
      ? `admit ${write.path}`
      : `${write.method} ${write.path}`,
  );

describe('suggestEngine', () => {
  const yes = { state: 'yes' as const, reason: 'public' };
  const no = { state: 'no' as const, reason: 'personal account' };

  test('suggests none under two hours of CI a day, with the numbers that say so', () => {
    expect(
      suggestEngine(
        { landings: 14, medianMinutes: 30, maxMinutes: 40, sampled: 10 },
        yes,
      ),
    ).toEqual({
      engine: 'none',
      reason:
        '14 landings in 14 days at a median 30 minutes of CI is about 30 minutes of CI a day, under two hours, so a head behind the base costs at most one more CI run',
    });
    expect(
      suggestEngine(
        { landings: 1, medianMinutes: 0.4, maxMinutes: 0.4, sampled: 1 },
        yes,
      ).reason,
    ).toBe(
      '1 landing in 14 days at a median 0.4 minutes of CI is under a minute of CI a day, under two hours, so a head behind the base costs at most one more CI run',
    );
  });

  test("suggests GitHub's merge queue over two hours a day where it is available", () => {
    expect(
      suggestEngine(
        { landings: 56, medianMinutes: 40, maxMinutes: 50, sampled: 10 },
        yes,
      ),
    ).toEqual({
      engine: 'github',
      reason:
        "56 landings in 14 days at a median 40 minutes of CI is about 160 minutes of CI a day, over two hours, and GitHub's merge queue is available here with no outside app or account",
    });
  });

  test("suggests Mergify over two hours a day where GitHub's queue is not available", () => {
    expect(
      suggestEngine(
        { landings: 56, medianMinutes: 40, maxMinutes: 50, sampled: 10 },
        no,
      ),
    ).toEqual({
      engine: 'mergify',
      reason:
        "56 landings in 14 days at a median 40 minutes of CI is about 160 minutes of CI a day, over two hours, and GitHub's merge queue is not available here (personal account)",
    });
  });

  test('suggests none when nothing landed, no CI was read or the window is unreadable', () => {
    expect(
      suggestEngine(
        { landings: 0, medianMinutes: null, maxMinutes: null, sampled: 0 },
        yes,
      ).engine,
    ).toBe('none');
    expect(
      suggestEngine(
        { landings: 9, medianMinutes: null, maxMinutes: null, sampled: 0 },
        yes,
      ).reason,
    ).toBe(
      '9 landings in 14 days, but no CI was read on their heads, so start with no queue',
    );
    expect(suggestEngine(null, yes).engine).toBe('none');
  });
});

describe('githubQueueAvailability', () => {
  test("never offers a personal account's repository GitHub's queue", () => {
    for (const visibility of ['public', 'private'])
      expect(
        githubQueueAvailability({
          ownerType: 'User',
          visibility,
          plan: 'enterprise',
        }).state,
      ).toBe('no');
  });

  test("an organization's public repository has it, a private one only on Enterprise Cloud", () => {
    expect(
      githubQueueAvailability({
        ownerType: 'Organization',
        visibility: 'public',
        plan: null,
      }).state,
    ).toBe('yes');
    expect(
      githubQueueAvailability({
        ownerType: 'Organization',
        visibility: 'private',
        plan: 'enterprise',
      }).state,
    ).toBe('yes');
    expect(
      githubQueueAvailability({
        ownerType: 'Organization',
        visibility: 'internal',
        plan: null,
      }).state,
    ).toBe('yes');
    expect(
      githubQueueAvailability({
        ownerType: 'Organization',
        visibility: 'private',
        plan: 'team',
      }),
    ).toEqual({
      state: 'no',
      reason:
        "a private repository can use GitHub's merge queue only on GitHub Enterprise Cloud, and the organization's plan is team",
    });
    expect(
      githubQueueAvailability({
        ownerType: 'Organization',
        visibility: 'private',
        plan: null,
      }).state,
    ).toBe('unknown');
    expect(
      githubQueueAvailability({
        ownerType: null,
        visibility: 'public',
        plan: null,
      }).state,
    ).toBe('no');
  });
});

describe('addMergeGroupTrigger', () => {
  test('adds one line under a block mapping and keeps comments', () => {
    const edit = addMergeGroupTrigger(WORKFLOW);
    expect(edit).toEqual({
      text: WORKFLOW.replace('on:\n', 'on:\n  merge_group:\n'),
    });
  });

  test('adds the name to a flow list, a scalar and a block list', () => {
    expect(
      addMergeGroupTrigger('on: [push, pull_request]\njobs: {}\n'),
    ).toEqual({
      text: 'on: [push, pull_request, merge_group]\njobs: {}\n',
    });
    expect(
      addMergeGroupTrigger('on: pull_request # every one\njobs: {}\n'),
    ).toEqual({
      text: 'on: [pull_request, merge_group] # every one\njobs: {}\n',
    });
    expect(addMergeGroupTrigger('on:\n  - pull_request\njobs: {}\n')).toEqual({
      text: 'on:\n  - merge_group\n  - pull_request\njobs: {}\n',
    });
  });

  test('leaves a workflow that has merge_group as it is', () => {
    const text = 'on:\n  pull_request:\n  merge_group:\njobs: {}\n';
    expect(addMergeGroupTrigger(text)).toEqual({ text });
  });

  test('refuses what it cannot edit or would change beyond on:', () => {
    expect(addMergeGroupTrigger('jobs: {}\n')).toEqual({
      error: 'the workflow has no `on:` it can read',
    });
    expect(addMergeGroupTrigger('on: {pull_request: {}}\njobs: {}\n')).toEqual({
      error: 'the workflow names its events in a form setup does not edit',
    });
    expect(addMergeGroupTrigger('on: [\n')).toEqual({
      error: 'the workflow is not valid YAML',
    });
  });
});

describe('withLandingQueue', () => {
  const config = checkProjectText(STARTER, REPO, 'main').config!;

  test("names the engine with the step's freeze variable and keeps the rest of the file", () => {
    const edit = withLandingQueue(STARTER, 'github', config);
    if (!('text' in edit)) throw new Error(edit.error);
    expect(edit.text).toContain(
      "# The factory's settings for this repository.",
    );
    expect(parse(edit.text).landing).toEqual({
      queue: { engine: 'github', freezeVariable: 'MERGE_QUEUE_FREEZE' },
    });
    expect(checkProjectText(edit.text, REPO, 'main').error).toBeNull();
    const back = withLandingQueue(edit.text, 'none', config);
    expect('text' in back && parse(back.text).landing).toEqual({
      queue: { engine: 'none' },
    });
  });

  test('replaces a deprecated product.mergeQueue, which may not stand beside landing', () => {
    const legacy = STARTER.replace(/landing:\n(?: .*\n)+/, '').replace(
      'product:\n',
      'product:\n  mergeQueue:\n    bot: mergify[bot]\n    branchPrefix: mergify/merge-queue/\n    variable: MERGE_QUEUE\n    value: mergify\n',
    );
    const legacyConfig = checkProjectText(legacy, REPO, 'main').config!;
    const edit = withLandingQueue(legacy, 'mergify', legacyConfig);
    if (!('text' in edit)) throw new Error(edit.error);
    expect(parse(edit.text).product.mergeQueue).toBeUndefined();
    expect(checkProjectText(edit.text, REPO, 'main').error).toBeNull();
  });
  test('keeps the flow style of the lists it does not change', () => {
    for (const list of ['[CI result]', '[ CI result ]']) {
      const text = STARTER.replace(
        'queueChecks:\n    - CI result',
        `queueChecks: ${list}`,
      );
      const edit = withLandingQueue(text, 'github', config);
      if (!('text' in edit)) throw new Error(edit.error);
      expect(edit.text).toContain(`  queueChecks: ${list}\n`);
    }
  });

  test('keeps the settings of the engine in use, from a deprecated factory.mergeQueue of the same repository', () => {
    const legacyConfig = checkProjectText(
      FACTORY_MERGIFY,
      REPO,
      'main',
    ).config!;
    const kept = withLandingQueue(FACTORY_MERGIFY, 'mergify', legacyConfig);
    if (!('text' in kept)) throw new Error(kept.error);
    expect(parse(kept.text).factory?.mergeQueue).toBeUndefined();
    expect(parse(kept.text).landing).toEqual({
      queue: {
        engine: 'mergify',
        variable: 'FACTORY_MERGE_QUEUE',
        freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
      },
    });
    expect(checkProjectText(kept.text, REPO, 'main').error).toBeNull();
    const github = withLandingQueue(FACTORY_MERGIFY, 'github', legacyConfig);
    expect('text' in github && parse(github.text).landing).toEqual({
      queue: { engine: 'github', freezeVariable: 'MERGE_QUEUE_FREEZE' },
    });
  });
});

describe('starter files', () => {
  test('a .mergify.yml whose queue takes ready pull requests without the hold label once the checks pass', () => {
    const text = starterMergifyConfig({
      base: 'main',
      checks: [CHECK, 'lint: unit'],
      holdLabel: 'hold',
      mergeMethod: 'squash',
      timeoutMinutes: 60,
      variable: 'MERGE_QUEUE',
      value: 'mergify',
    });
    expect(parse(text)).toEqual({
      queue_rules: [
        {
          name: 'default',
          batch_size: 1,
          queue_conditions: [
            'base = main',
            '-draft',
            '-label = hold',
            'check-success = CI result',
            'check-success = lint: unit',
          ],
          merge_conditions: [
            '-label = hold',
            'check-success = CI result',
            'check-success = lint: unit',
          ],
          merge_method: 'squash',
          checks_timeout: '60 min',
        },
      ],
    });
    expect(text).toContain('MERGE_QUEUE is `mergify`');
  });

  test('the merge queue rule takes the merge method and a timeout from the CI read', () => {
    expect(checkTimeoutMinutes(null)).toBe(60);
    expect(
      checkTimeoutMinutes({
        landings: 3,
        medianMinutes: 5,
        maxMinutes: 7,
        sampled: 3,
      }),
    ).toBe(30);
    expect(
      checkTimeoutMinutes({
        landings: 3,
        medianMinutes: 50,
        maxMinutes: 64,
        sampled: 3,
      }),
    ).toBe(130);
    expect(
      checkTimeoutMinutes({
        landings: 3,
        medianMinutes: 300,
        maxMinutes: 300,
        sampled: 3,
      }),
    ).toBe(360);
    expect(
      mergeQueueRule({ mergeMethod: 'squash', timeoutMinutes: 40 }),
    ).toEqual({
      type: 'merge_queue',
      parameters: {
        check_response_timeout_minutes: 40,
        grouping_strategy: 'ALLGREEN',
        max_entries_to_build: 5,
        max_entries_to_merge: 5,
        merge_method: 'SQUASH',
        min_entries_to_merge: 1,
        min_entries_to_merge_wait_minutes: 5,
      },
    });
  });
});

describe('the read-only runner', () => {
  test('runs the GitHub engine queries, and no other GraphQL document', () => {
    expect(
      readsOnly('gh', [
        'api',
        'graphql',
        '-f',
        `query=${PULL_QUERY}`,
        '-f',
        'owner=acme',
        '-f',
        'name=shop',
        '-F',
        'number=7',
      ]),
    ).toBe(true);
    expect(
      readsOnly('gh', [
        'api',
        'graphql',
        '-f',
        `query=${QUEUE_QUERY}`,
        '-f',
        'owner=acme',
        '-f',
        'branch=main',
        '-F',
        'first=100',
      ]),
    ).toBe(true);
    expect(
      readsOnly('gh', ['api', 'graphql', '-f', 'query=mutation { x }']),
    ).toBe(false);
    expect(
      readsOnly('gh', ['api', 'graphql', '-f', `query=${PULL_QUERY} `]),
    ).toBe(false);
    // `-F name=@path` reads a file; a second document; a raw body.
    expect(
      readsOnly('gh', [
        'api',
        'graphql',
        '-f',
        `query=${PULL_QUERY}`,
        '-F',
        'number=@secret',
      ]),
    ).toBe(false);
    expect(
      readsOnly('gh', [
        'api',
        'graphql',
        '-f',
        `query=${PULL_QUERY}`,
        '-f',
        `query=${QUEUE_QUERY}`,
      ]),
    ).toBe(false);
    expect(
      readsOnly('gh', ['api', 'graphql', '-F', `query=${PULL_QUERY}`]),
    ).toBe(false);
    expect(
      readsOnly('gh', [
        'api',
        'graphql',
        '--input',
        '-',
        '-f',
        `query=${PULL_QUERY}`,
      ]),
    ).toBe(false);
    expect(
      readsOnly('gh', [
        'api',
        'graphql',
        '-f',
        `query=${PULL_QUERY}`,
        '--method',
        'POST',
      ]),
    ).toBe(false);
  });
});

describe('admitTestPull', () => {
  const BRANCH = `${TEST_BRANCH_PREFIX}0123456789ab`;
  const HEAD = 'a'.repeat(40);
  /** A GitHub that answers the admission's reads with these pulls and files. */
  const replying = (pulls: unknown[], files: Record<string, string>[]) => {
    const calls: string[][] = [];
    const run: Runner = (_command, args) => {
      calls.push([...args]);
      const target = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const reply = target.includes('/files')
        ? [files]
        : args[1] === 'graphql'
          ? { errors: [{ message: 'not reached in these tests' }] }
          : pulls;
      return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
    };
    return { run, calls };
  };
  const added = (filename: string) => ({ filename, status: 'added' });
  const pull = (ref = BRANCH, repo = REPO) => ({
    number: 9,
    head: { ref, sha: HEAD, repo: { full_name: repo } },
  });

  test('admits nothing but a test branch of the step', () => {
    const gh = replying([pull()], [added(TEST_MARKER_PATH)]);
    expect(admitTestPull(gh.run, REPO, 'main', 'feature/x')).toBe(
      'feature/x is not a test branch of the merge queue step',
    );
    expect(admitTestPull(gh.run, 'not a repo', 'main', BRANCH)).toBe(
      'not a repo is not owner/name',
    );
    expect(gh.calls).toEqual([]);
  });

  test('refuses a branch with no pull request, one from a fork, or one that changes more than the marker', () => {
    expect(admitTestPull(replying([], []).run, REPO, 'main', BRANCH)).toBe(
      `0 open pull requests come from ${BRANCH}, not one`,
    );
    expect(
      admitTestPull(
        replying([pull(BRANCH, 'someone/shop')], [added(TEST_MARKER_PATH)]).run,
        REPO,
        'main',
        BRANCH,
      ),
    ).toBe(`0 open pull requests come from ${BRANCH}, not one`);
    const wider = replying(
      [pull()],
      [added(TEST_MARKER_PATH), added('src/app.ts')],
    );
    expect(admitTestPull(wider.run, REPO, 'main', BRANCH)).toBe(
      `#9 changes more than ${TEST_MARKER_PATH}, so it is not the step's test`,
    );
    expect(wider.calls.some((args) => args[1] === 'graphql')).toBe(false);
    // A rename onto the marker's path would land the deletion of its source.
    const renamed = replying(
      [pull()],
      [
        {
          filename: TEST_MARKER_PATH,
          status: 'renamed',
          previous_filename: 'src/app.ts',
        },
      ],
    );
    expect(admitTestPull(renamed.run, REPO, 'main', BRANCH)).toBe(
      `#9 changes more than ${TEST_MARKER_PATH}, so it is not the step's test`,
    );
  });
});

describe('the merge-queue step', () => {
  test("asks for the engine with the suggestion and its reason, and never offers a personal account GitHub's queue", async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      landings: { count: 28, minutes: 70 },
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    expect(planned(h).questions).toEqual([
      expect.objectContaining({
        id: 'mergeQueue',
        options: [
          expect.objectContaining({ value: 'none' }),
          expect.objectContaining({ value: 'mergify' }),
        ],
        suggestion: 'mergify',
        reason:
          "28 landings in 14 days at a median 70 minutes of CI is about 140 minutes of CI a day, over two hours, and GitHub's merge queue is not available here (a personal account's repositories cannot use GitHub's merge queue)",
      }),
    ]);
    expect(planned(h).detected.lines).toContain(
      'last 14 days: 28 landings, median 70 minutes of CI over 10 heads',
    );
    // An answers file cannot choose it either.
    const refused = harness(mockGitHub({ ownerType: 'User' }));
    expect(await runSetup(refused.deps, answering('github'))).toBe(2);
    expect(refused.err.join('\n')).toContain(
      'the answer is one of none, mergify',
    );
  });

  test("suggests GitHub's queue to a busy organization repository and none to a quiet one", async () => {
    const busy = harness(mockGitHub({ landings: { count: 28, minutes: 70 } }));
    await runSetup(busy.deps, options({ planJson: true }));
    expect(planned(busy).questions[0]).toMatchObject({
      suggestion: 'github',
      options: [{ value: 'none' }, { value: 'github' }, { value: 'mergify' }],
    });
    const quiet = harness(mockGitHub({ landings: { count: 4, minutes: 12 } }));
    await runSetup(quiet.deps, options({ planJson: true }));
    expect(planned(quiet).questions[0]).toMatchObject({
      suggestion: 'none',
      reason:
        '4 landings in 14 days at a median 12 minutes of CI is about 3.4 minutes of CI a day, under two hours, so a head behind the base costs at most one more CI run',
    });
  });

  test('reads the engine in use from the merge job of the same repository, and suggests keeping a queue that is on', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: FACTORY_MERGIFY,
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { FACTORY_MERGE_QUEUE: 'mergify' },
      landings: { count: 4, minutes: 12, mergify: true },
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, options({ planJson: true }))).toBe(0);
    expect(planned(h).detected.lines).toContain(
      'engine in use: mergify (from a deprecated mergeQueue block), queue on, 0 queued',
    );
    expect(planned(h).questions[0]).toMatchObject({
      suggestion: 'mergify',
      reason:
        "Mergify already lands this repository's pull requests; switching freezes and drains its queue first",
    });
  });

  test('only merge-queue scopes preview and apply before reading a resumed engine', async () => {
    const gh = mockGitHub();
    const checkout = join(testTempDir('queue-resume-'), 'product');
    const h = harness(gh, { checkout, interactive: true, typed: ['none'] });
    const only = 'merge-queue';
    expect(await runSetup(h.deps, options({ only }))).toBe(0);
    const first = loadSetupState(h.home);
    expect(first.answers).toMatchObject({ repo: REPO, mergeQueue: 'none' });
    const resume = options({ only, answers: {} });
    expect(await runSetup(h.deps, resume)).toBe(0);
    h.out.length = 0;
    expect(
      await runSetup(h.deps, {
        ...resume,
        answers: { repo: 'acme/other' },
        planJson: true,
      }),
    ).toBe(0);
    expect(JSON.parse(h.out.join('\n')).answers).toEqual({
      repo: 'acme/other',
    });
    projectFixture(
      checkout,
      defaultProjectYaml().replace('repo: acme/shop', 'repo: acme/other'),
    );
    gh.reads.length = 0;
    h.out.length = 0;
    expect(await runSetup(h.deps, { ...resume, planJson: true })).toBe(0);
    expect(JSON.parse(h.out.join('\n')).answers).toEqual({});
    expect(loadSetupState(h.home)).toEqual(first);
    expect(await runSetup(h.deps, resume)).toBe(1);
    expect(await runDoctorSteps(h.deps)).toBe(1);
    expect(gh.reads.flat()).toContain('repos/acme/other');
    expect(gh.reads.flat().join(' ')).not.toContain(REPO);
    expect(gh.writes).toEqual([]);
  });

  test('none: plans nothing on a starter project and checks the ruleset', async () => {
    const gh = mockGitHub();
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('none'))).toBe(0);
    expect(gh.writes).toEqual([]);
    expect(h.out).toContain('  changes: none');
    expect(h.out).toContain(
      '  branch rules on main: squash only, CI result required',
    );
    const loose = mockGitHub({
      rulesets: [{ id: 7, name: 'protect-main', rules: [] }],
    });
    const l = harness(loose);
    expect(await runSetup(l.deps, answering('none'))).toBe(1);
    expect(l.out.join('\n')).toContain(
      'branch rules on main: checks CI result not required; merge methods any, not squash alone',
    );
  });

  test('github: a pull request with merge_group, then the rule and a test that lands through the queue, admission left as it is', async () => {
    const gh = mockGitHub({ landings: { count: 28, minutes: 70 } });
    const first = harness(gh);
    // The first run opens the pull request and stops until it is merged.
    expect(await runSetup(first.deps, answering('github'))).toBe(1);
    const enginePull = gh.openPulls()[0]!;
    expect(enginePull.branch.startsWith(ENGINE_BRANCH_PREFIX)).toBe(true);
    expect(writesOf(gh)).toEqual([
      'POST repos/acme/shop/git/refs',
      'PUT repos/acme/shop/contents/.factory/project.yml',
      'PUT repos/acme/shop/contents/.github/workflows/ci.yml',
      'POST repos/acme/shop/pulls',
    ]);
    expect(gh.fileOn(enginePull.branch, '.github/workflows/ci.yml')).toBe(
      WORKFLOW.replace('on:\n', 'on:\n  merge_group:\n'),
    );
    expect(
      parse(gh.fileOn(enginePull.branch, '.factory/project.yml')!).landing,
    ).toEqual({
      queue: { engine: 'github', freezeVariable: 'MERGE_QUEUE_FREEZE' },
    });
    expect(first.out.join('\n')).toContain(
      `merge queue: github is set up by #${enginePull.number}, which is open`,
    );
    // Until it is merged, a run plans nothing more.
    const waiting = harness(gh);
    gh.writes.length = 0;
    expect(await runSetup(waiting.deps, answering('github'))).toBe(1);
    expect(gh.writes).toEqual([]);

    gh.merge(enginePull.number);
    const second = harness(gh);
    expect(await runSetup(second.deps, answering('github'))).toBe(0);
    expect(writesOf(gh)).toEqual([
      'PUT repos/acme/shop/rulesets/7',
      'POST repos/acme/shop/git/refs',
      `PUT repos/acme/shop/contents/${TEST_MARKER_PATH}`,
      'POST repos/acme/shop/pulls',
      expect.stringMatching(
        new RegExp(`^admit ${TEST_BRANCH_PREFIX}[0-9a-f]{12}$`),
      ),
      'MUTATION enqueuePullRequest',
    ]);
    // Admitted as the merge job admits a head: at the head it read.
    const testPull = gh.pulls.find((one) =>
      one.branch.startsWith(TEST_BRANCH_PREFIX),
    )!;
    expect(
      gh.writes.find((write) => write.method === 'MUTATION')!.body,
    ).toEqual({ id: `PR_${testPull.number}`, head: testPull.head });
    const rule = gh.rulesets[0]!.rules.find(
      (one) => one.type === 'merge_queue',
    );
    expect(rule?.parameters).toMatchObject({
      merge_method: 'SQUASH',
      check_response_timeout_minutes: 140,
    });
    // The rest of the ruleset is kept.
    expect(gh.rulesets[0]!.rules.map((one) => one.type)).toEqual([
      'deletion',
      'non_fast_forward',
      'required_status_checks',
      'pull_request',
      'merge_queue',
    ]);
    expect(gh.variables.has('MERGE_QUEUE_FREEZE')).toBe(false);
    const test = gh.pulls.find((pull) =>
      pull.branch.startsWith(TEST_BRANCH_PREFIX),
    )!;
    expect(test).toMatchObject({ merged: true, byQueue: true });
    expect(second.out).toContain(
      `  merge queue test: GitHub's queue landed #${test.number} (https://github.com/acme/shop/pull/${test.number})`,
    );

    // Set up: a run plans nothing and the doctor agrees.
    gh.writes.length = 0;
    const third = harness(gh);
    expect(await runSetup(third.deps, answering('github'))).toBe(0);
    expect(gh.writes).toEqual([]);
    third.out.length = 0;
    expect(await runDoctorSteps(third.deps)).toBe(0);
    expect(third.out).toContain(
      '    merge queue: main names github in landing.queue',
    );
    expect(third.out).toContain('doctor: ok (1 step)');
  });

  test('doctor checks the saved queue without a repository in a single project', async () => {
    const checkout = projectFixture(testTempDir('queue-single-'), STARTER);
    const gh = mockGitHub();
    const h = harness(gh, { checkout });
    writeFileSync(
      setupStatePath(h.home),
      JSON.stringify({
        version: 1,
        answers: { mergeQueue: 'mergify' },
        completed: [],
      }),
    );
    expect(await runDoctorSteps(h.deps)).toBe(1);
    expect(h.out.join('\n')).toContain(
      'main does not name mergify in landing.queue',
    );
    expect(writesOf(gh)).toEqual([]);
  });

  test.each(['acme/first', undefined])(
    'doctor ignores shared queue answers for a different project (saved repo %s)',
    async (repo) => {
      const checkout = projectFixture(testTempDir('queue-checkout-'), STARTER);
      const gh = mockGitHub();
      const h = harness(gh, { checkout });
      h.deps.env.FACTORY_HOME = testTempDir('queue-selected-');
      writeFileSync(
        setupStatePath(h.home),
        JSON.stringify({
          version: 1,
          answers: { repo, mergeQueue: 'mergify' },
          completed: [],
        }),
      );
      expect(await runDoctorSteps(h.deps)).toBe(0);
      expect(h.out.join('\n')).toContain('main names none in landing.queue');
      expect(writesOf(gh)).toEqual([]);
    },
  );

  test('github: a test that leaves the queue stops the run, with admission as it was', async () => {
    const gh = mockGitHub({
      projectFile: STARTER.replace(
        'engine: none',
        'engine: github\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: {
        '.github/workflows/ci.yml': WORKFLOW.replace(
          'on:\n',
          'on:\n  merge_group:\n',
        ),
      },
      queueFails: 'failed_checks',
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('github'))).toBe(1);
    expect(h.err.join('\n')).toContain(
      "left GitHub's merge queue (failed checks)",
    );
    expect(gh.variables.has('MERGE_QUEUE_FREEZE')).toBe(false);
    expect(writesOf(gh).some((write) => write.includes('/variables'))).toBe(
      false,
    );
    expect(writesOf(gh).at(-1)).toBe('MUTATION enqueuePullRequest');
  });

  test('github: a test whose own checks fail stops before it is queued', async () => {
    const gh = mockGitHub({
      projectFile: STARTER.replace('engine: none', 'engine: github'),
      files: {
        '.github/workflows/ci.yml': WORKFLOW.replace(
          'on:\n',
          'on:\n  merge_group:\n',
        ),
      },
      newPullChecks: [{ name: CHECK, conclusion: 'failure' }],
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('github'))).toBe(1);
    expect(h.err.join('\n')).toContain('checks failed: CI result (failure)');
    expect(writesOf(gh).some((write) => write.startsWith('admit'))).toBe(false);
  });

  test('mergify: the app as a manual change, a pull request with .mergify.yml, then the variable once Mergify answered', async () => {
    const gh = mockGitHub({ ownerType: 'User', mergifyInstalled: true });
    const first = harness(gh, { interactive: true });
    expect(
      await runSetup(first.deps, answering('mergify', { yes: true })),
    ).toBe(1);
    expect(first.people).toEqual([
      expect.objectContaining({
        kind: 'manual',
        summary: 'install the Mergify app on acme/shop',
        url: 'https://github.com/apps/mergify/installations/new',
      }),
    ]);
    const pull = gh.openPulls()[0]!;
    expect(
      parse(gh.fileOn(pull.branch, '.mergify.yml')!).queue_rules[0]
        .queue_conditions,
    ).toContain('check-success = CI result');
    expect(
      parse(gh.fileOn(pull.branch, '.factory/project.yml')!).landing.queue,
    ).toEqual({
      engine: 'mergify',
      freezeVariable: 'MERGE_QUEUE_FREEZE',
    });
    expect(first.out.join('\n')).toContain(
      `  Mergify app: reported its checks on #${pull.number}`,
    );
    gh.merge(pull.number);
    gh.writes.length = 0;
    const second = harness(gh);
    expect(await runSetup(second.deps, answering('mergify'))).toBe(0);
    expect(gh.writes).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: 'repos/acme/shop/actions/variables',
        body: { name: 'MERGE_QUEUE', value: 'mergify' },
      }),
    ]);
    gh.writes.length = 0;
    expect(await runSetup(harness(gh).deps, answering('mergify'))).toBe(0);
    expect(gh.writes).toEqual([]);
  });

  test('mergify: the variable waits until Mergify has reported a check', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace('engine: none', 'engine: mergify'),
      files: { '.mergify.yml': 'queue_rules: []\n' },
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('mergify'))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      'Mergify app: no check from Mergify on a recent pull request',
    );
  });

  test('switching from a Mergify queue that is on freezes, drains, turns it off and unfreezes before the pull request', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace(
        'engine: none',
        'engine: mergify\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { MERGE_QUEUE: 'mergify' },
      landings: { count: 3, minutes: 10, mergify: true },
      mergifyQueued: 2,
      // Detect reads the open pull requests too: the queue empties only during apply.
      drainAfterPolls: 8,
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('none'))).toBe(1);
    expect(writesOf(gh)).toEqual([
      'POST repos/acme/shop/actions/variables',
      'DELETE repos/acme/shop/actions/variables/MERGE_QUEUE',
      'DELETE repos/acme/shop/actions/variables/MERGE_QUEUE_FREEZE',
      'POST repos/acme/shop/git/refs',
      'PUT repos/acme/shop/contents/.factory/project.yml',
      'POST repos/acme/shop/pulls',
    ]);
    expect(gh.writes[0]!.body).toEqual({
      name: 'MERGE_QUEUE_FREEZE',
      value: 'on',
    });
    expect(h.slept()).toBeGreaterThan(0);
    expect(h.out).toContainEqual(
      expect.stringMatching(/pull requests still in the queue$/),
    );
    expect(gh.variables.size).toBe(0);
    const pull = gh
      .openPulls()
      .find((one) => one.branch.startsWith(ENGINE_BRANCH_PREFIX))!;
    expect(
      parse(gh.fileOn(pull.branch, '.factory/project.yml')!).landing.queue,
    ).toEqual({ engine: 'none' });
  });

  test("switching from GitHub's queue takes its rule out once the queue has emptied", async () => {
    const gh = mockGitHub({
      projectFile: STARTER.replace(
        'engine: none',
        'engine: github\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: {
        '.github/workflows/ci.yml': WORKFLOW.replace(
          'on:\n',
          'on:\n  merge_group:\n',
        ),
      },
      rulesets: [
        protectMain([
          mergeQueueRule({ mergeMethod: 'squash', timeoutMinutes: 60 }),
        ]),
      ],
      githubQueued: 1,
      drainAfterPolls: 3,
    });
    const h = harness(gh, { interactive: true });
    expect(await runSetup(h.deps, answering('mergify'))).toBe(1);
    expect(writesOf(gh)).toEqual([
      'POST repos/acme/shop/actions/variables',
      'PUT repos/acme/shop/rulesets/7',
      'DELETE repos/acme/shop/actions/variables/MERGE_QUEUE_FREEZE',
      'POST repos/acme/shop/git/refs',
      'PUT repos/acme/shop/contents/.factory/project.yml',
      'PUT repos/acme/shop/contents/.mergify.yml',
      'POST repos/acme/shop/pulls',
    ]);
    expect(gh.rulesets[0]!.rules.map((rule) => rule.type)).toEqual([
      'deletion',
      'non_fast_forward',
      'required_status_checks',
      'pull_request',
    ]);
    expect(h.out).toContainEqual(
      expect.stringMatching(/1 pull requests still in the queue$/),
    );
  });

  test('a switch whose queue does not empty gives up and lifts the freeze it set', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace(
        'engine: none',
        'engine: mergify\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { MERGE_QUEUE: 'mergify' },
      mergifyQueued: 1,
      drainAfterPolls: Number.POSITIVE_INFINITY,
    });
    const step = createMergeQueueStep({
      checkout: '/nonexistent',
      now: (() => {
        let t = NOW;
        return () => (t += 30 * 60_000);
      })(),
      sleep: async () => {},
      pollMs: 0,
    });
    const h = harness(gh);
    h.deps.steps = [step as SetupStep];
    expect(await runSetup(h.deps, answering('none'))).toBe(1);
    expect(h.err.join('\n')).toContain('gave up after');
    expect(writesOf(gh)).toEqual([
      'POST repos/acme/shop/actions/variables',
      'DELETE repos/acme/shop/actions/variables/MERGE_QUEUE_FREEZE',
    ]);
    expect(gh.variables.get('MERGE_QUEUE')?.value).toBe('mergify');
  });

  test('a freeze it cannot lift is named with the error that stopped the run', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace(
        'engine: none',
        'engine: mergify\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { MERGE_QUEUE: 'mergify' },
      mergifyQueued: 1,
      drainAfterPolls: Number.POSITIVE_INFINITY,
      refuse: ['DELETE repos/acme/shop/actions/variables/MERGE_QUEUE_FREEZE'],
    });
    const step = createMergeQueueStep({
      checkout: '/nonexistent',
      now: (() => {
        let t = NOW;
        return () => (t += 30 * 60_000);
      })(),
      sleep: async () => {},
      pollMs: 0,
    });
    const h = harness(gh);
    h.deps.steps = [step as SetupStep];
    expect(await runSetup(h.deps, answering('none'))).toBe(1);
    const err = h.err.join('\n');
    expect(err).toContain('gave up after');
    expect(err).toContain(
      "could not unfreeze the factory's admission (MERGE_QUEUE_FREEZE)",
    );
    expect(err).toContain(
      'delete MERGE_QUEUE_FREEZE by hand once nothing needs it frozen',
    );
    expect(gh.variables.get('MERGE_QUEUE_FREEZE')?.value).toBe('on');
  });

  test('a switch with no freeze variable and a queue that is not empty does not start', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace('engine: none', 'engine: mergify'),
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { MERGE_QUEUE: 'mergify' },
      mergifyQueued: 1,
      drainAfterPolls: Number.POSITIVE_INFINITY,
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('none'))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      "switching to none cannot start: 1 pull requests are in Mergify's queue, and with no freezeVariable in landing.queue",
    );
  });

  test("from the lead session its changes need the owner's recorded yes to the plan", async () => {
    const lead: SetupCaller = { kind: 'lead', session: 'lead-session-1' };
    const gh = mockGitHub();
    const plan = harness(gh, { caller: lead });
    expect(
      await runSetup(plan.deps, answering('github', { planJson: true })),
    ).toBe(0);
    const { approval } = (
      JSON.parse(plan.out.join('\n')) as {
        steps: {
          approval: { reason: string; digest: string; required: boolean };
        }[];
      }
    ).steps[0]!;
    // The first run opens the engine pull request: no ruleset is written yet.
    expect(approval).toEqual({
      reason:
        'changes the default branch ruleset and repository variables for the merge queue',
      digest: expect.stringMatching(/^[0-9a-f]{16}$/),
      required: true,
      passkey: null,
    });

    const refused = harness(gh, { caller: lead });
    expect(await runSetup(refused.deps, answering('github'))).toBe(2);
    expect(gh.writes).toEqual([]);
    expect(refused.err.join('\n')).toContain(
      `--approve merge-queue=${approval.digest}`,
    );

    const approved = harness(gh, { caller: lead });
    await runSetup(
      approved.deps,
      answering('github', {
        approvals: [{ step: 'merge-queue', digest: approval.digest }],
        ownerWords: 'Yes, set up the merge queue.',
      }),
    );
    expect(writesOf(gh)).toContain('POST repos/acme/shop/pulls');
  });

  test("from the lead session the owner's words add no merge queue rule to the ruleset, and the owner's passkey yes from the dashboard does", async () => {
    const lead: SetupCaller = { kind: 'lead', session: 'lead-session-1' };
    const gh = mockGitHub({ landings: { count: 28, minutes: 70 } });
    // The engine pull request is open and merged; the next run edits the ruleset.
    expect(await runSetup(harness(gh).deps, answering('github'))).toBe(1);
    gh.merge(gh.openPulls()[0]!.number);
    gh.writes.length = 0;
    const withPasskey = (h: ReturnType<typeof harness>) => {
      withDashboard(h.deps);
      return h;
    };
    const plan = withPasskey(harness(gh, { caller: lead }));
    expect(
      await runSetup(plan.deps, answering('github', { planJson: true })),
    ).toBe(0);
    const { approval } = (
      JSON.parse(plan.out.join('\n')) as {
        steps: {
          approval: {
            reason: string;
            digest: string;
            required: boolean;
            passkey: string | null;
          };
        }[];
      }
    ).steps[0]!;
    expect(approval).toEqual({
      reason:
        'changes the default branch ruleset and repository variables for the merge queue',
      digest: expect.stringMatching(/^[0-9a-f]{16}$/),
      required: true,
      passkey: 'writes a repository ruleset',
    });

    for (const given of [
      {},
      {
        approvals: [{ step: 'merge-queue', digest: approval.digest }],
        ownerWords: 'Yes, turn the merge queue on.',
      },
    ]) {
      const refused = withPasskey(harness(gh, { caller: lead }));
      expect(await runSetup(refused.deps, answering('github', given))).toBe(2);
      expect(gh.writes).toEqual([]);
      expect(refused.err.join('\n')).toContain(
        `step merge-queue writes a repository ruleset, so from a session the owner's words do not make its changes: the owner applies them with their passkey on the dashboard's setup page, ${ORIGIN}/setup`,
      );
      expect(refused.err.join('\n')).not.toContain('--approve merge-queue=');
    }

    const dashboard = withPasskey(harness(gh));
    expect(
      await runSetup(
        dashboard.deps,
        answering(
          'github',
          passkeyApply(
            'merge-queue',
            approval.digest,
            ownerProof(
              {
                repository: REPO,
                step: 'merge-queue',
                digest: approval.digest,
              },
              '2026-12-25T08:02:00Z',
            ),
          ),
        ),
      ),
    ).toBe(0);
    expect(dashboard.err).toEqual([]);
    expect(writesOf(gh)[0]).toBe('PUT repos/acme/shop/rulesets/7');
  });

  test('a freeze already on is left on: a switch neither sets nor lifts it', async () => {
    const gh = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace(
        'engine: none',
        'engine: mergify\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { MERGE_QUEUE: 'mergify', MERGE_QUEUE_FREEZE: 'incident' },
      mergifyQueued: 1,
      drainAfterPolls: 2,
    });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('none'))).toBe(1);
    expect(writesOf(gh).slice(0, 2)).toEqual([
      'DELETE repos/acme/shop/actions/variables/MERGE_QUEUE',
      'POST repos/acme/shop/git/refs',
    ]);
    expect(
      writesOf(gh).some((write) => write.endsWith('/MERGE_QUEUE_FREEZE')),
    ).toBe(false);
    expect(gh.variables.get('MERGE_QUEUE_FREEZE')?.value).toBe('incident');
    expect(h.out.join('\n')).toContain(
      'admission: frozen (MERGE_QUEUE_FREEZE is set), so the merge job admits nothing',
    );
  });

  test('apply refuses changes this run did not plan, since it would make them without their waits', async () => {
    const step = createMergeQueueStep({ checkout: '/nonexistent' });
    const change: Change = {
      kind: 'github',
      summary: 'turn Mergify off: delete the variable MERGE_QUEUE',
      method: 'DELETE',
      path: 'repos/acme/shop/actions/variables/MERGE_QUEUE',
    };
    const performed: Change[] = [];
    await expect(
      step.apply([change], {
        run: mockGitHub().run,
        perform: async (one: Change) => {
          performed.push(one);
        },
      } as unknown as Parameters<typeof step.apply>[1]),
    ).rejects.toThrow('these changes were not planned by this run');
    expect(performed).toEqual([]);
  });

  test('previews every change and makes none with --dry-run', async () => {
    const gh = mockGitHub({ landings: { count: 28, minutes: 70 } });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('github', { dryRun: true }))).toBe(
      0,
    );
    expect(gh.writes).toEqual([]);
    const text = h.out.join('\n');
    expect(text).toContain(
      'commit .github/workflows/ci.yml to acme/shop branch factory/merge-queue-',
    );
    expect(text).toContain('+  merge_group:');
    expect(text).toContain(
      'GitHub POST repos/acme/shop/pulls: open the merge queue pull request from factory/merge-queue-',
    );
    expect(
      gh.reads.every(
        (call) => call.length > 1 || readsOnly('gh', ['api', call[0]!]),
      ),
    ).toBe(true);

    // A switch away from a queue that is on previews its freeze, the queue
    // turned off and the unfreeze, and waits for nothing.
    const live = mockGitHub({
      ownerType: 'User',
      projectFile: STARTER.replace(
        'engine: none',
        'engine: mergify\n    freezeVariable: MERGE_QUEUE_FREEZE',
      ),
      files: { '.mergify.yml': 'queue_rules: []\n' },
      variables: { MERGE_QUEUE: 'mergify' },
      mergifyQueued: 2,
      drainAfterPolls: Number.POSITIVE_INFINITY,
    });
    const s = harness(live);
    expect(await runSetup(s.deps, answering('none', { dryRun: true }))).toBe(0);
    expect(live.writes).toEqual([]);
    expect(s.slept()).toBe(0);
    expect(s.out.filter((line) => /^ {4}\d+\. /.test(line))).toEqual([
      "    1. GitHub POST repos/acme/shop/actions/variables: freeze the factory's admission while Mergify's queue empties (MERGE_QUEUE_FREEZE=on)",
      '    2. GitHub DELETE repos/acme/shop/actions/variables/MERGE_QUEUE: turn Mergify off: delete the variable MERGE_QUEUE',
      "    3. GitHub DELETE repos/acme/shop/actions/variables/MERGE_QUEUE_FREEZE: unfreeze the factory's admission (MERGE_QUEUE_FREEZE)",
      expect.stringMatching(
        /^ {4}4\. GitHub POST repos\/acme\/shop\/git\/refs: /,
      ),
      expect.stringMatching(/^ {4}5\. commit \.factory\/project\.yml /),
      expect.stringMatching(/^ {4}6\. GitHub POST repos\/acme\/shop\/pulls: /),
    ]);
  });

  test('stops with the reason when the project file is not on the base yet', async () => {
    const gh = mockGitHub({ projectFile: null });
    const h = harness(gh);
    expect(await runSetup(h.deps, answering('none'))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      'merge queue: .factory/project.yml is missing on main: merge the onboarding pull request first',
    );
  });
});

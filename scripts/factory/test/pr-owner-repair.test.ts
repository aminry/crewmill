import { mkdirSync } from 'node:fs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { collect } from '../collect.ts';
import { github } from '../collectors/github.ts';
import { factoryMerge } from '../factory-merge.ts';
import { factoryPaths } from '../log.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import {
  BUILDER_SEATS,
  FACTORY,
  FACTORY_CI,
  PRODUCT,
  TASK_PROJECT,
  projectMarkerValue,
} from '../project.ts';
import type { Runner } from '../runner.ts';
import { rosterPath } from '../seat-state.ts';
import { current, record } from '../state.ts';
import { statusLines } from '../status.ts';
import { run as task } from '../task-main.ts';

const claimant = '88f005b3-41c3-4af9-82cd-fc50f36aff1b';
const mistyped = '88f005b3-41c3-4af9-82cd-fc50f36ada10';
const predecessor = '99f005b3-41c3-4af9-82cd-fc50f36ada10';
const design = 'a356e2ea-eed1-405b-9b4c-382ef3b7bf83';
const lead = 'b1b75648-9528-445d-b6e5-d61790acb7e6';
const head = '4398e45e2f28fc2509ab641a6fb03e2c04f91c54';
const frontendBranch = 'frontend-d/issue-4566-20261215-1406';
const designBranch = 'design/issue-4558-20261215-1121';
const role = 'frontend-d';
const prose = 'Fixes: issue 4566\n\nExisting description.';
const body = (id: string, slot = role) =>
  `<!-- factory-owner: ${id} -->\n<!-- factory-owner-role: ${slot} -->\n\n${prose}`;
/** What the factory stamps: the markers above and this project's (issue 342). */
const stamped = (id: string, slot = role) =>
  `<!-- factory-owner: ${id} -->\n<!-- factory-owner-role: ${slot} -->\n<!-- factory-owner-project: ${projectMarkerValue(TASK_PROJECT.team)} -->\n\n${prose}`;
/** A body as the factory restamps it: this project's line after the role line (issue 342). */
const withProject = (text: string) =>
  text.replace(
    /(<!-- factory-owner-role: [a-z0-9-]+ -->)/,
    `$1\n<!-- factory-owner-project: ${projectMarkerValue(TASK_PROJECT.team)} -->`,
  );
const factoryBody = (id: string, slot = role) =>
  body(id, slot).replace('Fixes: issue 4566', `Fixes: ${PRODUCT.repo}#4566`);
const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

function fixture(repo = PRODUCT.repo, archived = repo === FACTORY.repo) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('owner-repair-') });
  const now = new Date();
  const sessions: {
    id: string;
    status: string;
    archivedAt: string | null;
    labels: Record<string, string>;
  }[] = [
    {
      id: claimant,
      status: 'idle',
      archivedAt: null,
      labels: { team: TASK_PROJECT.team, role },
    },
    {
      id: design,
      status: 'idle',
      archivedAt: null,
      labels: { team: TASK_PROJECT.team, role: 'design' },
    },
  ];
  if (archived)
    sessions.push({
      id: predecessor,
      status: 'closed',
      archivedAt: '2026-12-18T12:00:00Z',
      labels: { team: TASK_PROJECT.team, role },
    });
  writeFileSync(
    rosterPath(paths.root),
    [
      '## Roster',
      '',
      '| Role | Agent ID |',
      '| --- | --- |',
      `| Lead | ${lead} |`,
      ...sessions
        .filter((session) => session.archivedAt === null)
        .map(
          ({ id, labels }) =>
            `| ${BUILDER_SEATS.find((seat) => seat.role === labels.role)!.row} | ${id} |`,
        ),
      '',
    ].join('\n'),
  );
  for (const [issue, id, slot] of [
    ['4566', claimant, role],
    ['4558', design, 'design'],
  ]) {
    expect(
      record(
        paths,
        () => ({
          by: 'collector:backlog',
          op: 'set',
          subject: `issue:${issue}`,
          state: 'open',
        }),
        { now: () => now },
      ).written,
    ).toBe(true);
    expect(
      record(
        paths,
        () => ({
          by: `${slot}:${id!.slice(0, 8)}`,
          op: 'set',
          subject: `issue:${issue}`,
          fields: {
            claimed_by: `${slot}:${id!.slice(0, 8)}`,
            claimed_at: now.toISOString(),
            claim_until: new Date(now.getTime() + 3_600_000).toISOString(),
          },
        }),
        { now: () => now },
      ).written,
    ).toBe(true);
  }

  const pull = {
    number: 4601,
    state: 'open',
    title: 'Share the marketing header menu',
    draft: true,
    mergeable: true,
    updated_at: now.toISOString(),
    labels: [] as { name: string }[],
    head: { sha: head, ref: frontendBranch, repo: { full_name: repo } },
    base: {
      ref: repo === FACTORY.repo ? FACTORY.base : PRODUCT.base,
      repo: { full_name: repo },
    },
    body: body(mistyped),
  };
  const writes: { path: string; payload: Record<string, unknown> }[] = [];
  const notices: [string, string][] = [];
  const owners = new Set([claimant, design]);
  const mergeCalls: string[][] = [];
  const queueBodies: string[] = [];
  const queue = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
    freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
  };
  const extraComments: { user: { login: string }; body: string }[] = [];
  const queueEvents: {
    event: string;
    label: { name: string };
    actor: { login: string };
    created_at: string;
  }[] = [];
  const desk: string[] = [];
  const hooks: {
    beforeFreshPull?: () => void;
    sessionsUnavailable?: boolean;
    /** Fail only the full listing, the live one still reads. */
    archiveUnavailable?: boolean;
    patch?: 'refused' | 'lost reply';
    clock?: () => Date;
    conflict?: boolean;
    queue?: boolean;
  } = {};
  const identity = { role, session: claimant };
  const checks =
    repo === FACTORY.repo
      ? ['Typecheck, lint and tests', 'Factory CI result']
      : ['Draft checks', 'Pre-queue checks'];
  const workflow = repo === FACTORY.repo ? FACTORY_CI : 'draft-checks.yml';
  const runs = [
    { id: 49569734519, conclusion: 'cancelled', run_attempt: 1 },
    { id: 49569930078, conclusion: 'failure', run_attempt: 2 },
    { id: 49576281717, conclusion: 'failure', run_attempt: 1 },
  ];
  /**
   * Which session listings were read, in order: the live one or the full one,
   * marked when read while the event lock was held.
   */
  const listings: string[] = [];
  const runner: Runner = (command, args, options) => {
    if (command === 'paseo') {
      const all = args.includes('--all');
      expect(args).toEqual(
        all
          ? ['ls', '--global', '--all', '--json']
          : ['ls', '--json', '--background', '--global'],
      );
      listings.push(
        `${all ? 'all' : 'live'}${existsSync(paths.lock) ? ' (locked)' : ''}`,
      );
      return hooks.sessionsUnavailable || (all && hooks.archiveUnavailable)
        ? { code: 1, stdout: '', stderr: 'Paseo unavailable' }
        : ok(
            all
              ? sessions
              : sessions.filter((session) => session.archivedAt === null),
          );
    }
    expect(command).toBe('gh');
    if (args[0] === 'pr' && args[1] === 'merge') {
      mergeCalls.push(args);
      return { code: 1, stdout: '', stderr: 'merge attempt' };
    }
    const path = `repos/${repo}/pulls/${pull.number}`;
    if (
      hooks.queue &&
      args[1] === `repos/${repo}/actions/variables/${queue.variable}`
    )
      return ok({
        name: queue.variable,
        value: queue.value,
        updated_at: '2026-12-18T12:00:00Z',
      });
    if (
      hooks.queue &&
      args[1] === `repos/${repo}/actions/variables/${queue.freezeVariable}`
    )
      return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    if (
      hooks.queue &&
      args[2] === 'POST' &&
      args[3] === `repos/${repo}/issues/${pull.number}/comments`
    ) {
      expect(args.slice(4)).toEqual(['-f', 'body=@mergifyio queue']);
      queueBodies.push(pull.body);
      return ok({ id: 9001 });
    }
    if (args[1] === '--method') {
      const payload = JSON.parse(options?.input ?? '');
      writes.push({ path: args[3]!, payload });
      if (args[2] === 'POST') return ok({ number: pull.number });
      expect(args).toEqual(['api', '--method', 'PATCH', path, '--input', '-']);
      if (hooks.patch !== 'refused') pull.body = payload.body;
      return hooks.patch
        ? { code: 1, stdout: '', stderr: 'PATCH reply unavailable' }
        : ok(pull);
    }
    if (args[1] === 'rate_limit') return ok({ resources: {} });
    if (args[1] === path) {
      hooks.beforeFreshPull?.();
      return ok(pull);
    }
    if (args[1] === 'graphql')
      return ok({
        data: {
          repository: {
            [`p${pull.number}`]: {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: pull.head.sha,
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false },
                          nodes: checks.map((name) => ({
                            __typename: 'CheckRun',
                            name,
                            status: 'COMPLETED',
                            conclusion: 'FAILURE',
                            detailsUrl: `https://github.com/${PRODUCT.repo}/actions/runs/49576281717/job/42`,
                          })),
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
    if (endpoint.startsWith(`repos/${repo}/pulls?state=closed`)) return ok([]);
    if (endpoint.startsWith(`repos/${repo}/pulls?state=open&`))
      return ok(pull.state === 'open' ? [pull] : []);
    if (endpoint.includes('/events?')) return ok([queueEvents]);
    if (
      endpoint.startsWith(
        `repos/${repo === PRODUCT.repo ? FACTORY.repo : PRODUCT.repo}/pulls?state=open&`,
      )
    )
      return ok([]);
    if (endpoint.includes('/comments?'))
      return ok(
        pull.draft
          ? []
          : [
              [
                {
                  user: { login: FACTORY.reviewerLogin },
                  body: `### G5 review of #${pull.number} at ${head}\n\n**APPROVE.**`,
                },
                {
                  user: { login: FACTORY.reviewerLogin },
                  body: `g6-approved ${head}`,
                },
                ...extraComments,
              ],
            ],
      );
    if (endpoint.includes('/check-runs?'))
      return ok({
        check_runs: FACTORY.requiredChecks.map((check, index) => ({
          id: index + 1,
          name: check.name,
          head_sha: head,
          status: 'completed',
          conclusion: 'success',
          app: check.app,
        })),
      });
    if (endpoint.includes('/compare/'))
      return ok({
        status: 'ahead',
        behind_by: 0,
        files: [
          {
            filename: 'README.md',
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: '@@ -1,1 +1,1 @@\n-old\n+new',
          },
        ],
      });
    if (endpoint.includes('/git/ref/heads/'))
      return ok({ object: { sha: 'a'.repeat(40) } });
    if (endpoint.includes(`/${workflow}/runs?`))
      if (hooks.conflict) return ok({ total_count: 0, workflow_runs: [] });
      else
        return ok({
          total_count: runs.length,
          workflow_runs: runs.map((run) => ({
            ...run,
            status: 'completed',
            event: 'pull_request',
            path: `.github/workflows/${workflow}`,
            head_sha: pull.head.sha,
            head_branch: pull.head.ref,
            head_repository: pull.head.repo,
            pull_requests: [{ number: pull.number }],
          })),
        });
    if (endpoint.includes('/49576281717/attempts/1/jobs'))
      return ok({
        total_count: 5,
        jobs: [
          { name: 'Draft inputs', status: 'completed', conclusion: 'success' },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Factory contract',
            status: 'completed',
            conclusion: 'skipped',
          },
          ...checks.map((name) => ({
            name,
            status: 'completed',
            conclusion: 'failure',
          })),
        ],
      });
    throw new Error(`unexpected call ${args.join(' ')}`);
  };
  const collectNow = (write = true) => {
    const [report] = collect([github], {
      paths,
      run: runner,
      now: () => now,
      env: write ? { FACTORY_REPAIR_PR_OWNERS: '1' } : {},
    });
    expect(report).toMatchObject({ ok: true });
    return current(paths).subjects[`pr:${pull.number}`];
  };
  const output: string[] = [];
  const tick = (recover = false) =>
    prCheckNotices({
      ...(recover ? { paths } : {}),
      run: runner,
      stateFile: join(paths.root, 'notices.json'),
      owners,
      conflictPaths: () => ['README.md'],
      notify(id, message) {
        notices.push([id, message]);
        return true;
      },
      out: (line) => {
        if (recover) output.push(line);
        else throw new Error(line);
      },
    });
  const messages: string[] = [];
  const command = (...args: string[]) =>
    task(args, {
      paths,
      now: () => now,
      runner,
      env: {
        FACTORY_AGENT_ROLE: identity.role,
        PASEO_AGENT_ID: identity.session,
        FACTORY_SCRATCH: join(paths.root, 'session-pr'),
      },
      out: (text) => messages.push(text),
      err: (text) => messages.push(text),
    });
  const status = () =>
    statusLines({
      state: current(paths),
      now,
      watch: [],
      capacity: [],
      cost: null,
      costAt: null,
      factoryMerge: null,
    });
  const repairs = () =>
    readFileSync(paths.log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('"owner_marker_repair":'));
  return {
    paths,
    pull,
    sessions,
    listings,
    identity,
    hooks,
    writes,
    notices,
    owners,
    mergeCalls,
    queueBodies,
    extraComments,
    queueEvents,
    desk,
    tick,
    output,
    merge: (write = true, at = now) => {
      writeFileSync(join(paths.root, 'factory-merge.on'), '');
      return factoryMerge({
        paths,
        run: runner,
        write,
        now: at,
        clock: hooks.clock ?? (() => at),
        notify: (owner, message) => {
          if (!owners.has(owner)) return 'absent';
          notices.push([owner, message]);
          return true;
        },
        notifyDesk: (message) => {
          desk.push(message);
          return true;
        },
        ...(hooks.queue ? { project: { ...FACTORY, mergeQueue: queue } } : {}),
      });
    },
    collectNow,
    status,
    repairs,
    command,
    messages,
  };
}

test('collector repairs PR 4601 before exactly one latest failure notice is sent', () => {
  const replay = fixture();
  expect(replay.tick()).toBe(true);
  expect(replay.notices).toEqual([]);
  const observed = replay.collectNow();
  expect(observed?.fields).toMatchObject({
    owner: claimant,
    failed: { jobs: ['Draft_checks', 'Pre-queue_checks'], run: 49576281717 },
    owner_marker_repair: { from: mistyped, to: claimant, issue: '4566' },
  });
  expect(replay.pull.body).toBe(stamped(claimant));
  // An unfamiliar owner needs the archive, read outside the event lock both
  // for the check and for its fresh confirmation (issue 140).
  expect(replay.listings).toEqual(['live', 'all', 'all']);
  replay.listings.length = 0;
  expect(replay.tick()).toBe(true);
  expect(replay.tick()).toBe(true);
  expect(replay.notices).toEqual([
    [
      claimant,
      `Draft checks red for ${PRODUCT.repo}#4601 at ${head}. Failed in Draft checks and Pre-queue checks. https://github.com/${PRODUCT.repo}/actions/runs/49576281717`,
    ],
  ]);
  replay.collectNow();
  expect(replay.writes).toHaveLength(1);
  expect(replay.repairs()).toHaveLength(1);
  // The repaired owner is live, so the next collect reads no archive.
  expect(replay.listings).toEqual(['live']);
});

test('the next collect restores the missing markers on design PR 4586', () => {
  const replay = fixture();
  const original = 'Fixes: issue 4558\n\nExisting design notes.';
  Object.assign(replay.pull, { number: 4586, body: original });
  Object.assign(replay.pull.head, {
    sha: '607fb4bbb712b7d4a09b8e9939d28c96ace980e6',
    ref: designBranch,
  });
  expect(replay.collectNow()?.fields).toMatchObject({
    owner: design,
    owner_role: 'design',
    owner_marker_repair: { from: null, to: design, issue: '4558' },
  });
  expect(replay.pull.body).toBe(
    `<!-- factory-owner: ${design} -->\n<!-- factory-owner-role: design -->\n<!-- factory-owner-project: ${projectMarkerValue(TASK_PROJECT.team)} -->\n\n${original}`,
  );
  expect(replay.repairs()).toHaveLength(1);
});

test.each([
  [
    'another live session',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body = body(design, 'design');
    },
  ],
  [
    'another known archived session',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body = body(mistyped);
      replay.sessions.push({
        id: mistyped,
        status: 'closed',
        archivedAt: '2026-12-10T00:00:00Z',
        labels: { team: TASK_PROJECT.team, role },
      });
    },
  ],
  [
    'a different prefix',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body = body('99f005b3-41c3-4af9-82cd-fc50f36ada10');
    },
  ],
  [
    'a branch for another linked issue',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.head.ref = frontendBranch.replace('4566', '4558');
    },
  ],
  [
    'a branch for another slot',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.head.ref = frontendBranch.replace(role, 'design');
    },
  ],
  [
    'a missing explicit issue link',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body = replay.pull.body.replace(
        'Fixes: issue 4566',
        'Working on issue #4566',
      );
    },
  ],
  [
    'duplicate owner markers',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body += `\n<!-- factory-owner: ${claimant} -->`;
    },
  ],
  [
    'a queued PR',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.labels = [{ name: 'queued' }];
    },
  ],
] as const)('leaves %s alone and reports invalid markers', (_, change) => {
  const replay = fixture();
  change(replay);
  const original = replay.pull.body;
  expect(replay.collectNow()?.fields.owner_marker_problem).toBe(
    'invalid markers',
  );
  expect(replay.status()).toContain(
    'Builder PRs with invalid owner markers: 1',
  );
  expect(replay.pull.body).toBe(original);
  expect(replay.writes).toEqual([]);
  expect(replay.repairs()).toEqual([]);
});

test('does not overwrite a description that changed after the list read', () => {
  const replay = fixture();
  const manual = body(claimant) + '\nEdited while the collector ran.';
  replay.hooks.beforeFreshPull = () => {
    replay.pull.body = manual;
  };
  replay.collectNow();
  expect(replay.pull.body).toBe(manual);
  expect(replay.writes).toEqual([]);
  expect(replay.repairs()).toEqual([]);
});

test('keeps interactive collection read-only and refuses repair when Paseo is unavailable', () => {
  const replay = fixture();
  replay.collectNow(false);
  replay.hooks.sessionsUnavailable = true;
  replay.collectNow();
  expect(replay.pull.body).toBe(body(mistyped));
  expect(replay.writes).toEqual([]);
});

test('builder opens and edits read the current session draft in scratch', () => {
  const replay = fixture();
  const child = join(replay.paths.root, 'session-pr');
  mkdirSync(child, { mode: 0o700 });
  writeFileSync(join(child, '.factory-session'), 'session-pr');
  const file = join(child, `pr-body-${claimant}.md`);
  writeFileSync(file, prose);
  expect(
    replay.command('pr-open', frontendBranch, '--title', 'One header'),
  ).toBe(0);
  expect(replay.writes[0]?.payload.body).toContain(prose);
  replay.pull.body = stamped(claimant);
  writeFileSync(file, 'Updated description.\n\nRefs: issue 4566');
  expect(replay.command('pr-edit', 'pr:4601')).toBe(0);
  expect(replay.pull.body).toContain('Updated description.');
});

test('builder PR commands reject a mistyped owner and stamp opens and edits from the session', () => {
  const replay = fixture();
  const file = join(replay.paths.root, 'description.md');
  const open = (repo = 'product') =>
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
      '--repo',
      repo,
    );
  writeFileSync(file, body(mistyped));
  expect(open()).toBe(1);
  expect(replay.messages.at(-1)).toContain(claimant);
  expect(replay.writes).toEqual([]);

  writeFileSync(file, prose);
  expect(open('factory')).toBe(0);
  expect(replay.writes).toEqual([
    {
      path: `repos/${FACTORY.repo}/pulls`,
      payload: {
        title: 'One header',
        head: frontendBranch,
        base: FACTORY.base,
        body: stamped(claimant),
        draft: true,
      },
    },
  ]);

  replay.pull.body = body(claimant) + '\nOld details.';
  writeFileSync(file, body(claimant));
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(0);
  expect(replay.pull.body).toBe(stamped(claimant));
  replay.pull.body = body(design, 'design');
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(1);
  expect(replay.writes).toHaveLength(2);
});

test('a builder opening and editing its own PR, and a collect of it, read no archive (issue 140)', () => {
  const replay = fixture();
  const file = join(replay.paths.root, 'description.md');
  writeFileSync(file, body(claimant));
  expect(
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(0);
  replay.pull.body = stamped(claimant);
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(0);
  const observed = replay.collectNow()?.fields;
  expect(observed?.owner).toBe(claimant);
  expect(observed?.owner_marker_problem ?? null).toBeNull();
  expect(replay.writes).toHaveLength(1);
  expect(replay.listings).toEqual(['live', 'live', 'live']);
});

test.each([
  ['reports the other claimant', false, 'invalid markers'],
  ['is ruled out by an archived session sharing its id prefix', true, null],
])(
  'a live owner whose PR the roster claims for another session reads the archive: the claimant %s',
  (_, collision, problem) => {
    const replay = fixture();
    replay.sessions.push({
      id: predecessor,
      status: 'idle',
      archivedAt: null,
      labels: { team: TASK_PROJECT.team, role },
    });
    if (collision)
      replay.sessions.push({
        id: mistyped,
        status: 'closed',
        archivedAt: '2026-12-18T12:00:00Z',
        labels: { team: TASK_PROJECT.team, role },
      });
    replay.pull.body = stamped(predecessor);
    const observed = replay.collectNow()?.fields;
    expect(observed?.owner_marker_problem ?? null).toBe(problem);
    expect(replay.pull.body).toBe(stamped(predecessor));
    expect(replay.writes).toEqual([]);
    expect(replay.listings).toEqual(['live', 'all']);
  },
);

test('builder PR commands refuse a description or PR of another project (issue 342)', () => {
  const replay = fixture();
  const file = join(replay.paths.root, 'description.md');
  const theirs = `<!-- factory-owner-project: blog -->\n\n${prose}`;
  writeFileSync(file, theirs);
  expect(
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(1);
  expect(replay.messages.at(-1)).toContain(`project ${TASK_PROJECT.team}`);

  replay.pull.body = stamped(claimant).replace(
    `project: ${projectMarkerValue(TASK_PROJECT.team)}`,
    'project: blog',
  );
  writeFileSync(file, prose);
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(1);
  expect(replay.writes).toEqual([]);
});

test("the collector reports no problem for an old body whose session is another project's (issue 342)", () => {
  const replay = fixture();
  const theirs = 'b0000000-0000-4000-8000-000000000002';
  replay.sessions.push({
    id: theirs,
    status: 'idle',
    archivedAt: null,
    labels: { team: 'blog', role },
  });
  replay.pull.body = body(theirs);

  const observed = replay.collectNow();
  expect(observed?.fields.owner_marker_problem).toBeUndefined();
  expect(replay.status()).not.toContain(
    'Builder PRs with invalid owner markers',
  );
  expect(replay.pull.body).toBe(body(theirs));
  expect(replay.writes).toEqual([]);
});

test("the collector leaves another project's PR alone on the expected branch and claim (issue 342)", () => {
  const replay = fixture();
  replay.pull.body = `<!-- factory-owner-project: blog -->\n\n${prose}`;

  const observed = replay.collectNow();
  expect(observed?.fields.owner_marker_problem).toBeUndefined();
  expect(observed?.fields.owner_role ?? null).toBeNull();
  expect(replay.pull.body).toBe(
    `<!-- factory-owner-project: blog -->\n\n${prose}`,
  );
  expect(replay.writes).toEqual([]);
  expect(replay.repairs()).toEqual([]);
});

describe('with the live listing readable and the archive not (issue 140)', () => {
  test('the collector leaves a PR with an unfamiliar owner unjudged and unwritten', () => {
    const replay = fixture();
    replay.hooks.archiveUnavailable = true;
    const observed = replay.collectNow()?.fields;
    expect(observed?.owner_marker_problem).toBeUndefined();
    expect(observed?.owner_marker_repair).toBeUndefined();
    expect(replay.pull.body).toBe(body(mistyped));
    expect(replay.writes).toEqual([]);
    expect(replay.listings).toEqual(['live', 'all']);
  });

  test('notice recovery defers restamping an archived owner', () => {
    const replay = fixture(FACTORY.repo);
    replay.pull.body = factoryBody(predecessor);
    replay.hooks.archiveUnavailable = true;
    const result = replay.merge();
    expect(result.lines.join('\n')).toContain(
      `${FACTORY.repo}#4601: owner marker repair deferred`,
    );
    expect(replay.pull.body).toBe(factoryBody(predecessor));
    expect(replay.writes).toEqual([]);
  });

  test("a successor opening from its predecessor's description is told to retry", () => {
    const replay = fixture();
    replay.sessions.push({
      id: predecessor,
      status: 'closed',
      archivedAt: '2026-12-18T12:00:00Z',
      labels: { team: TASK_PROJECT.team, role },
    });
    replay.hooks.archiveUnavailable = true;
    const file = join(replay.paths.root, 'description.md');
    writeFileSync(file, body(predecessor));
    expect(
      replay.command(
        'pr-open',
        frontendBranch,
        '--title',
        'One header',
        '--body-file',
        file,
      ),
    ).toBe(1);
    expect(replay.messages.at(-1)).toBe(
      'refused: could not read the session archive; retry',
    );
    expect(replay.writes).toEqual([]);
  });
});

test('a successor can open and edit from its archived predecessor’s description file', () => {
  const replay = fixture();
  replay.sessions.push({
    id: predecessor,
    status: 'closed',
    archivedAt: '2026-12-18T12:00:00Z',
    labels: { team: TASK_PROJECT.team, role },
  });
  const file = join(replay.paths.root, 'description.md');
  const rewritten = body(predecessor) + '\nUpdated verification.';
  writeFileSync(file, rewritten);
  expect(
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(0);
  expect(replay.writes[0]?.payload.body).toBe(
    withProject(rewritten.replace(predecessor, claimant)),
  );
  // Telling the archived predecessor from an unfamiliar id needs the archive.
  expect(replay.listings).toEqual(['live', 'all']);
  replay.listings.length = 0;
  // After adoption, the old local file must not take the live marker back.
  replay.pull.body = body(claimant);
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(0);
  expect(replay.listings).toEqual(['live']);
  expect(replay.pull.body).toBe(
    withProject(rewritten.replace(predecessor, claimant)),
  );
});

test('an archived child session cannot authorize a stale source marker on open', () => {
  const replay = fixture();
  replay.sessions.push({
    id: predecessor,
    status: 'closed',
    archivedAt: '2026-12-18T12:00:00Z',
    labels: {
      team: TASK_PROJECT.team,
      role,
      'paseo.parent-agent-id': claimant,
    },
  });
  const file = join(replay.paths.root, 'description.md');
  writeFileSync(file, body(predecessor));
  expect(
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(1);
  expect(replay.writes).toEqual([]);
});

test('a custom factory hold label also protects edits in the self-hosted repository', () => {
  const previous = { repo: FACTORY.repo, holdLabel: FACTORY.holdLabel };
  try {
    FACTORY.repo = PRODUCT.repo;
    FACTORY.holdLabel = 'factory-hold';
    const replay = fixture();
    replay.pull.body = body(claimant);
    replay.pull.labels = [{ name: FACTORY.holdLabel }];
    const file = join(replay.paths.root, 'description.md');
    writeFileSync(file, 'New description.');
    expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(1);
    expect(replay.writes).toEqual([]);
  } finally {
    Object.assign(FACTORY, previous);
  }
});

test('one merge pass repairs a draft factory PR rewritten with an archived owner before its check notice', () => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = factoryBody(predecessor) + '\nUpdated verification.';
  expect(replay.tick()).toBe(true);
  expect(replay.notices).toEqual([]);
  const result = replay.merge();
  expect(result.failed).toBe(false);
  expect(result.merged).toBeNull();
  expect(result.lines.join('\n')).toContain(
    `restored owner marker ${predecessor.slice(0, 8)} to ${claimant.slice(0, 8)} (issue 4566 claim)`,
  );
  expect(replay.pull.body).toBe(
    withProject(factoryBody(claimant) + '\nUpdated verification.'),
  );
  // The archived owner needs the archive, read before the event lock that
  // other writers wait on (issue 140).
  expect(replay.listings).toEqual(['live', 'all']);
  expect(replay.tick()).toBe(true);
  expect(replay.tick()).toBe(true);
  expect(replay.notices).toHaveLength(1);
  expect(replay.notices[0]?.[0]).toBe(claimant);
  expect(replay.notices[0]?.[1]).toContain(
    `Factory CI red for ${FACTORY.repo}#4601 at ${head}`,
  );
  expect(replay.writes).toHaveLength(1);
});

test.each([
  ['the opaque form', withProject],
  [
    'the plain team the earlier stamps carry',
    (text: string) =>
      text.replace(
        /(<!-- factory-owner-role: [a-z0-9-]+ -->)/,
        `$1\n<!-- factory-owner-project: ${TASK_PROJECT.team} -->`,
      ),
  ],
])(
  'one merge pass restores the owner of a PR whose project marker has %s',
  (_, stamp) => {
    const replay = fixture(FACTORY.repo);
    replay.pull.body = stamp(factoryBody(predecessor));
    const result = replay.merge();
    expect(result.failed).toBe(false);
    expect(result.lines.join('\n')).toContain(
      `restored owner marker ${predecessor.slice(0, 8)} to ${claimant.slice(0, 8)} (issue 4566 claim)`,
    );
    expect(replay.pull.body).toContain(`<!-- factory-owner: ${claimant} -->`);
  },
);

test("marker recovery leaves another project's PR with an archived owner alone (issue 342)", () => {
  const replay = fixture(FACTORY.repo);
  const theirs = factoryBody(predecessor).replace(
    '<!-- factory-owner-role',
    '<!-- factory-owner-project: blog -->\n<!-- factory-owner-role',
  );
  replay.pull.body = theirs;
  const result = replay.merge();
  expect(result.failed).toBe(false);
  expect(result.lines.join('\n')).not.toContain('restored owner marker');
  expect(replay.tick(true)).toBe(true);
  expect(replay.pull.body).toBe(theirs);
  expect(replay.writes).toEqual([]);
  expect(replay.notices).toEqual([]);
});

test('a qualified shared factory PR with an unknown owner cannot be claimed as local work', () => {
  const replay = fixture(FACTORY.repo, false);
  replay.pull.body = factoryBody(predecessor);
  expect(replay.merge().failed).toBe(false);
  expect(replay.tick(true)).toBe(true);
  expect(replay.pull.body).toBe(factoryBody(predecessor));
  expect(replay.writes).toEqual([]);
  expect(replay.notices).toEqual([]);
});

test('an unknown owner of a bare-reference PR in the self-hosted factory repo cannot be reassigned', () => {
  const previousRepo = FACTORY.repo;
  try {
    FACTORY.repo = PRODUCT.repo;
    const replay = fixture(PRODUCT.repo, false);
    replay.pull.body = body(predecessor).replace('Fixes:', 'Refs:');
    expect(replay.merge().failed).toBe(false);
    expect(replay.pull.body).toBe(body(predecessor).replace('Fixes:', 'Refs:'));
    expect(replay.writes).toEqual([]);
  } finally {
    FACTORY.repo = previousRepo;
  }
});

test('a linked issue still claimed by the exact archived predecessor does not block marker repair', () => {
  const replay = fixture(FACTORY.repo);
  const oldWriter = `${role}:${predecessor.slice(0, 8)}`;
  expect(
    record(replay.paths, () => ({
      by: `lead:${lead.slice(0, 8)}`,
      op: 'set',
      subject: 'issue:4558',
      fields: {
        claimed_by: oldWriter,
        claimed_at: new Date().toISOString(),
        claim_until: new Date(Date.now() + 3_600_000).toISOString(),
      },
    })).written,
  ).toBe(true);
  const original = factoryBody(predecessor) + `\nRefs: ${PRODUCT.repo}#4558`;
  replay.pull.body = original;
  expect(replay.merge().failed).toBe(false);
  expect(replay.pull.body).toBe(
    withProject(original.replace(predecessor, claimant)),
  );
  expect(current(replay.paths).subjects['issue:4558']?.fields.claimed_by).toBe(
    oldWriter,
  );
});

test('a live previous owner still receives check notices when the claimant roster cannot be verified', () => {
  const replay = fixture();
  replay.sessions.push({
    id: predecessor,
    status: 'idle',
    archivedAt: null,
    labels: { team: TASK_PROJECT.team, role },
  });
  replay.owners.add(predecessor);
  replay.pull.body = body(predecessor);
  writeFileSync(rosterPath(replay.paths.root), '');
  expect(replay.tick(true)).toBe(true);
  expect(replay.writes).toEqual([]);
  expect(replay.notices[0]?.[0]).toBe(predecessor);
  // A live previous owner is settled without the archive (issue 140).
  expect(replay.listings).toEqual(['live']);
});

test('the check watcher repairs a stale product PR and delivers its notice in the same pass', () => {
  const replay = fixture();
  replay.pull.body = body(predecessor);
  expect(replay.tick(true)).toBe(true);
  expect(replay.pull.body).toBe(withProject(body(claimant)));
  expect(replay.notices).toHaveLength(1);
  expect(replay.notices[0]?.[0]).toBe(claimant);
  expect(replay.writes).toHaveLength(1);
});

test('repair follows a live cross-slot adoption claim rather than the prior branch role', () => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = factoryBody(predecessor);
  expect(
    record(replay.paths, () => ({
      by: `lead:${lead.slice(0, 8)}`,
      op: 'set',
      subject: 'issue:4566',
      fields: {
        claimed_by: `design:${design.slice(0, 8)}`,
        claimed_at: new Date().toISOString(),
        claim_until: new Date(Date.now() + 3_600_000).toISOString(),
      },
    })).written,
  ).toBe(true);
  expect(replay.merge().failed).toBe(false);
  expect(replay.pull.body).toBe(withProject(factoryBody(design, 'design')));
  expect(replay.tick()).toBe(true);
  expect(replay.notices[0]?.[0]).toBe(design);
});

test('a shared factory PR with only a bare issue reference cannot use this project claim', () => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = body(predecessor);
  expect(replay.merge().failed).toBe(false);
  expect(replay.tick(true)).toBe(true);
  expect(replay.writes).toEqual([]);
  expect(replay.pull.body).toBe(body(predecessor));
});

test('when the product is the factory repository, a configured qualified fix line also counts', () => {
  const previousRepo = FACTORY.repo;
  try {
    // Exercise the self-hosted configuration while retaining the example's
    // project roles, issue parser, and landing expression.
    FACTORY.repo = PRODUCT.repo;
    const replay = fixture(PRODUCT.repo);
    const qualified = factoryBody(predecessor).replace(
      PRODUCT.repo,
      PRODUCT.repo.split('/')[1]!,
    );
    replay.pull.body = qualified;
    expect(replay.merge().failed).toBe(false);
    expect(replay.pull.body).toBe(
      withProject(qualified.replace(predecessor, claimant)),
    );
  } finally {
    FACTORY.repo = previousRepo;
  }
});

test.each([
  'Related task: 2b-E3-02',
  `${PRODUCT.prCheck.start}\ncriteria:  ["2b-E3-02.AC1"]\n${PRODUCT.prCheck.end}`,
])(
  'recovery honors a linked plan issue even though the branch names a different issue (%s)',
  (ref) => {
    const replay = fixture();
    replay.pull.body = body(predecessor) + '\n' + ref;
    expect(
      record(replay.paths, () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:4558',
        fields: { plan_id: '2b-E3-02' },
      })).written,
    ).toBe(true);
    expect(replay.tick(true)).toBe(true);
    expect(replay.writes).toEqual([]);
    expect(replay.notices).toEqual([]);
  },
);

test.each(['decision', 'handoff'] as const)(
  'a %s on a linked plan issue prevents recovery even without a competing claim',
  (kind) => {
    const replay = fixture();
    replay.pull.body = body(predecessor) + '\nRelated task: 2b-E3-02';
    expect(
      record(replay.paths, () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:4558',
        fields: { plan_id: '2b-E3-02' },
      })).written,
    ).toBe(true);
    expect(
      record(replay.paths, () => ({
        by: `lead:${lead.slice(0, 8)}`,
        op: 'set',
        subject: 'issue:4558',
        fields: {
          claimed_by: null,
          claimed_at: null,
          claim_until: null,
          ...(kind === 'handoff' ? { desk_handoff: 'Waiting on lead' } : {}),
        },
      })).written,
    ).toBe(true);
    if (kind === 'decision')
      expect(
        record(replay.paths, () => ({
          by: `${role}:${claimant.slice(0, 8)}`,
          op: 'ask',
          subject: 'ask:linked-issue-4558',
          links: ['issue:4558'],
          fields: {
            for: 'lead',
            question: 'Scope check?',
            answer_kind: 'text',
          },
        })).written,
      ).toBe(true);
    expect(replay.tick(true)).toBe(true);
    expect(replay.writes).toEqual([]);
    expect(replay.notices).toEqual([]);
  },
);

test('an approved green PR is not merged while a body repair PATCH is unconfirmed', () => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = factoryBody(predecessor);
  replay.pull.draft = false;
  replay.hooks.patch = 'refused';
  const result = replay.merge();
  expect(result.merged).toBeNull();
  expect(replay.mergeCalls).toEqual([]);
  expect(result.lines.join('\n')).toContain(
    'not merged, owner marker repair deferred',
  );
  expect(replay.writes).toHaveLength(1);
  expect(replay.pull.body).toBe(factoryBody(predecessor));
});

test.each(['confirmed', 'refused', 'refused on fresh read'] as const)(
  'the queue only admits an approved green PR after required marker repair (%s)',
  (scenario) => {
    const replay = fixture(FACTORY.repo);
    replay.pull.body = factoryBody(predecessor);
    replay.pull.draft = false;
    replay.hooks.queue = true;
    if (scenario !== 'confirmed') replay.hooks.patch = 'refused';
    if (scenario === 'refused on fresh read') {
      replay.pull.body = factoryBody(claimant);
      replay.hooks.beforeFreshPull = () => {
        replay.pull.body = factoryBody(predecessor);
      };
    }
    const result = replay.merge();
    expect(result.merged).toBeNull();
    expect(replay.mergeCalls).toEqual([]);
    if (scenario === 'confirmed') {
      expect(replay.queueBodies).toEqual([withProject(factoryBody(claimant))]);
      expect(result.lines.join('\n')).toContain('queued (');
    } else {
      expect(replay.queueBodies).toEqual([]);
      expect(result.lines.join('\n')).toContain('owner marker repair deferred');
    }
    expect(replay.writes).toHaveLength(1);
  },
);

test('a claim expiring while the PR is re-read cannot authorize a repair', () => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = factoryBody(predecessor);
  let time = new Date();
  replay.hooks.clock = () => time;
  replay.hooks.beforeFreshPull = () => {
    time = new Date(Date.now() + 4 * 3_600_000);
  };
  expect(replay.merge().lines.join('\n')).toContain(
    'owner marker repair deferred',
  );
  expect(replay.writes).toEqual([]);
  expect(replay.pull.body).toBe(factoryBody(predecessor));
});

test('a repaired draft with an existing conflict receipt wakes the successor once on the same head', () => {
  const replay = fixture();
  replay.pull.body = body(predecessor);
  replay.pull.mergeable = false;
  replay.hooks.conflict = true;
  replay.owners.add(predecessor);
  expect(replay.tick()).toBe(true);
  expect(replay.notices).toEqual([
    [predecessor, expect.stringContaining('pr-conflict')],
  ]);
  replay.owners.delete(predecessor);
  expect(replay.tick(true)).toBe(true);
  expect(replay.tick(true)).toBe(true);
  expect(replay.pull.body).toBe(withProject(body(claimant)));
  expect(replay.notices).toEqual([
    [predecessor, expect.stringContaining('pr-conflict')],
    [claimant, expect.stringContaining('pr-conflict')],
  ]);
});

test.each([
  [
    'a listed live owner',
    (replay: ReturnType<typeof fixture>) => {
      Object.assign(
        replay.sessions.find(({ id }) => id === predecessor)!,
        { status: 'idle', archivedAt: null },
      );
    },
  ],
  [
    'an unloaded but unarchived owner',
    (replay: ReturnType<typeof fixture>) => {
      Object.assign(
        replay.sessions.find(({ id }) => id === predecessor)!,
        { status: 'closed', archivedAt: null },
      );
    },
  ],
  [
    'a held PR',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.labels = [{ name: FACTORY.holdLabel }];
    },
  ],
  [
    'a fork',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.head.repo.full_name = 'other/fork';
    },
  ],
  [
    'a body without a matching explicit issue',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body = replay.pull.body.replace('4566', '4558');
    },
  ],
  [
    'a changed PR',
    (replay: ReturnType<typeof fixture>) => {
      replay.hooks.beforeFreshPull = () => {
        replay.pull.body = body(claimant) + '\nNew text.';
      };
    },
  ],
  [
    'an unavailable session listing',
    (replay: ReturnType<typeof fixture>) => {
      replay.hooks.sessionsUnavailable = true;
    },
  ],
  [
    'a closed claimant',
    (replay: ReturnType<typeof fixture>) => {
      replay.sessions[0]!.status = 'closed';
    },
  ],
  [
    'a desk-held issue',
    (replay: ReturnType<typeof fixture>) => {
      expect(
        record(replay.paths, () => ({
          by: 'collector:desk-issues',
          op: 'set',
          subject: 'issue:4566',
          fields: { desk_label_owned: true },
        })).written,
      ).toBe(true);
    },
  ],
  [
    'duplicate markers',
    (replay: ReturnType<typeof fixture>) => {
      replay.pull.body += `\n<!-- factory-owner: ${claimant} -->`;
    },
  ],
] as const)('does not repair over %s during a merge pass', (_, change) => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = factoryBody(predecessor);
  change(replay);
  expect(replay.merge().failed).toBe(false);
  expect(replay.writes).toEqual([]);
});

test('a dry merge pass does not repair a stale PR owner', () => {
  const replay = fixture(FACTORY.repo);
  replay.pull.body = factoryBody(predecessor);
  expect(replay.merge(false).failed).toBe(false);
  expect(replay.writes).toEqual([]);
});

test('a subagent marker is invalid even when there is no conflicting claim on the branch', () => {
  const replay = fixture();
  replay.pull.body = body(claimant);
  replay.pull.head.ref = 'frontend-d/issue-1234-20261215-1406';
  replay.sessions[0]!.labels['paseo.parent-agent-id'] = lead;

  expect(replay.collectNow()?.fields.owner_marker_problem).toBe(
    'invalid markers',
  );
  expect(replay.status()).toContain(
    'Builder PRs with invalid owner markers: 1',
  );
  expect(replay.pull.body).toBe(body(claimant));
  expect(replay.writes).toEqual([]);
});

test('a builder whose parent label was cleared to empty owns its PR validly', () => {
  // Paseo cannot remove a label: an empty parent label is no parent.
  const replay = fixture();
  replay.pull.body = body(claimant);
  replay.pull.head.ref = 'frontend-d/issue-1234-20261215-1406';
  replay.sessions[0]!.labels['paseo.parent-agent-id'] = '';

  expect(replay.collectNow()?.fields.owner_marker_problem ?? null).toBeNull();
  expect(replay.status()).not.toContain(
    'Builder PRs with invalid owner markers',
  );
  expect(replay.writes).toEqual([]);
});

test('marker repair names a claimant whose parent label was cleared to empty', () => {
  const replay = fixture();
  replay.sessions.find(({ id }) => id === design)!.labels[
    'paseo.parent-agent-id'
  ] = '';
  const original = 'Fixes: issue 4558\n\nExisting design notes.';
  Object.assign(replay.pull, { number: 4586, body: original });
  Object.assign(replay.pull.head, {
    sha: '607fb4bbb712b7d4a09b8e9939d28c96ace980e6',
    ref: designBranch,
  });
  expect(replay.collectNow()?.fields).toMatchObject({
    owner: design,
    owner_marker_repair: { from: null, to: design, issue: '4558' },
  });
  expect(replay.repairs()).toHaveLength(1);
});

test.each(['refused', 'lost reply'] as const)(
  'confirms the GitHub body after a %s repair PATCH',
  (outcome) => {
    const replay = fixture();
    replay.hooks.patch = outcome;

    const observed = replay.collectNow();
    expect(replay.writes).toHaveLength(1);
    if (outcome === 'refused') {
      expect(replay.pull.body).toBe(body(mistyped));
      expect(replay.repairs()).toEqual([]);
      expect(observed?.fields.owner_marker_problem).toBe('repair unconfirmed');
      expect(replay.status()).toContain(
        'Builder PRs with invalid owner markers: 1',
      );
    } else {
      expect(replay.pull.body).toBe(stamped(claimant));
      expect(observed?.fields.owner).toBe(claimant);
      expect(replay.repairs()).toHaveLength(1);
    }
  },
);

test('the collector leaves a fork PR alone even with the expected branch and claim', () => {
  const replay = fixture();
  replay.pull.head.repo.full_name = 'other/fork';

  expect(replay.collectNow()?.fields.foreign_head).toBe(true);
  expect(replay.pull.body).toBe(body(mistyped));
  expect(replay.writes).toEqual([]);
  expect(replay.repairs()).toEqual([]);
});

test.each([
  [
    'a session outside the roster',
    (replay: ReturnType<typeof fixture>) => {
      replay.identity.session = mistyped;
    },
  ],
  [
    'a non-builder',
    (replay: ReturnType<typeof fixture>) => {
      replay.identity.role = 'lead';
      replay.identity.session = lead;
    },
  ],
  [
    'an archived builder',
    (replay: ReturnType<typeof fixture>) => {
      replay.sessions[0]!.archivedAt = '2026-12-10T00:00:00Z';
    },
  ],
  [
    'an unloaded builder',
    (replay: ReturnType<typeof fixture>) => {
      replay.sessions[0]!.status = 'closed';
    },
  ],
  [
    'a subagent',
    (replay: ReturnType<typeof fixture>) => {
      replay.sessions[0]!.labels['paseo.parent-agent-id'] = lead;
    },
  ],
  [
    'an unverifiable session',
    (replay: ReturnType<typeof fixture>) => {
      replay.hooks.sessionsUnavailable = true;
    },
  ],
] as const)('refuses PR creation by %s', (_, change) => {
  const replay = fixture();
  change(replay);
  const file = join(replay.paths.root, 'description.md');
  writeFileSync(file, prose);
  expect(
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(1);
  expect(replay.writes).toEqual([]);
});

describe('pr-open with another open pull request for the same issue (issue 505)', () => {
  const otherBranch = 'design/issue-4566-20261215-1121';
  const refusal = (why: string) =>
    `refused: issue #4566 already has open pull request #4601, owned by ${why}. Run \`crewmill-task adopt pr:4601\` to take it over, or ask the lead to hand it to you with \`--to\`, instead of opening a second pull request, or drop the link if this pull request is not that issue's work.`;
  /** The factory's state holds #4601 on another branch, linking issue 4566. */
  const held = (owner: string | null, fields: Record<string, unknown> = {}) => {
    const replay = fixture();
    expect(
      record(replay.paths, () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:4601',
        state: 'draft',
        fields: {
          ...(owner ? { owner } : {}),
          refs: ['issue:4566'],
          branch: otherBranch,
          ...fields,
        },
      })).written,
    ).toBe(true);
    replay.pull.head.ref = otherBranch;
    replay.pull.body = owner ? body(owner, 'design') : prose;
    const file = join(replay.paths.root, 'description.md');
    writeFileSync(file, prose);
    const open = () =>
      replay.command(
        'pr-open',
        frontendBranch,
        '--title',
        'One header',
        '--body-file',
        file,
      );
    return { replay, open };
  };

  test('refuses, naming the PR to adopt, when another session owns it', () => {
    const { replay, open } = held(design);
    expect(open()).toBe(1);
    expect(replay.messages.at(-1)).toBe(refusal('another session or by none'));
    expect(replay.writes).toEqual([]);
  });

  test('refuses when no session owns the other PR, which the builder adopts', () => {
    const { replay, open } = held(null);
    expect(open()).toBe(1);
    expect(replay.messages.at(-1)).toBe(refusal('another session or by none'));
    expect(replay.writes).toEqual([]);
  });

  test('refuses when the other PR names the issue only by its plan task', () => {
    const { replay, open } = held(design, { refs: ['task:FE-01'] });
    expect(
      record(replay.paths, () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:4566',
        fields: { plan_id: 'FE-01' },
      })).written,
    ).toBe(true);
    expect(open()).toBe(1);
    expect(replay.messages.at(-1)).toBe(refusal('another session or by none'));
  });

  test('refuses when the PR cannot be read fresh', () => {
    const { replay, open } = held(design);
    replay.pull.number = 4602;
    expect(open()).toBe(1);
    expect(replay.messages.at(-1)).toContain(
      'could not confirm whether pull request #4601, open for issue #4566, is still open',
    );
    expect(replay.writes).toEqual([]);
  });

  test.each<[string, string | null, Record<string, unknown>]>([
    ['closed since the last collect', design, {}],
    ['owned by the same session in the state', claimant, {}],
    ['on the branch being opened', design, { branch: frontendBranch }],
    ['from a fork', design, { foreign_head: true }],
  ])('opens when the other PR is %s', (name, owner, fields) => {
    const { replay, open } = held(owner, fields);
    if (name.startsWith('closed')) replay.pull.state = 'closed';
    expect(open()).toBe(0);
    expect(replay.writes).toHaveLength(1);
  });

  test('opens when the fresh read shows this session adopted it since the last collect', () => {
    const { replay, open } = held(design);
    replay.pull.body = body(claimant, 'design');
    expect(open()).toBe(0);
    expect(replay.writes).toHaveLength(1);
  });
});

test('a builder whose parent label was cleared to empty can open and edit its PR', () => {
  const replay = fixture();
  replay.sessions[0]!.labels['paseo.parent-agent-id'] = '';
  const file = join(replay.paths.root, 'description.md');
  writeFileSync(file, prose);
  expect(
    replay.command(
      'pr-open',
      frontendBranch,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(0);
  replay.pull.body = body(claimant) + '\nOld details.';
  writeFileSync(file, body(claimant));
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(0);
  expect(replay.pull.body).toBe(stamped(claimant));
});

test.each([
  [`other:${frontendBranch}`, PRODUCT.base],
  [frontendBranch, `other:${PRODUCT.base}`],
])('refuses cross-repository branch arguments %s and %s', (branch, base) => {
  const replay = fixture();
  const file = join(replay.paths.root, 'description.md');
  writeFileSync(file, prose);
  expect(
    replay.command(
      'pr-open',
      branch!,
      '--base',
      base!,
      '--title',
      'One header',
      '--body-file',
      file,
    ),
  ).toBe(2);
  expect(replay.writes).toEqual([]);
});

test.each([
  [
    'a fork',
    (pull: ReturnType<typeof fixture>['pull']) => {
      pull.head.repo.full_name = 'other/fork';
    },
  ],
  [
    'a closed PR',
    (pull: ReturnType<typeof fixture>['pull']) => {
      pull.state = 'closed';
    },
  ],
  [
    'a queued PR',
    (pull: ReturnType<typeof fixture>['pull']) => {
      pull.labels = [{ name: 'queued' }];
    },
  ],
  [
    'a held PR',
    (pull: ReturnType<typeof fixture>['pull']) => {
      pull.labels = [{ name: 'hold' }];
    },
  ],
] as const)(
  'refuses to edit %s even with the exact owner marker',
  (_, change) => {
    const replay = fixture();
    replay.pull.body = body(claimant);
    change(replay.pull);
    const file = join(replay.paths.root, 'description.md');
    writeFileSync(file, 'New description.');
    expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(1);
    expect(replay.pull.body).toBe(body(claimant));
    expect(replay.writes).toEqual([]);
  },
);

test('reports an unconfirmed builder edit without claiming success', () => {
  const replay = fixture();
  replay.pull.body = body(claimant);
  replay.hooks.patch = 'refused';
  const file = join(replay.paths.root, 'description.md');
  writeFileSync(file, 'New description.');

  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(1);
  expect(replay.messages).toEqual([
    'refused: GitHub did not confirm the updated description',
  ]);
  expect(replay.pull.body).toBe(body(claimant));
  expect(replay.writes).toHaveLength(1);
});

test('owner marker repair skips a queued PR and re-stamps once dequeued so the dequeue notice reaches the live owner', () => {
  const replay = fixture(FACTORY.repo);
  replay.hooks.queue = true;
  replay.pull.draft = false;
  replay.pull.body = factoryBody(claimant);
  const baseMs = Date.parse(replay.pull.updated_at);
  const later = (minutes: number) => new Date(baseMs + minutes * 60_000);

  // Pass 1: admitted to the queue while live owner is stamped.
  expect(replay.merge(true, later(0)).failed).toBe(false);
  expect(replay.queueBodies).toHaveLength(1);
  expect(replay.writes).toEqual([]);

  // Stale archived marker reappears while waiting for Mergify to label it queued:
  // must NOT edit the PR body, because editing dequeues it.
  replay.pull.body = factoryBody(predecessor);
  expect(replay.merge(true, later(3)).failed).toBe(false);
  expect(replay.writes).toEqual([]);
  expect(replay.pull.body).toBe(factoryBody(predecessor));

  // Mergify labels it queued: still must NOT edit the PR body.
  replay.pull.labels = [{ name: 'queued' }];
  replay.queueEvents.push({
    event: 'labeled',
    label: { name: 'queued' },
    actor: { login: 'mergify[bot]' },
    created_at: later(4).toISOString(),
  });
  expect(replay.merge(true, later(6)).failed).toBe(false);
  expect(replay.writes).toEqual([]);
  expect(replay.pull.body).toBe(factoryBody(predecessor));

  // Mergify dequeues it: now out of the queue, repair re-stamps the live owner
  // and delivers the dequeue notice to the live session instead of the desk.
  replay.pull.labels = [{ name: 'dequeued' }];
  replay.extraComments.push({
    user: { login: 'mergify[bot]' },
    body: [
      '<!---',
      'DO NOT EDIT',
      '-*- Mergify Payload -*-',
      JSON.stringify({
        version: 1,
        state: 'dequeued',
        queued_at: later(4).toISOString(),
        left_at: later(10).toISOString(),
        dequeue_reason: { code: 'checks_failed', label: 'Checks failed' },
      }),
      '-*- Mergify Payload End -*-',
      '-->',
    ].join('\n'),
  });
  expect(replay.merge(true, later(12)).failed).toBe(false);
  expect(replay.writes).toHaveLength(1);
  expect(replay.pull.body).toBe(withProject(factoryBody(claimant)));
  expect(replay.notices).toContainEqual([
    claimant,
    expect.stringContaining('left the merge queue (Checks failed)'),
  ]);
  expect(replay.desk).toEqual([]);
});

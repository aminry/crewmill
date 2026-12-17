import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { collect } from '../collect.ts';
import { github } from '../collectors/github.ts';
import { factoryPaths } from '../log.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import { BUILDER_SEATS, FACTORY, PRODUCT, TASK_PROJECT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { rosterPath } from '../seat-state.ts';
import { current, record } from '../state.ts';
import { statusLines } from '../status.ts';
import { run as task } from '../task-main.ts';

const claimant = '88f005b3-41c3-4af9-82cd-fc50f36aff1b';
const mistyped = '88f005b3-41c3-4af9-82cd-fc50f36ada10';
const design = 'a356e2ea-eed1-405b-9b4c-382ef3b7bf83';
const lead = 'b1b75648-9528-445d-b6e5-d61790acb7e6';
const head = '4398e45e2f28fc2509ab641a6fb03e2c04f91c54';
const frontendBranch = 'frontend-d/issue-4566-20261215-1406';
const designBranch = 'design/issue-4558-20261215-1121';
const role = 'frontend-d';
const prose = 'Fixes: issue 4566\n\nExisting description.';
const body = (id: string, slot = role) =>
  `<!-- factory-owner: ${id} -->\n<!-- factory-owner-role: ${slot} -->\n\n${prose}`;
const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

function fixture() {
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
  writeFileSync(
    rosterPath(paths.root),
    [
      '## Roster',
      '',
      '| Role | Agent ID |',
      '| --- | --- |',
      `| Lead | ${lead} |`,
      ...sessions.map(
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
    updated_at: now.toISOString(),
    labels: [] as { name: string }[],
    head: { sha: head, ref: frontendBranch, repo: { full_name: PRODUCT.repo } },
    base: { ref: PRODUCT.base, repo: { full_name: PRODUCT.repo } },
    body: body(mistyped),
  };
  const writes: { path: string; payload: Record<string, unknown> }[] = [];
  const notices: [string, string][] = [];
  const hooks: {
    beforeFreshPull?: () => void;
    sessionsUnavailable?: boolean;
    patch?: 'refused' | 'lost reply';
  } = {};
  const identity = { role, session: claimant };
  const checks = ['Draft checks', 'Pre-queue checks'];
  const runs = [
    { id: 49569734519, conclusion: 'cancelled', run_attempt: 1 },
    { id: 49569930078, conclusion: 'failure', run_attempt: 2 },
    { id: 49576281717, conclusion: 'failure', run_attempt: 1 },
  ];
  const runner: Runner = (command, args, options) => {
    if (command === 'paseo') {
      expect(args).toEqual(['ls', '--global', '--all', '--json']);
      return hooks.sessionsUnavailable
        ? { code: 1, stdout: '', stderr: 'Paseo unavailable' }
        : ok(sessions);
    }
    expect(command).toBe('gh');
    const path = `repos/${PRODUCT.repo}/pulls/${pull.number}`;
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
    const endpoint = args[1] ?? '';
    if (endpoint.startsWith(`repos/${PRODUCT.repo}/pulls?state=open&`))
      return ok(pull.state === 'open' ? [pull] : []);
    if (endpoint.startsWith(`repos/${FACTORY.repo}/pulls?state=open&`))
      return ok([]);
    if (endpoint.includes('/comments?')) return ok([]);
    if (endpoint.includes('/draft-checks.yml/runs?'))
      return ok({
        total_count: runs.length,
        workflow_runs: runs.map((run) => ({
          ...run,
          status: 'completed',
          event: 'pull_request',
          path: '.github/workflows/draft-checks.yml',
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
  const tick = () =>
    prCheckNotices({
      run: runner,
      stateFile: join(paths.root, 'notices.json'),
      owners: new Set([claimant, design]),
      notify(id, message) {
        notices.push([id, message]);
        return true;
      },
      out: (line) => {
        throw new Error(line);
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
    identity,
    hooks,
    writes,
    notices,
    tick,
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
  expect(replay.pull.body).toBe(body(claimant));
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
    `<!-- factory-owner: ${design} -->\n<!-- factory-owner-role: design -->\n\n${original}`,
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
        body: body(claimant),
        draft: true,
      },
    },
  ]);

  replay.pull.body = body(claimant) + '\nOld details.';
  writeFileSync(file, body(claimant));
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(0);
  expect(replay.pull.body).toBe(body(claimant));
  replay.pull.body = body(design, 'design');
  expect(replay.command('pr-edit', 'pr:4601', '--body-file', file)).toBe(1);
  expect(replay.writes).toHaveLength(2);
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
      expect(replay.pull.body).toBe(body(claimant));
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

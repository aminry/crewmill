import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import {
  BUILDER_SEATS,
  FACTORY,
  PRODUCT,
  PRODUCT_REPO,
  REVIEW_ROLES,
  TASK_PROJECT,
} from '../project.ts';
import type { Runner } from '../runner.ts';
import { rosterPath } from '../seat-state.ts';
import { current, record } from '../state.ts';
import { run } from '../task-main.ts';
import { TASK_LABEL } from '../task-runner.ts';
import { postVerdict } from '../verdict.ts';

// #3854, linked to #3839. The prior session ID has a fixture suffix.
const prior = 'c67ae972-1111-2222-3333-444444444444';
const successor = 'edde7e34-86de-405e-8844-783d46fb135e';
const other = 'a2eabcd1-9528-445d-b6e5-d61790acb7e6';
const reviewer = '789ea123-9528-445d-b6e5-d61790acb7e6';
const otherSeat = BUILDER_SEATS.find(({ role }) => role === 'frontend-a')!;
const lead = 'b1b75648-9528-445d-b6e5-d61790acb7e6';
const seat = BUILDER_SEATS.find(({ role }) => role === 'backend-a')!;
const now = () => new Date('2026-12-12T02:00:00Z');
const issuedAt = '2026-12-12T02:00:00Z';
const failed = { code: 1, stdout: '', stderr: '' };
const pullPath = `repos/${PRODUCT_REPO}/pulls/3854`;
const factoryPullPath = `repos/${FACTORY.repo}/pulls/162`;

const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

function fixture({ listFails = false } = {}) {
  let time = issuedAt;
  let editFailure: 'before-edit' | 'after-edit' | undefined;
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('task-adopt-') });
  writeFileSync(
    rosterPath(paths.root),
    `## Roster\n\n| Role | Agent ID |\n| --- | --- |\n| Lead | ${lead} |\n| ${seat.row} | ${successor} |\n| ${otherSeat.row} | ${other} |\n`,
  );
  const pull = {
    number: 3854,
    state: 'open',
    draft: true,
    title: 'Fix the draft check runner',
    body: [
      `<!-- factory-owner: ${prior} -->`,
      `<!-- factory-owner-role: ${seat.role} -->`,
      '',
      'Refs: issue 3839',
    ].join('\n'),
    base: { ref: PRODUCT.base },
    head: {
      ref: 'backend-a/issue-3839-20261211-2021',
      sha: 'cfc559263552da2bc68178f187dca8df271a021f',
      repo: { full_name: PRODUCT_REPO },
    },
  };
  const factoryPull = {
    ...pull,
    number: 162,
    state: 'closed',
    base: { ref: FACTORY.base },
    head: { ...pull.head, repo: { full_name: FACTORY.repo } },
  };
  const sessions = [
    {
      id: successor,
      status: 'running',
      labels: {
        team: TASK_PROJECT.team,
        role: seat.role,
        [TASK_LABEL]: '3839',
      },
    },
    {
      id: other,
      status: 'idle',
      labels: {
        team: TASK_PROJECT.team,
        role: otherSeat.role,
        [TASK_LABEL]: '3839',
      },
    },
    {
      id: lead,
      status: 'running',
      labels: { team: TASK_PROJECT.team, role: 'lead', [TASK_LABEL]: '' },
    },
  ];
  const hooks: { onPullRead?: () => void } = {};
  const editedBodies: string[] = [];
  const deliveredVerdicts: string[] = [];
  const runner: Runner = (command, args, options) => {
    if (command === 'paseo' && args[0] === 'ls')
      return listFails ? failed : ok(sessions);
    if (command === 'paseo' && args[0] === 'send') {
      deliveredVerdicts.push(args[1]);
      return ok(null);
    }
    if (command === 'gh' && args[1] === factoryPullPath) return ok(factoryPull);
    if (
      command === 'gh' &&
      args.join(' ') === `api --method PATCH ${factoryPullPath} --input -`
    ) {
      const { body } = JSON.parse(options?.input ?? '');
      editedBodies.push(body);
      factoryPull.body = body;
      return ok(factoryPull);
    }
    if (command === 'gh' && args[1] === pullPath) {
      hooks.onPullRead?.();
      return ok(pull);
    }
    if (
      command === 'gh' &&
      args.join(' ') === `api --method PATCH ${pullPath} --input -`
    ) {
      const { body } = JSON.parse(options?.input ?? '');
      editedBodies.push(body);
      if (editFailure === 'before-edit') return failed;
      pull.body = body;
      return editFailure === 'after-edit' ? failed : ok(pull);
    }
    if (command === 'gh' && args[1] === 'rate_limit')
      return ok({ resources: {} });
    if (
      command === 'gh' &&
      args[1]?.startsWith(`repos/${PRODUCT_REPO}/pulls?state=open&`)
    )
      return ok(pull.state === 'open' ? [pull] : []);
    if (
      command === 'gh' &&
      args[1]?.startsWith(`repos/${FACTORY.repo}/pulls?state=open&`)
    )
      return ok(factoryPull.state === 'open' ? [factoryPull] : []);
    if (
      command === 'gh' &&
      args[1]?.startsWith(
        `repos/${PRODUCT_REPO}/actions/workflows/draft-checks.yml/runs?`,
      )
    )
      return ok({
        workflow_runs: [
          {
            id: 5,
            run_attempt: 1,
            event: 'pull_request',
            head_sha: pull.head.sha,
            head_branch: pull.head.ref,
            head_repository: pull.head.repo,
            status: 'completed',
            conclusion: 'success',
            pull_requests: [],
          },
        ],
      });
    if (
      command === 'gh' &&
      args[1] ===
        `repos/${PRODUCT_REPO}/actions/runs/5/attempts/1/jobs?per_page=100`
    )
      return ok({
        jobs: [
          { name: 'Draft checks', status: 'completed', conclusion: 'success' },
        ],
        total_count: 1,
      });
    if (
      command === 'gh' &&
      args[3] === `repos/${FACTORY.repo}/issues/162/comments`
    )
      return ok({
        id: 8,
        html_url: `https://github.com/${FACTORY.repo}/pull/162#issuecomment-8`,
        user: { login: FACTORY.reviewerLogin },
      });
    if (
      command === 'gh' &&
      args[3] === `repos/${PRODUCT_REPO}/issues/3854/comments`
    )
      return ok({
        id: 7,
        html_url: `https://github.com/${PRODUCT_REPO}/pull/3854#issuecomment-7`,
        user: { login: FACTORY.reviewerLogin },
      });
    throw new Error(`unexpected ${command} ${args.slice(0, 3).join(' ')}`);
  };
  record(
    paths,
    () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:3839',
      state: 'open',
      fields: { task_role: seat.label },
    }),
    { now },
  );
  record(
    paths,
    () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:3854',
      state: 'draft',
      fields: {
        refs: ['issue:3839'],
        owner: prior,
        owner_role: seat.role,
        branch: 'backend-a/issue-3839-20261211-2021',
      },
    }),
    { now },
  );
  const errors: string[] = [];
  const as = (role: string, id: string, ...args: string[]) =>
    run(args, {
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: id },
      out: () => {},
      err: (line) => errors.push(line),
      paths,
      now: () => new Date(time),
      runner,
    });
  return {
    as,
    task: (...args: string[]) => as(seat.role, successor, ...args),
    paths,
    pull,
    factoryPull,
    sessions,
    runner,
    errors,
    editedBodies,
    hooks,
    deliveredVerdicts,
    setTime: (value: string) => {
      time = value;
    },
    failEdit: (mode: typeof editFailure) => {
      editFailure = mode;
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

function expectAdoptionRefused(t: Fixture, reason: string) {
  const issue = () => current(t.paths).subjects['issue:3839'];
  const before = issue();
  expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', otherSeat.role)).toBe(
    1,
  );
  expect(t.errors).toContain(reason);
  expect(t.editedBodies).toEqual([]);
  expect(issue()).toEqual(before);
}

test.each<{ name: string; change: (t: Fixture) => void }>([
  {
    name: 'a fork pull request',
    change: ({ pull }) => {
      pull.head.repo.full_name = 'fork/product';
    },
  },
  {
    name: 'a closed pull request',
    change: ({ pull }) => {
      pull.state = 'closed';
    },
  },
  {
    name: 'a merge-queue draft',
    change: ({ pull }) => {
      pull.head.ref = `${PRODUCT.mergeQueue.branchPrefix}test`;
    },
  },
])('refuses $name before editing the PR or claiming work', ({ change }) => {
  const t = fixture();
  change(t);
  expectAdoptionRefused(
    t,
    'refused: pr:3854 is not an open pull request from the product repository',
  );
});

test.each([
  ['a non-builder owner role', '<!-- factory-owner-role: lead -->'],
  ['an unknown owner role', '<!-- factory-owner-role: nobody -->'],
])('refuses %s before editing the PR or claiming work', (_name, marker) => {
  const t = fixture();
  t.pull.body = t.pull.body.replace(
    `<!-- factory-owner-role: ${seat.role} -->`,
    marker,
  );
  expectAdoptionRefused(
    t,
    'refused: pr:3854 needs a valid builder owner and role marker',
  );
});

test.each<{ name: string; session: string; label: string; value: string }>([
  {
    name: 'a subagent lead',
    session: lead,
    label: 'paseo.parent-agent-id',
    value: prior,
  },
  {
    name: 'a subagent recipient',
    session: other,
    label: 'paseo.parent-agent-id',
    value: prior,
  },
  {
    name: 'a recipient from another team',
    session: other,
    label: 'team',
    value: 'other-team',
  },
  {
    name: 'a recipient with a different role label',
    session: other,
    label: 'role',
    value: seat.role,
  },
])(
  'refuses $name before editing the PR or claiming work',
  ({ session, label, value }) => {
    const t = fixture();
    const target = t.sessions.find(({ id }) => id === session)!;
    target.labels = { ...target.labels, [label]: value };
    expectAdoptionRefused(
      t,
      'refused: adoption needs a live top-level builder of the target role',
    );
  },
);

test('refuses adoption when Paseo cannot list sessions', () => {
  const t = fixture({ listFails: true });
  expectAdoptionRefused(
    t,
    'refused: could not verify Paseo sessions; run crewmill-task outside the sandbox',
  );
});

test('a continuing builder can take the issue held by its orphaned draft', () => {
  const t = fixture();
  // The draft's owner marker names the prior session, which Paseo no longer
  // lists: the claim no longer waits for the lead (issue 4977).
  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nRefs: issue 3839`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject({
    claimed_by: 'backend-a:edde7e34',
    claimed_at: '2026-12-12T02:00:00Z',
    claim_until: '2026-12-12T06:00:00Z',
  });
});

test('adoption refuses competing session markers', () => {
  const t = fixture();
  t.pull.body += `\n<!-- factory-owner: ${other} -->`;
  expectAdoptionRefused(
    t,
    'refused: pr:3854 needs a valid builder owner and role marker',
  );
});

const crossRoleClaimant = 'frontend-a:a2eabcd1';
const firstExpiry = '2026-12-12T06:00:00Z';

function seedCrossRoleClaim(t: Fixture) {
  record(
    t.paths,
    () => ({
      by: crossRoleClaimant,
      op: 'set',
      subject: 'issue:3839',
      fields: {
        claimed_by: crossRoleClaimant,
        claimed_at: issuedAt,
        claim_until: firstExpiry,
      },
    }),
    { now },
  );
}

test('a cross-role holder can renew an active claim with the claim command and workflow writes', () => {
  const t = fixture();
  seedCrossRoleClaim(t);
  const fields = () => current(t.paths).subjects['issue:3839'].fields;

  t.setTime('2026-12-12T05:00:00Z');
  expect(t.as(otherSeat.role, other, 'claim', '3839')).toBe(0);
  expect(fields()).toMatchObject({
    claimed_by: crossRoleClaimant,
    claimed_at: issuedAt,
    claim_until: '2026-12-12T09:00:00Z',
  });
  t.setTime('2026-12-12T08:00:00Z');
  expect(t.as(otherSeat.role, other, 'note', '3854', 'Continuing review')).toBe(
    0,
  );
  expect(fields().claim_until).toBe('2026-12-12T12:00:00Z');
});

test.each(['product body', 'product branch', 'factory'])(
  'only the exact owner of an open %s PR can recover its expired cross-role claim',
  (repo) => {
    const t = fixture();
    seedCrossRoleClaim(t);
    const markers = `<!-- factory-owner: ${other} -->
<!-- factory-owner-role: ${otherSeat.role} -->`;
    t.pull.body = `${markers}

Refs: issue 3839`;
    if (repo === 'product branch') t.pull.body = markers;
    if (repo === 'factory') {
      t.pull.state = 'closed';
      // Factory PRs name the issue in the product repository, not their own.
      t.factoryPull.state = 'open';
      t.factoryPull.body = `${markers}

Fixes: ${PRODUCT.repo}#3839`;
      record(
        t.paths,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: 'pr:3854',
          state: 'closed',
        }),
        { now },
      );
    }
    const sameRole = 'c67ae972-1111-2222-3333-444444444444';
    t.sessions.push({ ...t.sessions[1], id: sameRole });
    const fields = () => current(t.paths).subjects['issue:3839'].fields;

    t.setTime(firstExpiry);
    expect(t.task('claim', '3839')).toBe(1);
    expect(t.as(otherSeat.role, sameRole, 'claim', '3839')).toBe(1);
    expect(fields().claim_until).toBe(firstExpiry);
    expect(t.as(otherSeat.role, other, 'claim', '3839')).toBe(0);
    expect(fields()).toMatchObject({
      claimed_by: crossRoleClaimant,
      claimed_at: issuedAt,
      claim_until: '2026-12-12T10:00:00Z',
    });
  },
);

test.each([
  'closed PR',
  'unlinked PR',
  'closed issue',
  'blocked issue',
  'another live claim',
])('PR ownership cannot restore a lease with %s', (reason) => {
  const t = fixture();
  const claimant = 'backend-a:edde7e34';
  t.pull.body = t.pull.body.replace(prior, successor);
  if (reason === 'closed PR') t.pull.state = 'closed';
  if (reason === 'unlinked PR') {
    t.pull.head.ref = 'backend-a/issue-3840-draft-runner';
    t.pull.body = t.pull.body.replace('3839', '3840') + '\n\nSee issue 3839.';
  }
  if (reason.endsWith('issue') || reason === 'another live claim') {
    record(
      t.paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:3839',
        ...(reason === 'closed issue' ? { state: 'closed' } : {}),
        ...(reason === 'blocked issue'
          ? { fields: { blocked_label: true } }
          : {}),
      }),
      { now },
    );
  }
  if (reason === 'another live claim') seedCrossRoleClaim(t);

  expect(t.task('claim', '3839')).toBe(1);
  expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
    reason === 'another live claim' ? crossRoleClaimant : undefined,
  );
  expect(t.errors.join('\n')).not.toContain(claimant);
});

test.each(['running', 'idle'])(
  'refuses adoption while the previous session is %s',
  (status) => {
    const t = fixture();
    t.sessions.push({
      ...t.sessions[0],
      id: prior,
      status,
    });

    expect(t.task('adopt', 'pr:3854')).toBe(1);
    expect(t.errors).toContain(
      'refused: pr:3854 still has a live owner session (c67ae972)',
    );
    expect(t.editedBodies).toEqual([]);
    expect(
      current(t.paths).subjects['issue:3839'].fields.claimed_by,
    ).toBeUndefined();
  },
);

test('the lead can reassign an orphaned PR to another live builder role', () => {
  const t = fixture();
  t.sessions.push({ ...t.sessions[0], id: prior, status: 'closed' });
  const original = t.pull.body;

  expect(t.as(otherSeat.role, other, 'adopt', 'pr:3854')).toBe(1);
  expect(t.task('adopt', 'pr:3854', '--to', otherSeat.role)).toBe(1);
  expect(
    t.as('lead', successor, 'adopt', 'pr:3854', '--to', otherSeat.role),
  ).toBe(1);
  expect(t.editedBodies).toEqual([]);

  expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', otherSeat.role)).toBe(
    0,
  );
  expect(t.editedBodies).toEqual([
    original
      .replace(prior, other)
      .replace(
        'factory-owner-role: backend-a',
        'factory-owner-role: frontend-a',
      ),
  ]);
  expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
    'frontend-a:a2eabcd1',
  );
});

test('adoption transfers all referenced open claims and subsequent writes renew them', () => {
  const t = fixture();
  t.pull.body += '\nFixes #3840\nRefs: issue 3841';
  for (const [id, state] of [
    ['3840', 'open'],
    ['3841', 'closed'],
  ]) {
    record(
      t.paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: `issue:${id}`,
        state,
      }),
      { now },
    );
  }
  record(
    t.paths,
    () => ({
      by: 'backend-a:c67ae972',
      op: 'set',
      subject: 'issue:3839',
      fields: {
        claimed_by: 'backend-a:c67ae972',
        claimed_at: '2026-12-12T01:00:00Z',
        claim_until: '2026-12-12T05:00:00Z',
      },
    }),
    { now },
  );

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  const claims = () => current(t.paths).subjects;
  expect(claims()['issue:3840'].fields.claimed_by).toBe('backend-a:edde7e34');
  expect(claims()['issue:3841'].fields.claimed_by).toBeUndefined();

  t.setTime('2026-12-12T05:00:00Z');
  expect(t.task('note', '3854', 'Continuing review')).toBe(0);
  for (const issue of ['3839', '3840'])
    expect(claims()[`issue:${issue}`].fields).toMatchObject({
      claimed_by: 'backend-a:edde7e34',
      claimed_at: issuedAt,
      claim_until: '2026-12-12T09:00:00Z',
    });
});

test('adopt leaves an issue cited in verification unclaimed (issue 4490)', () => {
  const t = fixture();
  t.pull.body +=
    '\n\n## Verification\n\nPassed alongside the existing issue 4246 resize-ordering case.';
  record(
    t.paths,
    () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:4246',
      state: 'open',
    }),
    { now },
  );

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  const { subjects } = current(t.paths);
  expect(subjects['issue:3839'].fields.claimed_by).toBe('backend-a:edde7e34');
  expect(subjects['issue:4246'].fields.claimed_by).toBeUndefined();
});

test('a different live claim prevents changing the PR owner', () => {
  const t = fixture();
  const claimant = 'frontend-a:a2eabcd1';
  record(
    t.paths,
    () => ({
      by: claimant,
      op: 'set',
      subject: 'issue:3839',
      fields: { claimed_by: claimant, claim_until: '2026-12-12T05:00:00Z' },
    }),
    { now },
  );

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(
    `refused: issue:3839 is still claimed by ${claimant}`,
  );
  expect(t.editedBodies).toEqual([]);
  expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
    claimant,
  );
});

test('claims change only after GitHub confirms the edit, including an ambiguous timeout', () => {
  const t = fixture();
  t.failEdit('before-edit');
  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.pull.body).toContain(prior);
  expect(
    current(t.paths).subjects['issue:3839'].fields.claimed_by,
  ).toBeUndefined();

  t.failEdit('after-edit');
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.editedBodies).toHaveLength(2);
  expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
    'backend-a:edde7e34',
  );
});

test('CI and review verdict notices route to the new owner at the same PR head', () => {
  const t = fixture();
  const deliveries: string[] = [];
  const check = (owner: string) =>
    prCheckNotices({
      run: t.runner,
      stateFile: join(t.paths.root, 'deliveries.json'),
      owners: new Set([owner]),
      out: () => {},
      notify: (id) => {
        deliveries.push(id);
        return true;
      },
    });
  expect(check(prior)).toBe(true);
  expect(deliveries).toEqual([prior]);

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(check(successor)).toBe(true);
  expect(deliveries).toEqual([prior, successor]);

  const file = join(t.paths.root, 'review.md');
  writeFileSync(file, 'Reviewed on this head.');
  expect(
    postVerdict(
      [
        `${PRODUCT_REPO}#3854`,
        '--as',
        'g5',
        'APPROVE',
        '--body-file',
        file,
        '--head',
        t.pull.head.sha,
      ],
      {
        run: t.runner,
        roster: {
          lead,
          [seat.key]: successor,
          [REVIEW_ROLES.g5.role]: reviewer,
        },
        env: { PASEO_AGENT_ID: reviewer },
        out: () => {},
        err: (line) => t.errors.push(line),
      },
    ),
  ).toBe(0);
  expect(t.deliveredVerdicts).toEqual([successor]);
});

// Issue 4337: #4192, #4206 and #4284 each stuck on a missing or stale marker.
const claimed = () => ({
  claimed_by: 'backend-a:edde7e34',
  claim_until: '2026-12-12T06:00:00Z',
});

/** The roster with the builder seat's model cell naming its task, as roster.ts writes it. */
function rosterTask(
  t: Fixture,
  role: typeof seat,
  id: string,
  issue: number,
  from = id,
) {
  const path = rosterPath(t.paths.root);
  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace(
      new RegExp(`\\| ${role.row} \\| ${from}[^\\n]*`),
      `| ${role.row} | ${id} | Claude Sonnet 5.5 (task #${issue}) |`,
    ),
  );
}

test('a builder adopts its own slot PR that has no owner markers at all (the #4284 shape)', () => {
  const t = fixture();
  t.pull.body = 'Refs: issue 3839';

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nRefs: issue 3839`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
    claimed(),
  );
  expect(t.task('wait', 'pr:3854')).toBe(0);
});

test('a builder adds only the marker that is missing', () => {
  const t = fixture();
  t.pull.body = t.pull.body.replace(`<!-- factory-owner: ${prior} -->\n`, '');

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n\n<!-- factory-owner-role: ${seat.role} -->\n\nRefs: issue 3839`,
  );
});

test('a builder takes back its slot PR whose markers name another slot and a closed session (the #4206 shape)', () => {
  const t = fixture();
  t.pull.body = t.pull.body
    .replace(prior, other)
    .replace(
      `factory-owner-role: ${seat.role}`,
      `factory-owner-role: ${otherSeat.role}`,
    );
  t.sessions.find(({ id }) => id === other)!.status = 'closed';

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
  expect(t.pull.body).toContain(`<!-- factory-owner-role: ${seat.role} -->`);
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
    claimed(),
  );
});

test("a builder takes another slot's PR only when the roster gives it that task", () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = t.pull.body
    .replace(prior, other)
    .replace(
      `factory-owner-role: ${seat.role}`,
      `factory-owner-role: ${otherSeat.role}`,
    );
  t.sessions.find(({ id }) => id === other)!.status = 'closed';

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(`refused: pr:3854 belongs to ${otherSeat.role}`);
  rosterTask(t, seat, successor, 3840);
  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.editedBodies).toEqual([]);

  rosterTask(t, seat, successor, 3839);
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
  expect(t.pull.body).toContain(`<!-- factory-owner-role: ${seat.role} -->`);
});

test('a builder never takes a PR without markers that is neither its slot nor its roster task', () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(
    `refused: pr:3854 has no owner marker and is neither on a ${seat.role} branch nor the roster's task for ${seat.role}`,
  );
  expect(t.editedBodies).toEqual([]);
  expect(
    current(t.paths).subjects['issue:3839'].fields.claimed_by,
  ).toBeUndefined();
});

test("the builder that holds the live claim takes another slot's PR that has no session marker (the #4334 shape)", () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  // Neither its branch nor its roster task: refused until it holds the claim.
  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.editedBodies).toEqual([]);

  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nRefs: issue 3839`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
    claimed(),
  );
});

test('a role marker with no session marker does not keep the claim holder from the PR', () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = `<!-- factory-owner-role: ${otherSeat.role} -->\n\nRefs: issue 3839`;
  expect(t.task('claim', '3839')).toBe(0);

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
  expect(t.pull.body).toContain(`<!-- factory-owner-role: ${seat.role} -->`);
});

// G6 (issue 4400): the claim holder's entitlement is for a builder's open work only.
test.each<{ name: string; change: (t: Fixture) => void }>([
  {
    name: "the lead's branch",
    change: (t) => {
      t.pull.head.ref = 'lead/issue-3839-hotfix';
    },
  },
  {
    name: 'a train branch',
    change: (t) => {
      t.pull.head.ref = 'train/42';
    },
  },
  {
    name: 'a PR on hold',
    change: (t) => {
      (t.pull as { labels?: { name: string }[] }).labels = [{ name: 'hold' }];
    },
  },
  {
    name: 'a queued PR',
    change: (t) => {
      (t.pull as { labels?: { name: string }[] }).labels = [{ name: 'queued' }];
    },
  },
  {
    name: 'a PR the collector shows in a train',
    change: (t) => {
      record(
        t.paths,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: 'pr:3854',
          fields: { train: 'q5' },
        }),
        { now },
      );
    },
  },
  {
    name: 'a PR the collector shows in the queue',
    change: (t) => {
      record(
        t.paths,
        () => ({
          by: 'collector:slots',
          op: 'set',
          subject: 'pr:3854',
          state: 'queued',
        }),
        { now },
      );
    },
  },
])('the claim holder cannot take $name', ({ change }) => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  expect(t.task('claim', '3839')).toBe(0);
  change(t);

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors.join('\n')).toContain('pr:3854 has no owner marker');
  expect(t.editedBodies).toEqual([]);
});

test('the claim holder still cannot take a PR that names another slot and a session', () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = t.pull.body
    .replace(prior, other)
    .replace(
      `factory-owner-role: ${seat.role}`,
      `factory-owner-role: ${otherSeat.role}`,
    );
  t.sessions.find(({ id }) => id === other)!.status = 'closed';
  record(
    t.paths,
    () => ({
      by: seat.role,
      op: 'set',
      subject: 'issue:3839',
      fields: {
        claimed_by: 'backend-a:edde7e34',
        claim_until: '2026-12-12T06:00:00Z',
      },
    }),
    { now },
  );

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(`refused: pr:3854 belongs to ${otherSeat.role}`);
  expect(t.editedBodies).toEqual([]);
});

test('a live owner session still blocks a builder, whatever its markers say', () => {
  const t = fixture();
  t.pull.body = t.pull.body
    .replace(prior, other)
    .replace(
      `factory-owner-role: ${seat.role}`,
      `factory-owner-role: ${otherSeat.role}`,
    );

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(
    'refused: pr:3854 still has a live owner session (a2eabcd1)',
  );
  expect(t.editedBodies).toEqual([]);
});

test.each([
  ['the full ID', other],
  ['its first eight characters', other.slice(0, 8)],
])(
  'the lead moves a PR with no markers to a named session by %s',
  (_name, id) => {
    const t = fixture();
    t.pull.body = 'Refs: issue 3839';

    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--for', id)).toBe(0);
    expect(t.pull.body).toBe(
      `<!-- factory-owner: ${other} -->\n<!-- factory-owner-role: ${otherSeat.role} -->\n\nRefs: issue 3839`,
    );
    expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
      'frontend-a:a2eabcd1',
    );
  },
);

test.each<{
  name: string;
  args: string[];
  as?: [string, string];
  reason: string;
}>([
  {
    name: 'a prefix that is too short',
    args: ['--for', other.slice(0, 4)],
    reason:
      'refused: use adopt as the builder, or as the lead with --to <builder-role> or --for <session>',
  },
  {
    name: 'both --to and --for',
    args: ['--for', other, '--to', otherSeat.role],
    reason: 'refused: use --to or --for, not both',
  },
  {
    name: 'a builder using --for',
    args: ['--for', successor],
    as: [seat.role, successor],
    reason:
      'refused: use adopt as the builder, or as the lead with --to <builder-role> or --for <session>',
  },
])('refuses $name', ({ args, as, reason }) => {
  const t = fixture();
  const [role, id] = as ?? ['lead', lead];
  expect(t.as(role, id, 'adopt', 'pr:3854', ...args)).toBe(1);
  expect(t.errors).toContain(reason);
  expect(t.editedBodies).toEqual([]);
});

const successor2 = '5e5e5e5e-86de-405e-8844-783d46fb135e';

test("a roster rewritten while the PR is read cannot give the old session the new one's task", () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  // Recycle replaces the seat's session, now on the task, while adopt reads GitHub.
  t.hooks.onPullRead = () => rosterTask(t, seat, successor2, 3839, successor);

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.editedBodies).toEqual([]);
  expect(
    current(t.paths).subjects['issue:3839'].fields.claimed_by,
  ).toBeUndefined();
});

test('--for names the session read inside the lock, so a recycle in between cannot redirect it', () => {
  const t = fixture();
  t.pull.body = 'Refs: issue 3839';
  t.hooks.onPullRead = () => rosterTask(t, seat, successor2, 3839, successor);

  // The roster was read once before the swap: the named session still owns the adoption.
  expect(t.as('lead', lead, 'adopt', 'pr:3854', '--for', successor)).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
  expect(t.pull.body).not.toContain(successor2);
});

test('--for refuses a session that the roster no longer holds', () => {
  const t = fixture();
  expect(t.as('lead', lead, 'adopt', 'pr:3854', '--for', successor2)).toBe(1);
  expect(t.errors).toContain(
    `refused: no builder seat in the roster has the session ${successor2}`,
  );
  expect(t.editedBodies).toEqual([]);
});

test('a malformed or duplicated roster refuses adoption instead of reading a task from it', () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  rosterTask(t, seat, successor, 3839);
  const path = rosterPath(t.paths.root);
  writeFileSync(
    path,
    `${readFileSync(path, 'utf8')}| ${seat.row} | ${successor2} | Claude Sonnet 5.5 (task #3839) |\n`,
  );

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(
    'refused: adoption requires the current roster session',
  );
  expect(t.editedBodies).toEqual([]);
});

// Issue 4977: a session that left its pull request open was archived, and
// the next session of the slot takes the pull request over itself.
describe('an open pull request whose owner session is archived (issue 4977)', () => {
  const claimAs = (t: Fixture) => {
    const out: string[] = [];
    const code = run(['claim', '3839'], {
      env: { FACTORY_AGENT_ROLE: seat.role, PASEO_AGENT_ID: successor },
      out: (line) => out.push(line),
      err: (line) => t.errors.push(line),
      paths: t.paths,
      now,
      runner: t.runner,
    });
    return { code, out: out.join('\n') };
  };
  /**
   * The factory PR of the slot, its marker naming the prior session. The fold
   * holds no open product PR for the issue, so the task runner offers it to a
   * fresh session, as it did issues 4856, 4868, 4890 and 4913, each with the
   * lapsed claim of the session that left it.
   */
  const factoryLeft = (t: Fixture) => {
    record(
      t.paths,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3854',
        state: 'closed',
      }),
      { now },
    );
    record(
      t.paths,
      () => ({
        by: 'backend-a:c67ae972',
        op: 'set',
        subject: 'issue:3839',
        fields: {
          claimed_by: 'backend-a:c67ae972',
          claimed_at: '2026-12-11T20:00:00Z',
          claim_until: '2026-12-12T00:00:00Z',
        },
      }),
      { now },
    );
    t.pull.state = 'closed';
    t.factoryPull.state = 'open';
    t.factoryPull.head.ref = 'backend-a/issue-3839-20261217-0800';
    t.factoryPull.body = `<!-- factory-owner: ${prior} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nPart of ${PRODUCT.repo} issue 3839.`;
  };
  const listPrior = (t: Fixture, status: string) =>
    t.sessions.push({
      id: prior,
      status,
      labels: {
        team: TASK_PROJECT.team,
        role: seat.role,
        [TASK_LABEL]: '3839',
      },
    });

  test('claim takes the issue of a product PR whose owner is archived and names the PR to adopt; adopt moves the marker and the claim', () => {
    const t = fixture();
    const claim = claimAs(t);
    expect(claim.code).toBe(0);
    expect(claim.out).toContain('issue:3839: claimed until ');
    expect(claim.out).toContain(
      'pr:3854 names an archived session as its owner: run `crewmill-task adopt pr:3854` now',
    );
    expect(t.editedBodies).toEqual([]);
    expect(t.task('adopt', 'pr:3854')).toBe(0);
    expect(t.pull.body).toBe(
      `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nRefs: issue 3839`,
    );
    expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
      claimed(),
    );
  });

  test('the same for a factory PR', () => {
    const t = fixture();
    factoryLeft(t);
    const claim = claimAs(t);
    expect(claim.code).toBe(0);
    expect(claim.out).toContain(
      'factory-pr:162 names an archived session as its owner: run `crewmill-task adopt factory-pr:162` now',
    );
    expect(t.task('adopt', 'factory-pr:162')).toBe(0);
    expect(t.factoryPull.body).toBe(
      `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nPart of ${PRODUCT.repo} issue 3839.`,
    );
    expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
      claimed(),
    );
    expect(t.pull.body).toContain(`factory-owner: ${prior}`);
  });

  // A closed session is still listed, and recycle may revive it for its pull
  // request's activity: the claim leaves it its pull request (G5 on #256).
  test.each([
    ['product', false],
    ['factory', true],
  ])(
    'a %s PR whose owner Paseo lists closed keeps its issue',
    (_kind, factory) => {
      const t = fixture();
      if (factory) factoryLeft(t);
      listPrior(t, 'closed');
      expect(claimAs(t).code).toBe(1);
      expect(t.errors.join('\n')).toMatch(
        factory
          ? /issue:3839 has an open pull request owned by another session/
          : /issue:3839 is not available to claim for backend-a/,
      );
      expect(t.editedBodies).toEqual([]);
      expect(
        current(t.paths).subjects['issue:3839'].fields.claimed_by,
      ).not.toBe(claimed().claimed_by);
    },
  );

  test.each([
    ['product', false],
    ['factory', true],
  ])(
    'a %s PR whose owner Paseo lists live keeps its issue and its marker',
    (_kind, factory) => {
      const t = fixture();
      if (factory) factoryLeft(t);
      listPrior(t, 'idle');
      expect(claimAs(t).code).toBe(1);
      expect(t.errors.join('\n')).toMatch(
        factory
          ? /issue:3839 has an open pull request owned by another session/
          : /issue:3839 is not available to claim for backend-a/,
      );
      const ref = factory ? 'factory-pr:162' : 'pr:3854';
      expect(t.task('adopt', ref)).toBe(1);
      expect(t.errors).toContain(
        `refused: ${ref} still has a live owner session (c67ae972)`,
      );
      expect(t.editedBodies).toEqual([]);
      expect(
        current(t.paths).subjects['issue:3839'].fields.claimed_by,
      ).not.toBe(claimed().claimed_by);
    },
  );

  test('claim refuses what it cannot verify when Paseo cannot be read', () => {
    const t = fixture();
    factoryLeft(t);
    // The claim itself needs no session list; the owner check does.
    const runner = t.runner;
    let lists = 0;
    const failingList: Runner = (command, args, options) =>
      command === 'paseo' && args[0] === 'ls' && ++lists > 1
        ? { code: 1, stdout: '', stderr: 'boom' }
        : runner(command, args, options);
    const out: string[] = [];
    expect(
      run(['claim', '3839'], {
        env: { FACTORY_AGENT_ROLE: seat.role, PASEO_AGENT_ID: successor },
        out: (line) => out.push(line),
        err: (line) => t.errors.push(line),
        paths: t.paths,
        now,
        runner: failingList,
      }),
    ).toBe(1);
    expect(t.errors).toContain(
      'refused: issue:3839 could not verify its open pull requests',
    );
    expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
      'backend-a:c67ae972',
    );
  });
});

// Issue 4890: a builder that holds the live claim on the issue a factory PR
// names takes the PR over (#4483's #235 and #218, #4831's #230).
function factoryOrphan(
  t: Fixture,
  body = `Part of ${PRODUCT.repo} issue 3839.`,
) {
  t.pull.state = 'closed';
  t.factoryPull.state = 'open';
  // No issue in the branch, so the body alone names the issue.
  t.factoryPull.head.ref = `${otherSeat.role}/factory-work`;
  t.factoryPull.body = body;
}

test('the claim holder adopts a factory PR that has no owner markers (the #4483 and #4831 shapes)', () => {
  const t = fixture();
  factoryOrphan(t);
  // Neither its branch nor its roster task: refused until it holds the claim.
  expect(t.task('adopt', 'factory-pr:162')).toBe(1);
  expect(t.errors).toContain(
    `refused: factory-pr:162 has no owner marker and is neither on a ${seat.role} branch nor the roster's task for ${seat.role}`,
  );
  expect(t.editedBodies).toEqual([]);

  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
  expect(t.factoryPull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nPart of ${PRODUCT.repo} issue 3839.`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
    claimed(),
  );
  // Nothing of the product PR changed.
  expect(t.pull.body).toContain(`factory-owner: ${prior}`);
});

test('the claim command lists an unowned factory PR for adoption', () => {
  const t = fixture();
  factoryOrphan(t);
  const out: string[] = [];
  expect(
    run(['claim', '3839'], {
      env: { FACTORY_AGENT_ROLE: seat.role, PASEO_AGENT_ID: successor },
      out: (line) => out.push(line),
      err: (line) => t.errors.push(line),
      paths: t.paths,
      now,
      runner: t.runner,
    }),
  ).toBe(0);
  expect(out.join('\n')).toContain(
    'factory-pr:162 has no owner: run `crewmill-task adopt factory-pr:162` now',
  );
});

test.each([
  ['an issue name', 'Part of issue 3839.'],
  ['a qualified issue name', `Part of ${PRODUCT.repo} issue 3839.`],
  ['a repository-qualified issue name', `Refs: ${PRODUCT.repo}#3839`],
  ['a closing line', `Fixes: ${PRODUCT.repo}#3839`],
  ['a no-task line', 'No-task: Part of issue 3839'],
])('a factory PR names its issue with %s', (_name, line) => {
  const t = fixture();
  factoryOrphan(t, line);
  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
  expect(t.factoryPull.body).toContain(`factory-owner: ${successor}`);
});

test('a factory PR on a builder branch names its issue by the branch', () => {
  const t = fixture();
  factoryOrphan(t, 'No issue line in this body.');
  t.factoryPull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
});

test("a factory PR that names another issue is not the claim holder's", () => {
  const t = fixture();
  factoryOrphan(t, 'Part of issue 3840.');
  t.factoryPull.head.ref = `${otherSeat.role}/issue-3840-other`;
  record(
    t.paths,
    () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:3854',
      state: 'closed',
    }),
    { now },
  );
  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'factory-pr:162')).toBe(1);
  expect(t.errors.join('\n')).toContain('factory-pr:162 has no owner marker');
  expect(t.editedBodies).toEqual([]);
});

test('the PR kind in the reference picks the repository, so pr:162 does not read the factory PR', () => {
  const t = fixture();
  factoryOrphan(t);
  expect(t.task('claim', '3839')).toBe(0);
  // pr:162 is not a product PR (the fixture answers only pr 3854).
  expect(() => t.task('adopt', 'pr:162')).toThrow('unexpected gh');
  expect(t.editedBodies).toEqual([]);
});

test('a builder adopts a factory PR on its own slot branch with no claim', () => {
  const t = fixture();
  factoryOrphan(t);
  t.factoryPull.head.ref = `${seat.role}/issue-3839-20261211-2021`;
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
  expect(t.factoryPull.body).toContain(`factory-owner: ${successor}`);
});

test.each<{ name: string; change: (t: Fixture) => void }>([
  {
    name: 'a fork pull request',
    change: ({ factoryPull }) => {
      factoryPull.head.repo.full_name = 'fork/factory';
    },
  },
  {
    name: 'a closed pull request',
    change: ({ factoryPull }) => {
      factoryPull.state = 'closed';
    },
  },
  {
    name: 'a pull request on another base',
    change: ({ factoryPull }) => {
      factoryPull.base.ref = 'integration';
    },
  },
])(
  'refuses $name as a factory PR before editing it or claiming work',
  ({ change }) => {
    const t = fixture();
    factoryOrphan(t);
    expect(t.task('claim', '3839')).toBe(0);
    change(t);
    expect(t.task('adopt', 'factory-pr:162')).toBe(1);
    expect(t.errors).toContain(
      'refused: factory-pr:162 is not an open pull request from the factory repository',
    );
    expect(t.editedBodies).toEqual([]);
  },
);

test.each<{ name: string; change: (t: Fixture) => void }>([
  {
    name: "the lead's branch",
    change: (t) => {
      t.factoryPull.head.ref = 'lead/issue-3839-hotfix';
    },
  },
  {
    name: 'a PR on hold',
    change: (t) => {
      (t.factoryPull as { labels?: { name: string }[] }).labels = [
        { name: 'hold' },
      ];
    },
  },
])('the claim holder cannot take $name as a factory PR', ({ change }) => {
  const t = fixture();
  factoryOrphan(t);
  expect(t.task('claim', '3839')).toBe(0);
  change(t);
  expect(t.task('adopt', 'factory-pr:162')).toBe(1);
  expect(t.errors.join('\n')).toContain('factory-pr:162 has no owner marker');
  expect(t.editedBodies).toEqual([]);
});

test('a live owner session still blocks adopting a factory PR', () => {
  const t = fixture();
  factoryOrphan(
    t,
    `<!-- factory-owner: ${other} -->\n<!-- factory-owner-role: ${seat.role} -->\n\nPart of issue 3839.`,
  );
  expect(t.task('adopt', 'factory-pr:162')).toBe(1);
  expect(t.errors).toContain(
    `refused: factory-pr:162 still has a live owner session (${other.slice(0, 8)})`,
  );
  expect(t.editedBodies).toEqual([]);
  expect(t.factoryPull.body).toContain(`factory-owner: ${other}`);
});

test('a factory PR with a marker of another slot blocks a builder that has neither its branch nor its task', () => {
  const t = fixture();
  factoryOrphan(
    t,
    `<!-- factory-owner: ${other} -->\n<!-- factory-owner-role: ${otherSeat.role} -->\n\nPart of issue 3839.`,
  );
  expect(t.task('adopt', 'factory-pr:162')).toBe(1);
  expect(t.errors).toContain(
    `refused: factory-pr:162 belongs to ${otherSeat.role}`,
  );
  expect(t.editedBodies).toEqual([]);
});

// G5 (issue 4890): a factory PR linked to an issue only by its branch or a
// `Part of` line now holds that issue for `claim`, as a product PR does.
test('claim refuses an issue whose factory PR is linked only by its branch and marked for another slot', () => {
  const t = fixture();
  factoryOrphan(
    t,
    `<!-- factory-owner: ${other} -->\n<!-- factory-owner-role: ${otherSeat.role} -->\n\nNo issue line in this body.`,
  );
  t.factoryPull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  record(
    t.paths,
    () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:3854',
      state: 'closed',
    }),
    { now },
  );
  // An expired claim is what makes `claim` read the open pull requests.
  seedCrossRoleClaim(t);
  t.setTime('2026-12-12T07:00:00Z');
  expect(t.task('claim', '3839')).toBe(1);
  expect(t.errors.join('\n')).toContain(
    'open pull request owned by another session',
  );
  expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
    crossRoleClaimant,
  );
});

test('the lead reassigns a factory PR to a live builder', () => {
  const t = fixture();
  factoryOrphan(t);
  expect(t.as('lead', lead, 'adopt', 'factory-pr:162', '--to', seat.role)).toBe(
    0,
  );
  expect(t.factoryPull.body).toContain(`factory-owner: ${successor}`);
});

test('adopt names both reference kinds in its usage error', () => {
  const t = fixture();
  expect(t.task('adopt', 'issue:3839')).toBe(2);
  expect(t.errors).toContain(
    'crewmill-task: adopt takes <pr:N|factory-pr:N> [--to <role> | --for <session>]',
  );
});

test('a review verdict on an adopted factory PR reaches the new owner', () => {
  const t = fixture();
  factoryOrphan(t);
  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
  const file = join(t.paths.root, 'review.md');
  writeFileSync(file, 'Reviewed on this head.');
  const post = () =>
    postVerdict(
      [
        `${FACTORY.repo}#162`,
        '--as',
        'g5',
        'APPROVE',
        '--body-file',
        file,
        '--head',
        t.factoryPull.head.sha,
      ],
      {
        run: t.runner,
        roster: {
          lead,
          [seat.key]: successor,
          [REVIEW_ROLES.g5.role]: reviewer,
        },
        env: { PASEO_AGENT_ID: reviewer },
        out: () => {},
        err: (line) => t.errors.push(line),
      },
    );
  expect(post()).toBe(0);
  expect(t.errors).toEqual([]);
  expect(t.deliveredVerdicts).toEqual([successor]);
});

// G6 (issue 4890): the roster task names an issue, which the lead's pull
// request or one on hold can name as well; it entitles builder work only.
test.each<{
  name: string;
  kind: 'pr' | 'factory-pr';
  ref: string;
  hold: boolean;
}>([
  {
    name: "the lead's branch",
    kind: 'factory-pr',
    ref: 'lead/factory-hotfix',
    hold: false,
  },
  {
    name: 'a PR on hold',
    kind: 'factory-pr',
    ref: `${otherSeat.role}/hotfix`,
    hold: true,
  },
  {
    name: "the lead's branch",
    kind: 'pr',
    ref: 'lead/factory-hotfix',
    hold: false,
  },
  {
    name: 'a PR on hold',
    kind: 'pr',
    ref: `${otherSeat.role}/hotfix`,
    hold: true,
  },
])(
  'the roster task does not entitle a builder to $kind on $name',
  ({ kind, ref, hold }) => {
    const t = fixture();
    const target = kind === 'pr' ? t.pull : t.factoryPull;
    if (kind === 'factory-pr') factoryOrphan(t, `Refs: ${PRODUCT.repo}#3839`);
    else target.body = 'Refs: issue 3839';
    target.head.ref = ref;
    if (hold)
      (target as { labels?: { name: string }[] }).labels = [{ name: 'hold' }];
    rosterTask(t, seat, successor, 3839);

    expect(t.task('adopt', `${kind}:${kind === 'pr' ? 3854 : 162}`)).toBe(1);
    expect(t.errors.join('\n')).toContain('has no owner marker');
    expect(t.editedBodies).toEqual([]);
  },
);

test('the roster task still entitles a builder to a factory PR on another builder slot', () => {
  const t = fixture();
  factoryOrphan(t, `Refs: ${PRODUCT.repo}#3839`);
  rosterTask(t, seat, successor, 3839);
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
  expect(t.factoryPull.body).toContain(`factory-owner: ${successor}`);
});

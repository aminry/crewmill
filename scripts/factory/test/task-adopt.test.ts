import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import {
  readOwnerMarkers,
  withOwnerMarkers,
  withoutOwnerMarkers,
} from '../pr-owner-markers.ts';
import {
  BUILDER_SEATS,
  FACTORY,
  PRODUCT,
  PRODUCT_REPO,
  PROJECT,
  REVIEW_ROLES,
  TASK_PROJECT,
  projectMarkerValue,
} from '../project.ts';
import type { Runner } from '../runner.ts';
import { rosterPath } from '../seat-state.ts';
import { current, record } from '../state.ts';
import { adoptRequest, unownedPullsOf } from '../claims.ts';
import { run } from '../task-main.ts';
import { adoptPull } from '../task-adopt.ts';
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
    labels: [] as { name: string }[],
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
  const calls: [string, string[]][] = [];
  const runner: Runner = (command, args, options) => {
    calls.push([command, args]);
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
    calls,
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

/** The linked issue is another role's, so only a claim, a branch or a roster task entitles the builder. */
function otherRoleIssue(t: Fixture) {
  record(
    t.paths,
    () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:3839',
      state: 'open',
      fields: { task_role: otherSeat.label },
    }),
    { now },
  );
}

function revive(t: Fixture, expectedClaim?: string) {
  return adoptPull({
    paths: t.paths,
    now,
    run: t.runner,
    actor: successor,
    by: `${seat.role}:${successor.slice(0, 8)}`,
    pr: String(t.pull.number),
    expectedOwner: prior,
    expectedClaim,
    out: () => {},
    err: (line) => t.errors.push(line),
  });
}

test('automatic revival transfers markers without claiming a secondary blocked issue or renewing the transferred claim', () => {
  const t = fixture();
  const target = `${seat.role}:${successor.slice(0, 8)}`;
  expect(
    record(
      t.paths,
      () => ({
        by: target,
        op: 'set',
        subject: 'issue:3839',
        fields: {
          claimed_by: target,
          claimed_at: issuedAt,
          claim_until: '2026-12-12T05:00:00Z',
        },
      }),
      { now },
    ).written,
  ).toBe(true);
  expect(
    record(
      t.paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:3840',
        state: 'open',
        fields: { blocked_label: true },
      }),
      { now },
    ).written,
  ).toBe(true);
  t.pull.body += '\nRefs: issue 3840';
  const before = current(t.paths).subjects;
  expect(revive(t, 'issue:3839')).toBe(0);
  expect(readOwnerMarkers(t.pull.body).owner).toBe(successor);
  expect(current(t.paths).subjects['issue:3839']).toEqual(before['issue:3839']);
  expect(current(t.paths).subjects['issue:3840']).toEqual(before['issue:3840']);
});

test('automatic revival cannot restore a claim that was never handed over', () => {
  const t = fixture();
  const original = t.pull.body;
  expect(revive(t, 'issue:3839')).toBe(1);
  expect(t.pull.body).toBe(original);
  expect(t.editedBodies).toEqual([]);
  expect(
    current(t.paths).subjects['issue:3839']?.fields.claimed_by,
  ).toBeUndefined();
});

test('automatic owner transfer consumes a recorded factory PR recovery without renewing its claim', () => {
  const t = fixture();
  const target = `${seat.role}:${successor.slice(0, 8)}`;
  t.factoryPull.state = 'open';
  t.factoryPull.body += `\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`;
  expect(
    record(
      t.paths,
      () => ({
        by: target,
        op: 'set',
        subject: 'issue:3839',
        fields: {
          claimed_by: target,
          claimed_at: issuedAt,
          claim_until: '2026-12-12T05:00:00Z',
        },
      }),
      { now },
    ).written,
  ).toBe(true);
  expect(
    record(
      t.paths,
      () => ({
        by: 'collector:recycle',
        op: 'set',
        subject: 'issue:3839',
        fields: {
          pr_recovery: {
            repo: FACTORY.repo,
            number: 162,
            head: t.factoryPull.head.sha,
            owner: prior,
            notice: { kind: 'dequeue' },
          },
        },
      }),
      { now },
    ).written,
  ).toBe(true);
  expect(
    adoptPull({
      paths: t.paths,
      now,
      run: t.runner,
      actor: successor,
      by: target,
      pr: '162',
      factory: true,
      expectedOwner: prior,
      expectedClaim: 'issue:3839',
      out: () => {},
      err: () => {},
    }),
  ).toBe(0);
  const issue = current(t.paths).subjects['issue:3839']!;
  expect(issue.fields.claimed_by).toBe(target);
  expect(issue.fields.claim_until).toBe('2026-12-12T05:00:00Z');
  expect(issue.fields.pr_recovery).toBeUndefined();
});

test('automatic revival protects the claim of an unloaded unarchived linked builder', () => {
  const t = fixture();
  t.sessions.find(({ id }) => id === other)!.status = 'closed';
  const holder = `${otherSeat.role}:${other.slice(0, 8)}`;
  expect(
    record(
      t.paths,
      () => ({
        by: holder,
        op: 'set',
        subject: 'issue:3839',
        fields: {
          claimed_by: holder,
          claimed_at: issuedAt,
          claim_until: '2026-12-12T05:00:00Z',
        },
      }),
      { now },
    ).written,
  ).toBe(true);
  expect(revive(t)).toBe(1);
  expect(t.editedBodies).toEqual([]);
  expect(current(t.paths).subjects['issue:3839']?.fields.claimed_by).toBe(
    holder,
  );
});

test('automatic revival refuses a predecessor that is still listed but unloaded', () => {
  const t = fixture();
  t.sessions.push({
    id: prior,
    status: 'closed',
    labels: { team: TASK_PROJECT.team, role: seat.role, [TASK_LABEL]: '3839' },
  });
  expect(revive(t)).toBe(1);
  expect(t.editedBodies).toEqual([]);
});

test('automatic revival accepts a leftover claim of the exact archived predecessor without changing it', () => {
  const t = fixture();
  const oldWriter = `${seat.role}:${prior.slice(0, 8)}`;
  expect(
    record(
      t.paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:3840',
        state: 'open',
      }),
      { now },
    ).written,
  ).toBe(true);
  expect(
    record(
      t.paths,
      () => ({
        by: oldWriter,
        op: 'set',
        subject: 'issue:3840',
        fields: {
          claimed_by: oldWriter,
          claimed_at: issuedAt,
          claim_until: '2026-12-12T05:00:00Z',
        },
      }),
      { now },
    ).written,
  ).toBe(true);
  t.pull.body += '\nRefs: issue 3840';
  const before = current(t.paths).subjects['issue:3840'];
  expect(revive(t)).toBe(0);
  expect(readOwnerMarkers(t.pull.body).owner).toBe(successor);
  expect(current(t.paths).subjects['issue:3840']).toEqual(before);
});

test('automatic revival respects the custom hold label when the factory is also the product repository', () => {
  const previous = { repo: FACTORY.repo, holdLabel: FACTORY.holdLabel };
  try {
    FACTORY.repo = PRODUCT.repo;
    FACTORY.holdLabel = 'factory-hold';
    const t = fixture();
    t.pull.labels = [{ name: FACTORY.holdLabel }];
    expect(revive(t)).toBe(1);
    expect(t.editedBodies).toEqual([]);
  } finally {
    Object.assign(FACTORY, previous);
  }
});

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
    'refused: pr:3854 needs a valid builder owner, role and project marker',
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
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject({
    claimed_by: 'backend-a:edde7e34',
    claimed_at: '2026-12-12T02:00:00Z',
    claim_until: '2026-12-12T06:00:00Z',
  });
});

test('a builder whose parent label was cleared to empty adopts as a top-level builder', () => {
  // Paseo cannot remove a label, so a builder started with a parent by
  // mistake has it set to the empty string, which means no parent.
  const t = fixture();
  const target = t.sessions.find(({ id }) => id === successor)!;
  target.labels = { ...target.labels, 'paseo.parent-agent-id': '' };
  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
});

test('adoption refuses competing session markers', () => {
  const t = fixture();
  t.pull.body += `\n<!-- factory-owner: ${other} -->`;
  expectAdoptionRefused(
    t,
    'refused: pr:3854 needs a valid builder owner, role and project marker',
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
        '<!-- factory-owner-role: backend-a -->',
        `<!-- factory-owner-role: frontend-a -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
      ),
  ]);
  expect(current(t.paths).subjects['issue:3839'].fields.claimed_by).toBe(
    'frontend-a:a2eabcd1',
  );
});

describe('the lead names a slot with no live session', () => {
  const freeSeat = BUILDER_SEATS.find(({ role }) => role === 'backend-b')!;
  /** The collector's view of a builder PR whose owner markers were cleared. */
  const nobodys = (t: Fixture) => {
    t.pull.body = 'Refs: issue 3839';
    record(
      t.paths,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3854',
        state: 'draft',
        fields: { owner: null },
      }),
      { now },
    );
  };

  test('asks the task runner to start that slot on the issue to adopt the PR, and changes nothing on GitHub', () => {
    const t = fixture();
    nobodys(t);
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', freeSeat.role)).toBe(
      0,
    );
    expect(t.errors).toEqual([]);
    expect(t.editedBodies).toEqual([]);
    const issue = current(t.paths).subjects['issue:3839'];
    expect(issue.fields.adopt_request).toEqual({
      pr: 3854,
      slot: freeSeat.role,
      at: issuedAt,
    });
    expect(issue.fields.claimed_by).toBeUndefined();
    expect(adoptRequest(current(t.paths), issue, now())).toEqual({
      pr: 3854,
      slot: freeSeat.role,
    });
    // Stale after two hours, and spent once a session owns the pull request.
    expect(
      adoptRequest(
        current(t.paths),
        issue,
        new Date(Date.parse(issuedAt) + 2 * 3_600_000),
      ),
    ).toBeUndefined();
    // Written more than a minute ahead of the clock: not trusted.
    expect(
      adoptRequest(
        current(t.paths),
        issue,
        new Date(Date.parse(issuedAt) - 2 * 60_000),
      ),
    ).toBeUndefined();
    record(
      t.paths,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3854',
        fields: { owner: successor },
      }),
      { now },
    );
    expect(
      adoptRequest(
        current(t.paths),
        current(t.paths).subjects['issue:3839'],
        now(),
      ),
    ).toBeUndefined();
  });

  test("takes a PR whose project marker is this project's opaque form, and refuses another project's", () => {
    const t = fixture();
    nobodys(t);
    t.pull.body = `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`;
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', freeSeat.role)).toBe(
      0,
    );
    expect(
      current(t.paths).subjects['issue:3839'].fields.adopt_request,
    ).toEqual({ pr: 3854, slot: freeSeat.role, at: issuedAt });

    const other = fixture();
    nobodys(other);
    other.pull.body = `<!-- factory-owner-project: ${projectMarkerValue('blog')} -->\n\nRefs: issue 3839`;
    expect(
      other.as('lead', lead, 'adopt', 'pr:3854', '--to', freeSeat.role),
    ).toBe(1);
    expect(other.errors.at(-1)).toContain('pr:3854 belongs to another project');
    expect(
      current(other.paths).subjects['issue:3839'].fields.adopt_request,
    ).toBeUndefined();
  });

  test('refuses a slot that cannot start the issue: a second slot without its first session, or one the issue is not offered to', () => {
    const t = fixture();
    nobodys(t);
    const second = BUILDER_SEATS.find(
      ({ role }) => role === `${freeSeat.role}-2`,
    )!;
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', second.role)).toBe(1);
    expect(t.errors.at(-1)).toContain(
      `starts only beside a live ${freeSeat.role} session`,
    );
    record(
      t.paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: 'issue:3839',
        fields: { waiting_for_issues: ['3000'] },
      }),
      { now },
    );
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', freeSeat.role)).toBe(
      1,
    );
    expect(t.errors.at(-1)).toContain(
      `${freeSeat.role} cannot start issue:3839 now`,
    );
    expect(
      current(t.paths).subjects['issue:3839'].fields.adopt_request,
    ).toBeUndefined();
  });

  test('refuses while the PR has an owner marker the collector sees, or its issue is claimed', () => {
    const t = fixture();
    // The fixture's PR names the closed prior owner: not nobody's yet.
    t.sessions.push({ ...t.sessions[0], id: prior, status: 'closed' });
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', freeSeat.role)).toBe(
      1,
    );
    nobodys(t);
    expect(t.task('claim', '3839')).toBe(0);
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', freeSeat.role)).toBe(
      1,
    );
    expect(t.errors.at(-1)).toContain('issue:3839 is claimed by');
    expect(
      current(t.paths).subjects['issue:3839'].fields.adopt_request,
    ).toBeUndefined();
  });

  test('only the lead may write the request', () => {
    const t = fixture();
    nobodys(t);
    record(
      t.paths,
      () => ({
        by: `${seat.role}:${successor.slice(0, 8)}`,
        op: 'set',
        subject: 'issue:3839',
        fields: {
          adopt_request: { pr: 3854, slot: seat.role, at: issuedAt },
        },
      }),
      { now },
    );
    expect(
      current(t.paths).subjects['issue:3839'].fields.adopt_request,
    ).toBeUndefined();
  });

  test('a slot with a live session still takes the PR at once, markers and claim', () => {
    const t = fixture();
    nobodys(t);
    expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', seat.role)).toBe(0);
    expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
    expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject({
      claimed_by: `${seat.role}:${successor.slice(0, 8)}`,
    });
    expect(
      current(t.paths).subjects['issue:3839'].fields.adopt_request,
    ).toBeUndefined();
  });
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

test.each([
  'ready',
  'revived',
  'queued',
  'moved',
  'revived-during-write',
  'desk-held',
] as const)(
  'adoption of recorded ownerless work checks the predecessor and current head again (%s)',
  (scenario) => {
    const t = fixture();
    const recovery = {
      repo: PRODUCT_REPO,
      number: t.pull.number,
      head: t.pull.head.sha,
      owner: prior,
      notice: { kind: 'dequeue' },
    };
    for (const subject of ['pr:3854', 'issue:3839'])
      record(
        t.paths,
        () => ({
          by: 'collector:recycle',
          op: 'set',
          subject,
          fields: { pr_recovery: recovery },
          ...(subject === 'pr:3854' ? { sha: t.pull.head.sha } : {}),
        }),
        { now },
      );
    // The archive cleanup may already have removed the marker before adoption.
    t.pull.body = withoutOwnerMarkers(t.pull.body);
    const revive = () =>
      t.sessions.push({
        id: prior,
        status: 'running',
        labels: {
          team: TASK_PROJECT.team,
          role: seat.role,
          [TASK_LABEL]: '3839',
        },
      });
    if (scenario === 'revived') revive();
    if (scenario === 'queued') t.pull.labels = [{ name: 'queued' }];
    if (scenario === 'moved') t.pull.head.sha = 'b'.repeat(40);
    if (scenario === 'desk-held')
      expect(
        record(
          t.paths,
          () => ({
            by: 'collector:desk-issues',
            op: 'set',
            subject: 'issue:3839',
            fields: { desk_handoff: 'Waiting on the desk' },
          }),
          { now },
        ).written,
      ).toBe(true);
    if (scenario === 'revived-during-write') {
      let reads = 0;
      t.hooks.onPullRead = () => {
        if (++reads === 2) revive();
      };
    }
    expect(t.task('adopt', 'pr:3854')).toBe(scenario === 'ready' ? 0 : 1);
    const state = current(t.paths);
    if (scenario !== 'ready') {
      expect(t.editedBodies).toEqual([]);
      expect(state.subjects['issue:3839']!.fields.claimed_by).toBeUndefined();
    } else {
      expect(state.subjects['issue:3839']!.fields.claimed_by).toBe(
        `${seat.role}:${successor.slice(0, 8)}`,
      );
      expect(state.subjects['issue:3839']!.fields.pr_recovery).toBeUndefined();
      expect(state.subjects['pr:3854']!.fields.pr_recovery).toBeUndefined();
    }
  },
);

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
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
    claimed(),
  );
  expect(t.task('wait', 'pr:3854')).toBe(0);
});

test("a builder never adopts another project's PR on its own slot branch (issue 342)", () => {
  const t = fixture();
  t.pull.body = `<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: blog -->\n\nRefs: issue 3839`;

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors.join('\n')).toContain('pr:3854 belongs to another project');
  expect(t.as('lead', lead, 'adopt', 'pr:3854', '--to', seat.role)).toBe(1);
  expect(t.editedBodies).toEqual([]);
  // Nor in the opaque form a stamp now writes.
  t.pull.body = t.pull.body.replace(
    'project: blog',
    `project: ${projectMarkerValue('blog')}`,
  );
  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.editedBodies).toEqual([]);

  // An open pull request stamped before the switch names this project in the
  // old form: it is still this project's, and its stamp moves to the new form.
  t.pull.body = t.pull.body.replace(
    `project: ${projectMarkerValue('blog')}`,
    `project: ${PROJECT.team}`,
  );
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(readOwnerMarkers(t.pull.body)).toEqual({
    owner: successor,
    role: seat.role,
    project: projectMarkerValue(PROJECT.team),
    malformed: false,
  });
});

test('a builder adds only the marker that is missing', () => {
  const t = fixture();
  t.pull.body = t.pull.body.replace(`<!-- factory-owner: ${prior} -->\n`, '');

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner: ${successor} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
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
  otherRoleIssue(t);

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.errors).toContain(
    `refused: pr:3854 has no owner marker and is neither on a ${seat.role} branch nor the roster's task for ${seat.role}`,
  );
  expect(t.editedBodies).toEqual([]);
  expect(
    current(t.paths).subjects['issue:3839'].fields.claimed_by,
  ).toBeUndefined();
});

test("a builder adopts nobody's PR for an unclaimed issue of its own role without claiming first, and claims the issue", () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  record(
    t.paths,
    () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:3854',
      state: 'draft',
      fields: { owner: null, branch: t.pull.head.ref },
    }),
    { now },
  );

  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
  );
  expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
    claimed(),
  );
});

describe("a builder does not adopt nobody's PR of its role for an issue claim would refuse it", () => {
  const cases: [string, (t: Fixture) => void][] = [
    [
      'blocked',
      (t) =>
        record(
          t.paths,
          () => ({
            by: 'collector:backlog',
            op: 'set',
            subject: 'issue:3839',
            fields: { blocked_label: true },
          }),
          { now },
        ),
    ],
    [
      'waiting for another issue',
      (t) =>
        record(
          t.paths,
          () => ({
            by: 'collector:backlog',
            op: 'set',
            subject: 'issue:3839',
            fields: { waiting_for_issues: ['3000'] },
          }),
          { now },
        ),
    ],
    [
      'held by an open decision on the PR',
      (t) =>
        record(
          t.paths,
          () => ({
            by: `lead:${lead.slice(0, 8)}`,
            op: 'ask',
            subject: 'ask:park-it',
            links: ['pr:3854'],
            fields: {
              for: 'owner',
              question: 'Park it?',
              answer_kind: 'choice',
              options: [
                { id: '1', label: 'Park' },
                { id: '2', label: 'Go' },
              ],
            },
          }),
          { now },
        ),
    ],
    [
      "named by another session's open PR",
      (t) =>
        record(
          t.paths,
          () => ({
            by: 'collector:github',
            op: 'set',
            subject: 'pr:3900',
            state: 'draft',
            fields: {
              refs: ['issue:3839'],
              owner: other,
              owner_role: otherSeat.role,
              branch: `${otherSeat.role}/issue-3839-x`,
            },
          }),
          { now },
        ),
    ],
  ];
  for (const [name, hold] of cases)
    test(name, () => {
      const t = fixture();
      t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
      t.pull.body = 'Refs: issue 3839';
      record(
        t.paths,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: 'pr:3854',
          state: 'draft',
          fields: { owner: null, branch: t.pull.head.ref },
        }),
        { now },
      );
      hold(t);
      expect(t.task('adopt', 'pr:3854')).toBe(1);
      expect(t.editedBodies).toEqual([]);
      expect(
        current(t.paths).subjects['issue:3839'].fields.claimed_by,
      ).toBeUndefined();
    });
});

test("a builder holding another issue does not adopt nobody's PR of its role", () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  record(
    t.paths,
    () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:3840',
      state: 'open',
      fields: { task_role: seat.label },
    }),
    { now },
  );
  expect(t.task('claim', '3840')).toBe(0);

  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.editedBodies).toEqual([]);
  expect(
    current(t.paths).subjects['issue:3839'].fields.claimed_by,
  ).toBeUndefined();
});

test("the builder that holds the live claim takes another slot's PR that has no session marker (the #4334 shape)", () => {
  const t = fixture();
  t.pull.head.ref = `${otherSeat.role}/issue-3839-20261211-2021`;
  t.pull.body = 'Refs: issue 3839';
  otherRoleIssue(t);
  // Neither its branch nor its roster task: refused until it holds the claim.
  expect(t.task('adopt', 'pr:3854')).toBe(1);
  expect(t.editedBodies).toEqual([]);

  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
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
      `<!-- factory-owner: ${other} -->\n<!-- factory-owner-role: ${otherSeat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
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
  otherRoleIssue(t);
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
      `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nRefs: issue 3839`,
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
      `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nPart of ${PRODUCT.repo} issue 3839.`,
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

  // Issue 4987: `crewmill-task release` clears `claimed_by`, and the collected
  // state holds no factory pull request, so nothing in it gave the claim a
  // reason to read GitHub: it claimed silently past the open factory pull
  // request (#251 on issue 4856).
  describe('a released issue whose factory PR is still open (issue 4987)', () => {
    const released = (t: Fixture, owner: 'marker' | 'none') => {
      factoryLeft(t);
      record(
        t.paths,
        () => ({
          by: 'backend-a:c67ae972',
          op: 'set',
          subject: 'issue:3839',
          fields: { claimed_by: null, claimed_at: null, claim_until: null },
        }),
        { now },
      );
      if (owner === 'none')
        t.factoryPull.body = `Part of ${PRODUCT.repo} issue 3839.`;
      // Nothing collected names a reason to read GitHub.
      const issue = current(t.paths).subjects['issue:3839'];
      expect(issue.fields.claimed_by).toBeUndefined();
      expect(unownedPullsOf(current(t.paths), '3839')).toEqual([]);
    };
    const factoryReads = (t: Fixture) =>
      t.calls.filter(
        ([command, args]) =>
          command === 'gh' &&
          args[1]?.startsWith(`repos/${FACTORY.repo}/pulls?state=open&`),
      ).length;

    test.each(['idle', 'running', 'closed'])(
      'claim refuses it while Paseo lists the owner %s',
      (status) => {
        const t = fixture();
        released(t, 'marker');
        listPrior(t, status);
        expect(claimAs(t).code).toBe(1);
        expect(t.errors).toContain(
          'refused: issue:3839 has an open pull request owned by another session',
        );
        expect(factoryReads(t)).toBe(1);
        expect(t.editedBodies).toEqual([]);
        expect(
          current(t.paths).subjects['issue:3839'].fields.claimed_by,
        ).toBeUndefined();
      },
    );

    test.each([
      [
        'names a session Paseo no longer lists',
        'marker' as const,
        'factory-pr:162 names an archived session as its owner: run `crewmill-task adopt factory-pr:162` now',
      ],
      [
        'has no owner marker',
        'none' as const,
        'factory-pr:162 has no owner: run `crewmill-task adopt factory-pr:162` now',
      ],
    ])(
      'claim takes it and names the PR for adoption when its marker %s',
      (_name, owner, line) => {
        const t = fixture();
        released(t, owner);
        const claim = claimAs(t);
        expect(claim.code).toBe(0);
        expect(claim.out).toContain('issue:3839: claimed until ');
        expect(claim.out).toContain(line);
        expect(factoryReads(t)).toBe(1);
        expect(t.task('adopt', 'factory-pr:162')).toBe(0);
        expect(t.factoryPull.body).toContain(`factory-owner: ${successor}`);
        expect(current(t.paths).subjects['issue:3839'].fields).toMatchObject(
          claimed(),
        );
      },
    );

    test('next skips it while its owner is live and takes it with the PR named once the owner is gone', () => {
      const t = fixture();
      released(t, 'marker');
      listPrior(t, 'idle');
      const next = () => {
        const out: string[] = [];
        const code = run(['next'], {
          env: { FACTORY_AGENT_ROLE: seat.role, PASEO_AGENT_ID: successor },
          out: (line) => out.push(line),
          err: (line) => t.errors.push(line),
          paths: t.paths,
          now,
          runner: t.runner,
        });
        return { code, out: out.join('\n') };
      };
      const skipped = next();
      expect(skipped.out).toContain('no unblocked task for backend-a');
      expect(
        current(t.paths).subjects['issue:3839'].fields.claimed_by,
      ).toBeUndefined();
      t.sessions.pop();
      const taken = next();
      expect(taken.code).toBe(0);
      expect(taken.out).toContain('issue:3839: claimed until ');
      expect(taken.out).toContain(
        'factory-pr:162 names an archived session as its owner: run `crewmill-task adopt factory-pr:162` now',
      );
    });

    test('claim refuses it when the open pull requests cannot be read', () => {
      const t = fixture();
      released(t, 'marker');
      const runner = t.runner;
      const out: string[] = [];
      expect(
        run(['claim', '3839'], {
          env: { FACTORY_AGENT_ROLE: seat.role, PASEO_AGENT_ID: successor },
          out: (line) => out.push(line),
          err: (line) => t.errors.push(line),
          paths: t.paths,
          now,
          runner: (command, args, options) =>
            command === 'gh' &&
            args[1]?.startsWith(`repos/${FACTORY.repo}/pulls?state=open&`)
              ? failed
              : runner(command, args, options),
        }),
      ).toBe(1);
      expect(t.errors).toContain(
        'refused: issue:3839 could not verify its open pull requests',
      );
      expect(
        current(t.paths).subjects['issue:3839'].fields.claimed_by,
      ).toBeUndefined();
    });
  });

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
  otherRoleIssue(t);
  // Neither its branch nor its roster task: refused until it holds the claim.
  expect(t.task('adopt', 'factory-pr:162')).toBe(1);
  expect(t.errors).toContain(
    `refused: factory-pr:162 has no owner marker and is neither on a ${seat.role} branch nor the roster's task for ${seat.role}`,
  );
  expect(t.editedBodies).toEqual([]);

  expect(t.task('claim', '3839')).toBe(0);
  expect(t.task('adopt', 'factory-pr:162')).toBe(0);
  expect(t.factoryPull.body).toBe(
    `<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: ${seat.role} -->\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\n\nPart of ${PRODUCT.repo} issue 3839.`,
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

describe('withoutOwnerMarkers (issue 314)', () => {
  test.each([
    [
      'standard stamped top markers',
      `<!-- factory-owner: ${prior} -->\n<!-- factory-owner-role: backend-a -->\n\n## Proof plan\n\n- Run tests.\n`,
      '## Proof plan\n\n- Run tests.\n',
    ],
    [
      'CRLF line endings',
      `<!-- factory-owner: ${prior} -->\r\n<!-- factory-owner-role: backend-a -->\r\n\r\n## Proof plan\r\n\r\n- Run tests.\r\n`,
      '## Proof plan\r\n\r\n- Run tests.\r\n',
    ],
    [
      'inline markers on one line',
      `<!-- factory-owner: ${prior} --> <!-- factory-owner-role: backend-a -->\n\nFixes: issue 3839\n`,
      'Fixes: issue 3839\n',
    ],
    [
      'bottom markers',
      `## Proof plan\n\n- Check.\n\n<!-- factory-owner: ${prior} -->\n<!-- factory-owner-role: backend-a -->`,
      '## Proof plan\n\n- Check.',
    ],
    [
      'bottom markers with CRLF tail',
      `## Proof plan\r\n\r\n- Check.\r\n\r\n<!-- factory-owner: ${prior} -->\r\n<!-- factory-owner-role: backend-a -->\r\n`,
      '## Proof plan\r\n\r\n- Check.\r\n',
    ],
    [
      'top markers with trailing blank lines in the body',
      `<!-- factory-owner: ${prior} -->\n<!-- factory-owner-role: backend-a -->\n\n## Proof plan\n\n- Check.\n\n`,
      '## Proof plan\n\n- Check.\n\n',
    ],
    [
      'marker-only body',
      `<!-- factory-owner: ${prior} -->\n<!-- factory-owner-role: backend-a -->`,
      '',
    ],
    [
      'inline with surrounding prose',
      `Summary <!-- factory-owner: ${prior} --> text`,
      'Summary text',
    ],
  ])(
    'removes owner markers from %s without corrupting the body',
    (_name, input, expected) => {
      const cleared = withoutOwnerMarkers(input);
      expect(cleared).toBe(expected);
      expect(readOwnerMarkers(cleared)).toEqual({
        owner: undefined,
        role: undefined,
        malformed: false,
      });
    },
  );

  test('round-trips cleanly with withOwnerMarkers, keeping the project marker (issue 342)', () => {
    const body = '## Proof plan\n\n- Real test.\n\nCloses #3839\n';
    const project = `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`;
    const stamped = withOwnerMarkers(body, prior, 'backend-a', PROJECT.team);
    expect(stamped).toBe(
      `<!-- factory-owner: ${prior} -->\n<!-- factory-owner-role: backend-a -->\n${project}\n\n${body}`,
    );
    const cleared = withoutOwnerMarkers(stamped);
    expect(cleared).toBe(`${project}\n\n${body}`);
    expect(readOwnerMarkers(cleared)).toEqual({
      owner: undefined,
      role: undefined,
      project: projectMarkerValue(PROJECT.team),
      malformed: false,
    });
    // The successor's stamp keeps the markers together.
    expect(
      withOwnerMarkers(cleared, successor, 'backend-a', PROJECT.team),
    ).toBe(
      `${project}\n<!-- factory-owner: ${successor} -->\n<!-- factory-owner-role: backend-a -->\n\n${body}`,
    );
  });
});

describe('the project owner marker (issue 342)', () => {
  test('a body stamped before the marker gets it beside its other markers', () => {
    const old = `<!-- factory-owner: ${prior} -->\r\n<!-- factory-owner-role: backend-a -->\r\n\r\nRefs: issue 3839`;
    expect(withOwnerMarkers(old, successor, 'backend-a', PROJECT.team)).toBe(
      `<!-- factory-owner: ${successor} -->\r\n<!-- factory-owner-role: backend-a -->\r\n<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->\r\n\r\nRefs: issue 3839`,
    );
  });

  test('a stamp replaces the project a body names', () => {
    const body = `<!-- factory-owner-project: other-team -->\n\nRefs: issue 3839`;
    expect(
      readOwnerMarkers(
        withOwnerMarkers(body, successor, 'backend-a', PROJECT.team),
      ),
    ).toEqual({
      owner: successor,
      role: 'backend-a',
      project: projectMarkerValue(PROJECT.team),
      malformed: false,
    });
  });

  test.each([
    [
      'two project markers',
      '<!-- factory-owner-project: shop -->\n<!-- factory-owner-project: blog -->',
    ],
    [
      'a project marker that is not a slug',
      '<!-- factory-owner-project: Shop Team -->',
    ],
  ])('%s are malformed', (_name, body) => {
    expect(readOwnerMarkers(body).malformed).toBe(true);
  });
});

test("a builder adopts the lead's live pull request only through a recorded hand-off of its exact head (issue 505)", () => {
  const leadOwned = (handoff?: { head: string }) => {
    const t = fixture();
    t.pull.head.ref = 'lead/revert-x';
    t.pull.body = [
      `<!-- factory-owner: ${lead} -->`,
      '<!-- factory-owner-role: lead -->',
      `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
      '',
      'Refs: issue 3839',
    ].join('\n');
    record(
      t.paths,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3854',
        sha: t.pull.head.sha,
        fields: { owner: lead, owner_role: 'lead', branch: 'lead/revert-x' },
      }),
      { now },
    );
    if (handoff) {
      const recovery = {
        repo: PRODUCT_REPO,
        number: 3854,
        head: handoff.head,
        owner: lead,
        notice: { kind: 'conflict' },
        handoff: true,
      };
      for (const subject of ['issue:3839', 'pr:3854'])
        record(
          t.paths,
          () => ({
            by: 'collector:recycle',
            op: 'set',
            subject,
            fields: { pr_recovery: recovery },
          }),
          { now },
        );
    }
    rosterTask(t, seat, successor, 3839);
    return t;
  };
  const none = leadOwned();
  expect(none.task('adopt', 'pr:3854')).toBe(1);
  expect(none.errors).toContain(
    'refused: pr:3854 needs a valid builder owner, role and project marker',
  );
  const moved = leadOwned({ head: 'f'.repeat(40) });
  expect(moved.task('adopt', 'pr:3854')).toBe(1);
  expect(moved.editedBodies).toEqual([]);

  const t = leadOwned({ head: 'cfc559263552da2bc68178f187dca8df271a021f' });
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
  expect(t.pull.body).toContain(`<!-- factory-owner-role: ${seat.role} -->`);
  expect(t.pull.head.ref).toBe('lead/revert-x');
});

test("a builder adopts a live builder's pull request only through a recorded takeover of its exact head and owner (issue 3)", () => {
  const owned = (recovery?: { takeover?: true; owner?: string }) => {
    const t = fixture();
    t.pull.head.ref = `${otherSeat.role}/issue-3839-20261224-1000`;
    t.pull.body = [
      `<!-- factory-owner: ${other} -->`,
      `<!-- factory-owner-role: ${otherSeat.role} -->`,
      `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
      '',
      'Refs: issue 3839',
    ].join('\n');
    record(
      t.paths,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:3854',
        sha: t.pull.head.sha,
        fields: {
          owner: other,
          owner_role: otherSeat.role,
          branch: t.pull.head.ref,
        },
      }),
      { now },
    );
    if (recovery) {
      const { owner = other, ...rest } = recovery;
      const recorded = {
        repo: PRODUCT_REPO,
        number: 3854,
        head: t.pull.head.sha,
        owner,
        notice: { kind: 'changes', reviewer: 'G5', comment: 7957000001 },
        handoff: true,
        ...rest,
      };
      for (const subject of ['issue:3839', 'pr:3854'])
        record(
          t.paths,
          () => ({
            by: 'collector:recycle',
            op: 'set',
            subject,
            fields: { pr_recovery: recorded },
          }),
          { now },
        );
    }
    rosterTask(t, seat, successor, 3839);
    return t;
  };
  // The owner is live: a hand-off that is not a takeover leaves it its
  // pull request, as does a takeover recorded from another owner.
  for (const t of [owned({}), owned({ takeover: true, owner: prior })]) {
    expect(t.task('adopt', 'pr:3854')).toBe(1);
    expect(t.editedBodies).toEqual([]);
  }
  const t = owned({ takeover: true });
  expect(t.task('adopt', 'pr:3854')).toBe(0);
  expect(t.pull.body).toContain(`<!-- factory-owner: ${successor} -->`);
  expect(t.pull.body).toContain(`<!-- factory-owner-role: ${seat.role} -->`);
});

import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { rosterPath } from '../seat-state.ts';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  resumeChecks,
  checkRequestFacts,
  checksWait,
  missingRequired,
  requestedChecksOf,
  unconfirmedChecks,
} from '../check-request.ts';
import type { SubjectState } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import { checkNotice } from '../resets/watch.ts';
import type { CheckRequestSettings } from '../project-types.ts';
import type { Runner } from '../runner.ts';
import { current, record } from '../state.ts';
import { run as task } from '../task-main.ts';

import {
  releasePlan,
  observeFailure,
  maintainFaults,
  heldFor,
  decideFault,
  type ReadGitHub,
} from '../shared-checks.ts';
import { signature } from '../check-signature.ts';

const session = '88f005b3-41c3-4af9-82cd-fc50f36aff1b';
const other = '99f005b3-41c3-4af9-82cd-fc50f36ada10';
const head = '4398e45e2f28fc2509ab641a6fb03e2c04f91c54';
const next = '5398e45e2f28fc2509ab641a6fb03e2c04f91c55';
const role = 'frontend-d';
const label: CheckRequestSettings = {
  kind: 'label',
  label: 'run-heavy',
  checks: ['Heavy suite', 'Browser suite'],
  alsoRequired: ['Draft checks'],
  graceSeconds: 60,
};
const retryReadAt = Date.parse('2026-12-23T08:01:00Z');
const dispatch: CheckRequestSettings = {
  kind: 'dispatch',
  workflow: 'heavy.yml',
  checks: ['Heavy suite'],
};
const ok = (value: unknown) => ({
  code: 0,
  stdout: typeof value === 'string' ? value : JSON.stringify(value),
  stderr: '',
});

interface World {
  head: string;
  local: string;
  dirty: string;
  owner: string;
  labels: string[];
  suites?: unknown;
  afterPost?: () => void;
  annotation?: string;
  annotationError?: boolean;
  checkRuns: {
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    check_suite?: { id: number };
  }[];
}

function fixture(world: Partial<World> = {}) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('check-request-') });
  const state: World = {
    head,
    local: head,
    dirty: '',
    owner: session,
    labels: [],
    checkRuns: [
      {
        id: 1,
        name: 'Draft checks',
        status: 'completed',
        conclusion: 'success',
      },
      // The runs the request started, queued.
      { id: 2, name: 'Heavy suite', status: 'queued', conclusion: null },
      { id: 3, name: 'Browser suite', status: 'queued', conclusion: null },
    ],
    ...world,
  };
  const calls: string[][] = [];
  const inputs: unknown[] = [];
  const runner: Runner = (command, args, options) => {
    calls.push([command, ...args]);
    if (options?.input) inputs.push(JSON.parse(options.input));
    if (command === 'git' && args[0] === 'status') return ok(state.dirty);
    if (command === 'git' && args[0] === 'rev-parse')
      return ok(state.local + '\n');
    const path = args.find((one) => one.startsWith('repos/')) ?? '';
    if (path === `repos/${PRODUCT.repo}/pulls/4601`)
      return ok({
        number: 4601,
        state: 'open',
        body: `<!-- factory-owner: ${state.owner} -->\n<!-- factory-owner-role: ${role} -->\n\nFixes: issue 4566`,
        labels: state.labels.map((name) => ({ name })),
        head: {
          sha: state.head,
          ref: `${role}/issue-4566`,
          repo: { full_name: PRODUCT.repo },
        },
      });
    if (path.endsWith('/annotations?per_page=100'))
      return state.annotationError
        ? { code: 1, stdout: '', stderr: 'HTTP 502' }
        : ok([
            null,
            { annotation_level: 'warning', message: 'ignore' },
            { annotation_level: 'failure', message: state.annotation },
          ]);
    if (args.includes('graphql'))
      return ok({
        data: {
          repository: {
            object: {
              requestSuites:
                state.suites === null
                  ? null
                  : {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [],
                      ...(state.suites as object),
                    },
            },
          },
        },
      });
    if (path.includes('/check-runs'))
      return ok({ check_runs: state.checkRuns });
    if (path.includes('/status')) return ok({ statuses: [] });
    if (args.includes('DELETE')) {
      state.labels = state.labels.filter((one) => !path.endsWith(`/${one}`));
      return ok([]);
    }
    if (args.includes('POST')) {
      state.afterPost?.();
      return ok({});
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  let clock = Date.parse('2026-12-23T08:00:00.000Z');
  const out: string[] = [];
  const err: string[] = [];
  const ask = (
    settings: CheckRequestSettings | null = label,
    ...argv: string[]
  ) =>
    task(['request-checks', ...(argv.length ? argv : ['pr:4601'])], {
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: session },
      paths,
      runner,
      now: () => new Date(clock),
      sleep: (ms) => {
        clock += ms;
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      checkRequest: settings,
    });
  return { paths, state, calls, inputs, ask, out, err };
}

const writes = (calls: string[][]) =>
  calls.filter((call) => call.includes('POST') || call.includes('DELETE'));

test('a label request adds the label for the exact head and records it', () => {
  const { ask, calls, inputs, paths, out } = fixture();
  expect(ask()).toBe(0);
  expect(writes(calls)).toEqual([
    [
      'gh',
      'api',
      '--method',
      'POST',
      `repos/${PRODUCT.repo}/issues/4601/labels`,
      '--input',
      '-',
    ],
  ]);
  expect(inputs).toEqual([{ labels: ['run-heavy'] }]);
  expect(current(paths).subjects['pr:4601']?.fields).toMatchObject({
    checks_requested_head: head,
    checks_requested_at: '2026-12-23T08:00:00.000Z',
  });
  expect(out.join('\n')).toContain(`at ${head}`);
});

test('a new head removes the label still on and adds it again', () => {
  const world = fixture();
  expect(world.ask()).toBe(0);
  world.state.labels = ['run-heavy'];
  world.state.head = world.state.local = next;
  world.calls.length = 0;
  expect(world.ask()).toBe(0);
  expect(writes(world.calls).map((call) => call.slice(3, 5))).toEqual([
    ['DELETE', `repos/${PRODUCT.repo}/issues/4601/labels/run-heavy`],
    ['POST', `repos/${PRODUCT.repo}/issues/4601/labels`],
  ]);
  expect(
    current(world.paths).subjects['pr:4601']?.fields.checks_requested_head,
  ).toBe(next);
});

test('a head already requested is refused, with no GitHub write', () => {
  const world = fixture();
  expect(world.ask()).toBe(0);
  world.calls.length = 0;
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toBe(
    `refused: checks are already requested for head ${head}`,
  );
  expect(writes(world.calls)).toEqual([]);
});

test.each([
  ['uncommitted work', { dirty: ' M a.ts\n' }, 'uncommitted work'],
  ['unpushed commits', { local: next }, 'push your commits'],
  ['another session’s pull request', { owner: other }, 'this session owns'],
])('refuses %s, with no GitHub write or record', (_, world, message) => {
  const { ask, calls, err, paths } = fixture(world);
  expect(ask()).toBe(1);
  expect(err.join('\n')).toContain(message);
  expect(writes(calls)).toEqual([]);
  expect(current(paths).subjects['pr:4601']).toBeUndefined();
});

test('a worktree on a remote host is checked by the head its relay client sends, not the checkout here', () => {
  // The checkout the relay runs in is dirty and elsewhere: it is not the
  // session's worktree, so git is not asked.
  const world = fixture({ dirty: ' M a.ts\n', local: next });
  expect(world.ask(label, 'pr:4601', '--worktree-head', head)).toBe(0);
  expect(world.calls.filter(([command]) => command === 'git')).toEqual([]);
  expect(
    current(world.paths).subjects['pr:4601']?.fields.checks_requested_head,
  ).toBe(head);
  const behind = fixture();
  expect(behind.ask(label, 'pr:4601', '--worktree-head', next)).toBe(1);
  expect(behind.err.join('\n')).toContain('push your commits');
  expect(writes(behind.calls)).toEqual([]);
});

test('a project without the setting refuses and reads nothing', () => {
  const { ask, calls, err } = fixture();
  expect(ask(null)).toBe(1);
  expect(err.join('\n')).toContain('no checks.request');
  expect(calls).toEqual([]);
});

test("the pull request's owner requests checks whatever its role, and no one else", () => {
  const lead = fixture();
  const asLead = (paths = lead.paths, owner = session) => {
    const err: string[] = [];
    const code = task(['request-checks', 'pr:4601'], {
      env: { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: session },
      paths,
      runner: (command, args) => {
        if (command === 'git') return ok(args[0] === 'status' ? '' : head);
        if (args.some((one) => one.includes('/check-runs')))
          return ok({
            check_runs: [
              {
                id: 1,
                name: 'Draft checks',
                status: 'completed',
                conclusion: 'success',
              },
              {
                id: 2,
                name: 'Heavy suite',
                status: 'queued',
                conclusion: null,
              },
              {
                id: 3,
                name: 'Browser suite',
                status: 'queued',
                conclusion: null,
              },
            ],
          });
        if (args.includes('graphql'))
          return ok({
            data: { repository: { object: { requestSuites: { nodes: [] } } } },
          });
        if (args.some((one) => one.includes('/status')))
          return ok({ statuses: [] });
        if (args.includes('POST')) return ok({});
        return ok({
          number: 4601,
          state: 'open',
          body: `<!-- factory-owner: ${owner} -->\n<!-- factory-owner-role: lead -->`,
          labels: [],
          head: { sha: head, ref: 'lead/x', repo: { full_name: PRODUCT.repo } },
        });
      },
      out: () => {},
      err: (line) => err.push(line),
      checkRequest: label,
    });
    return { code, err };
  };
  // The lead's own pull request, its owner collected: asked and recorded.
  expect(
    record(lead.paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:4601',
      fields: { owner: session },
    })).written,
  ).toBe(true);
  expect(asLead().code).toBe(0);
  expect(
    current(lead.paths).subjects['pr:4601']?.fields.checks_requested_head,
  ).toBe(head);
  // A pull request another session owns is refused, whatever the role.
  const other_ = fixture();
  const refused = asLead(other_.paths, other);
  expect(refused.code).toBe(1);
  expect(refused.err.join('\n')).toContain('this session owns');
});

test('a dispatch request dispatches the workflow with the head ref and sha', () => {
  const { ask, calls, inputs } = fixture();
  expect(ask(dispatch)).toBe(0);
  expect(writes(calls)).toEqual([
    [
      'gh',
      'api',
      '--method',
      'POST',
      `repos/${PRODUCT.repo}/actions/workflows/heavy.yml/dispatches`,
      '--input',
      '-',
    ],
  ]);
  expect(inputs).toEqual([
    { ref: `${role}/issue-4566`, inputs: { sha: head, pr: '4601' } },
  ]);
});

test('a required check missing after the grace is said, and the request still stands', () => {
  const { ask, err, paths, calls } = fixture({
    checkRuns: [
      {
        id: 1,
        name: 'Draft checks',
        status: 'completed',
        conclusion: 'cancelled',
      },
      {
        id: 2,
        name: 'Heavy suite',
        status: 'completed',
        conclusion: 'skipped',
      },
    ],
  });
  expect(ask()).toBe(1);
  // A requested check that never ran is missing too, and the way out is named.
  expect(err.at(-1)).toContain(
    `required checks missing on head ${head}: Draft checks, Heavy suite, Browser suite`,
  );
  expect(err.at(-1)).toContain(
    'run crewmill-task request-checks pr:4601 again',
  );
  // Read every CHECKS_POLL_MS until the 60-second grace ran out.
  expect(calls.filter((call) => call[2]?.includes('/check-runs'))).toHaveLength(
    4,
  );
  expect(current(paths).subjects['pr:4601']?.fields.checks_requested_head).toBe(
    head,
  );
});

test('a gate job not created yet while its run is pending confirms the request by the cheap check', () => {
  // The label event's run: the cheap job finished, the heavy jobs the gate
  // jobs need still run, and the gates have no check runs until they finish.
  const pending = fixture({
    checkRuns: [
      {
        id: 1,
        name: 'Draft checks',
        status: 'completed',
        conclusion: 'success',
        check_suite: { id: 10 },
      },
      {
        id: 2,
        name: 'Heavy unit tests',
        status: 'in_progress',
        conclusion: null,
        check_suite: { id: 10 },
      },
    ],
    suites: { nodes: [suite('IN_PROGRESS')] },
  });
  expect(pending.ask()).toBe(0);
  expect(pending.err).toEqual([]);
  // The same checks with the run completed: the gates never came.
  const completed = fixture({
    checkRuns: pending.state.checkRuns.map((one) => ({
      ...one,
      status: 'completed',
      conclusion: 'success',
    })),
    suites: { nodes: [suite('COMPLETED', 'SUCCESS')] },
  });
  expect(completed.ask()).toBe(1);
  expect(completed.err.at(-1)).toContain(
    `required checks missing on head ${head}: Heavy suite, Browser suite`,
  );
  // Another run on the head waits for an approval while the request's run
  // completed without the gates: they are missing.
  const unrelated = fixture({
    checkRuns: [
      ...completed.state.checkRuns,
      {
        id: 4,
        name: 'Deploy preview',
        status: 'waiting',
        conclusion: null,
        check_suite: { id: 11 },
      },
    ],
    suites: {
      nodes: [
        suite('COMPLETED', 'SUCCESS'),
        { ...suite('IN_PROGRESS', null, 'preview.yml'), databaseId: 11 },
      ],
    },
  });
  expect(unrelated.ask()).toBe(1);
  expect(unrelated.err.at(-1)).toContain(
    `required checks missing on head ${head}: Heavy suite, Browser suite`,
  );
  // With no cheap check named, a pending run does not stand in for the gates.
  const unnamed = fixture({
    checkRuns: pending.state.checkRuns,
    suites: { nodes: [suite('IN_PROGRESS', null, 'preview.yml')] },
  });
  expect(unnamed.ask({ ...label, alsoRequired: [] })).toBe(1);
  expect(unnamed.err.at(-1)).toContain(
    `required checks missing on head ${head}: Heavy suite, Browser suite`,
  );
});

test('a GitHub write that fails records nothing', () => {
  const world = fixture();
  const { paths } = world;
  const err: string[] = [];
  const failing: Runner = (command, args) =>
    args.includes('POST')
      ? { code: 1, stdout: '', stderr: 'no' }
      : command === 'git'
        ? ok(args[0] === 'status' ? '' : head)
        : ok({
            number: 4601,
            state: 'open',
            body: `<!-- factory-owner: ${session} -->`,
            labels: [],
            head: { sha: head, ref: 'b', repo: { full_name: PRODUCT.repo } },
          });
  expect(
    task(['request-checks', 'pr:4601'], {
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: session },
      paths,
      runner: failing,
      out: () => {},
      err: (line) => err.push(line),
      checkRequest: label,
    }),
  ).toBe(1);
  expect(err.join('\n')).toContain('did not add the run-heavy label');
  expect(current(paths).subjects['pr:4601']).toBeUndefined();
});

test('only a builder or the lead records a requested head', () => {
  const { paths } = fixture();
  const write = (by: string) =>
    record(paths, () => ({
      by,
      op: 'set',
      subject: 'pr:4601',
      fields: { checks_requested_head: head },
    }));
  expect(write('collector:github').written).toBe(false);
  expect(write('g6:88f005b3').written).toBe(false);
  expect(write('lead:88f005b3').written).toBe(true);
});

const run = (
  name: string,
  conclusion: string | null,
  id = 1,
  status = conclusion ? 'COMPLETED' : 'IN_PROGRESS',
) => ({ databaseId: id, name, status, conclusion: conclusion ?? undefined });

test('requested checks stand by their newest run that ran', () => {
  expect(requestedChecksOf([], label)).toBe('absent');
  expect(
    requestedChecksOf(
      [run('Heavy suite', 'SKIPPED'), run('Browser suite', 'SKIPPED')],
      label,
    ),
  ).toBe('absent');
  expect(
    requestedChecksOf(
      [run('Heavy suite', 'SUCCESS'), run('Browser suite', null)],
      label,
    ),
  ).toBe('pending');
  expect(
    requestedChecksOf(
      [
        run('Heavy suite', 'FAILURE', 1),
        run('Heavy suite', 'SUCCESS', 2),
        run('Browser suite', 'SUCCESS'),
      ],
      label,
    ),
  ).toBe('success');
  expect(
    requestedChecksOf(
      [run('Heavy suite', 'FAILURE'), run('Browser suite', null)],
      label,
    ),
  ).toBe('failure');
  // A requested check with no run yet is pending while a run on the head is
  // pending and the cheap check ran, and absent once the run completed.
  const inRun = (status: string) => [
    { ...run('Draft checks', 'SUCCESS'), runStatus: status },
    { ...run('Heavy unit tests', null, 2), runStatus: status },
  ];
  expect(requestedChecksOf(inRun('IN_PROGRESS'), label)).toBe('pending');
  expect(requestedChecksOf(inRun('QUEUED'), label)).toBe('pending');
  expect(requestedChecksOf(inRun('COMPLETED'), label)).toBe('absent');
  // Only the run holding the cheap check is the request's run: another run
  // that stays pending, such as one waiting for an approval, does not count.
  const beside = [
    ...inRun('COMPLETED'),
    { ...run('Deploy preview', null, 4), runStatus: 'IN_PROGRESS' },
  ];
  expect(requestedChecksOf(beside, label)).toBe('absent');
  expect(unconfirmedChecks(beside, label)).toEqual([
    'Heavy suite',
    'Browser suite',
  ]);
  expect(unconfirmedChecks(inRun('IN_PROGRESS'), label)).toEqual([]);
  expect(
    requestedChecksOf(
      [
        { ...run('Draft checks', 'CANCELLED'), runStatus: 'IN_PROGRESS' },
        { ...run('Heavy unit tests', null, 2), runStatus: 'IN_PROGRESS' },
      ],
      label,
    ),
  ).toBe('absent');
  expect(
    requestedChecksOf(
      [
        ...inRun('IN_PROGRESS'),
        { ...run('Browser suite', 'FAILURE', 3), runStatus: 'IN_PROGRESS' },
      ],
      label,
    ),
  ).toBe('failure');
  expect(missingRequired([run('Draft checks', 'CANCELLED')], label)).toEqual([
    'Draft checks',
  ]);
  expect(checkRequestFacts([run('Draft checks', 'SUCCESS')], null)).toEqual({});
});

const pull = (fields: Record<string, unknown>, sha = head): SubjectState =>
  ({
    kind: 'pr',
    id: '4601',
    state: 'draft',
    sha,
    fields: { foreign_head: false, ...fields },
  }) as unknown as SubjectState;
const at = Date.parse('2026-12-23T08:10:00.000Z');

test('what a pull request waits on under a check request', () => {
  expect(checksWait(pull({}), at, null)).toBeNull();
  expect(checksWait(pull({}), at, label)).toBe('not-requested');
  expect(checksWait(pull({ checks_requested_head: next }), at, label)).toBe(
    'not-requested',
  );
  // A head whose requested checks passed is satisfied, even with the request
  // made for an earlier head (a clean merge of the base branch).
  expect(
    checksWait(
      pull({ checks_requested_head: next, requestedChecks: 'success' }),
      at,
      label,
    ),
  ).toBeNull();
  expect(checksWait(pull({ requestedChecks: 'success' }), at, label)).toBe(
    null,
  );
  for (const requestedChecks of ['pending', 'failure', 'absent'])
    expect(
      checksWait(
        pull({ checks_requested_head: next, requestedChecks }),
        at,
        label,
      ),
    ).toBe('not-requested');
  expect(
    checksWait(
      pull({
        checks_requested_head: next,
        requestedChecks: 'success',
        requiredChecksMissing: ['Draft checks'],
      }),
      at,
      label,
    ),
  ).toBe('not-requested');
  const asked = {
    checks_requested_head: head,
    checks_requested_at: '2026-12-23T08:09:30.000Z',
  };
  expect(
    checksWait(pull({ ...asked, requestedChecks: 'pending' }), at, label),
  ).toBe('running');
  expect(
    checksWait(pull({ ...asked, requestedChecks: 'success' }), at, label),
  ).toBeNull();
  // Missing within the grace is still a wait; past it, a stall.
  const missing = {
    ...asked,
    requestedChecks: 'success',
    requiredChecksMissing: ['Draft checks'],
  };
  expect(checksWait(pull(missing), at, label)).toBe('running');
  expect(
    checksWait(pull({ ...missing, checksReadAt: at }), at + 60_000, label),
  ).toBe('running');
  expect(
    checksWait(
      pull({ ...missing, checksReadAt: at + 60_001 }),
      at + 60_000,
      label,
    ),
  ).toBe('running');
  for (const requestedChecks of ['success', 'failure', 'unknown']) {
    expect(
      checksWait(
        pull({ ...asked, requestedChecks, checksReadAt: at - 31_000 }),
        at,
        label,
      ),
    ).toBe('running');
  }
  expect(
    checksWait(
      pull({ ...missing, checksReadAt: at + 60_000 }),
      at + 60_000,
      label,
    ),
  ).toBe('missing');
  expect(checksWait(pull({ foreign_head: true }), at, label)).toBeNull();
  expect(checksWait(pull({ train: 'q1' }), at, label)).toBeNull();
});

test('checks it could not read are said as unread, not as missing', () => {
  const { paths } = fixture();
  const err: string[] = [];
  const unreadable: Runner = (command, args) => {
    if (args.some((one) => one.includes('/check-runs')))
      return { code: 1, stdout: '', stderr: 'HTTP 502' };
    if (command === 'git') return ok(args[0] === 'status' ? '' : head);
    if (args.includes('POST')) return ok({});
    return ok({
      number: 4601,
      state: 'open',
      body: `<!-- factory-owner: ${session} -->`,
      labels: [],
      head: { sha: head, ref: 'b', repo: { full_name: PRODUCT.repo } },
    });
  };
  let clock = Date.parse('2026-12-23T08:00:00.000Z');
  expect(
    task(['request-checks', 'pr:4601'], {
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: session },
      paths,
      runner: unreadable,
      now: () => new Date(clock),
      sleep: (ms) => {
        clock += ms;
      },
      out: () => {},
      err: (line) => err.push(line),
      checkRequest: label,
    }),
  ).toBe(1);
  expect(err.at(-1)).toContain(`could not read the checks of head ${head}`);
  expect(err.join('\n')).not.toContain('required checks missing');
});

test('a head whose checks never ran is asked again, and one still running is not', () => {
  const world = fixture({
    checkRuns: [
      {
        id: 1,
        name: 'Draft checks',
        status: 'completed',
        conclusion: 'success',
      },
    ],
  });
  expect(world.ask()).toBe(1);
  const collected = (requestedChecks: string) =>
    record(world.paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:4601',
      sha: head,
      fields: {
        foreign_head: false,
        checksReadAt: retryReadAt,
        requestedChecks,
      },
    }));
  // The collector sees the requested runs running: no second request.
  for (const verdict of ['unknown', 'failure']) {
    collected(verdict);
    world.calls.length = 0;
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('already requested');
    expect(writes(world.calls)).toEqual([]);
  }
  collected('pending');
  world.calls.length = 0;
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toBe(
    `refused: checks are already requested for head ${head}`,
  );
  expect(writes(world.calls)).toEqual([]);
  // They never ran, past the grace: the head is asked again.
  collected('absent');
  // Queued jobs appear only after the second request reaches GitHub.
  world.state.afterPost = () => {
    world.state.checkRuns.push(
      { id: 2, name: 'Heavy suite', status: 'queued', conclusion: null },
      { id: 3, name: 'Browser suite', status: 'queued', conclusion: null },
    );
  };
  world.state.labels = ['run-heavy'];
  world.calls.length = 0;
  expect(world.ask()).toBe(0);
  expect(writes(world.calls).map((call) => call[3])).toEqual([
    'DELETE',
    'POST',
  ]);
});

test('only the owning builder records a requested head', () => {
  const { paths } = fixture();
  expect(
    record(paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:4601',
      fields: { owner: session },
    })).written,
  ).toBe(true);
  const write = (by: string) =>
    record(paths, () => ({
      by,
      op: 'set',
      subject: 'pr:4601',
      fields: { checks_requested_head: head },
    }));
  expect(write('frontend-a:99f005b3').written).toBe(false);
  expect(write('g5:99f005b3').written).toBe(false);
  expect(write('frontend-d:88f005b3').written).toBe(true);
  // The owner's session in another role, such as a project lead's.
  expect(write('platform:88f005b3').written).toBe(true);
});

const suite = (
  status: string,
  conclusion: string | null = null,
  file = 'draft-checks.yml',
) => ({
  databaseId: 10,
  status,
  conclusion,
  workflowRun: {
    databaseId: 42,
    createdAt: '2026-12-23T08:00:01Z',
    event: 'pull_request',
    file: { path: '.github/workflows/' + file },
  },
});

test.each(['QUEUED', 'IN_PROGRESS'])(
  'a %s request before even the cheap job exists',
  (status) => {
    const world = fixture({
      checkRuns: [],
      suites: { nodes: [suite(status)] },
    });
    expect(world.ask()).toBe(0);
    expect(world.out.at(-1)).toContain('/actions/runs/42');
  },
);
test('only a new run of the requested workflow explains a missing gate', () => {
  const old = suite('IN_PROGRESS');
  old.workflowRun.createdAt = '2026-12-23T07:59:59Z';
  const world = fixture({
    checkRuns: [],
    suites: {
      nodes: [
        old,
        suite('IN_PROGRESS', null, 'text.yml'),
        suite('COMPLETED', 'CANCELLED'),
      ],
    },
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('required checks missing');
});
test('a failed prerequisite explains skipped gates with one printable diagnostic', () => {
  const world = fixture({
    checkRuns: [
      {
        id: 91,
        name: 'Compile',
        status: 'completed',
        conclusion: 'failure',
        check_suite: { id: 10 },
      },
      {
        id: 92,
        name: 'Heavy suite',
        status: 'completed',
        conclusion: 'skipped',
        check_suite: { id: 10 },
      },
    ],
    suites: { nodes: [suite('COMPLETED', 'FAILURE')] },
    annotation: 'bad\n\x1b[31mfile\u202e' + 'x'.repeat(900),
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('Compile');
  expect(world.err.at(-1)).toContain('/actions/runs/42/job/91');
  expect(world.err.at(-1)).toContain('bad');
  expect(world.err.at(-1)).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  expect(world.err.at(-1)!.length).toBeLessThan(600);
  expect(world.err.join('')).not.toContain('missing');
});
test('a request whose suite could not be read stays unknown', () => {
  const world = fixture({ checkRuns: [], suites: null });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('could not read');
});

test('a dispatch watches only the workflow file and event it asked for', () => {
  const run = suite('IN_PROGRESS', null, 'heavy.yml');
  run.workflowRun.event = 'workflow_dispatch';
  const world = fixture({ checkRuns: [], suites: { nodes: [run] } });
  expect(world.ask(dispatch)).toBe(0);
  expect(world.out.at(-1)).toContain('/actions/runs/42');
});

test('a run finished without its gate still names the missing checks', () => {
  const world = fixture({
    checkRuns: [],
    suites: { nodes: [suite('COMPLETED', 'SUCCESS')] },
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('required checks missing');
});

test('an app using the cheap check name cannot promise the requested job', () => {
  const world = fixture({
    checkRuns: [
      {
        id: 22,
        name: 'Draft checks',
        check_suite: { id: 10 },
        status: 'in_progress',
        conclusion: null,
      },
    ],
    suites: {
      nodes: [
        {
          databaseId: 10,
          status: 'IN_PROGRESS',
          workflowRun: null,
          app: { slug: 'other-app' },
        },
      ],
    },
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('required checks missing');
});

const compileJob = (
  id: number,
  conclusion: string,
  suiteId = 10,
  name = 'Compile',
) => ({
  id,
  name,
  conclusion,
  status: 'completed',
  check_suite: { id: suiteId },
});

test('a restricted app without an identity cannot keep a named cheap check pending', () => {
  const world = fixture({
    checkRuns: [{ ...compileJob(5, 'success', 10, 'Draft checks') }],
    suites: {
      nodes: [
        { databaseId: 10, status: 'IN_PROGRESS', app: null, workflowRun: null },
      ],
    },
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('required checks missing');
});

test.each([true, undefined])(
  'an incomplete suite page (%s) leaves missing checks unknown',
  (hasPreviousPage) => {
    const world = fixture({
      checkRuns: [],
      suites: {
        nodes: [],
        pageInfo:
          hasPreviousPage === undefined ? undefined : { hasPreviousPage },
      },
    });
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('unknown');
  },
);

test.each([
  [dispatch, 'heavy.yml', 'pull_request'],
  [dispatch, 'heavy.yml', 'push'],
  [label, 'draft-checks.yml', 'workflow_dispatch'],
] as const)(
  'another event on the requested file is unrelated (%s %s %s)',
  (settings, file, event) => {
    const other = suite('IN_PROGRESS', null, file);
    other.workflowRun.event = event;
    const world = fixture({ checkRuns: [], suites: { nodes: [other] } });
    expect(world.ask(settings)).toBe(1);
    expect(world.err.at(-1)).toContain('required checks missing');
  },
);

test('a known active request survives unrelated empty and older dynamic workflows', () => {
  const other = suite('IN_PROGRESS');
  const empty = {
    app: { slug: 'github-actions' },
    databaseId: 8,
    workflowRun: null,
  };
  const dynamic = {
    ...other,
    workflowRun: { ...other.workflowRun, databaseId: 41, file: null },
  };
  const world = fixture({
    checkRuns: [],
    suites: { nodes: [empty, dynamic, suite('QUEUED')] },
  });
  expect(world.ask()).toBe(0);
  expect(world.out.at(-1)).toContain('/actions/runs/42');
  dynamic.workflowRun.databaseId = 43;
  const uncertain = fixture({
    checkRuns: [],
    suites: { nodes: [dynamic, suite('QUEUED')] },
  });
  expect(uncertain.ask()).toBe(1);
  expect(uncertain.err.at(-1)).toContain('unknown');
});

test.each(['SUCCESS', 'CANCELLED'])(
  'a %s rerun supersedes the failed job of its previous attempt',
  (conclusion) => {
    const world = fixture({
      checkRuns: [compileJob(90, 'failure'), compileJob(91, 'success')],
      suites: { nodes: [suite('COMPLETED', conclusion)] },
    });
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('required checks missing');
    expect(world.calls.flat().some((arg) => arg.includes('/annotations'))).toBe(
      false,
    );
  },
);

test('only the latest failed job of the matched suite can supply diagnostics', () => {
  const world = fixture({
    checkRuns: [
      compileJob(95, 'failure', 11, 'Unrelated'),
      compileJob(90, 'failure'),
      compileJob(91, 'success'),
      compileJob(92, 'failure', 10, 'Test'),
    ],
    suites: {
      nodes: [
        suite('COMPLETED', 'FAILURE'),
        { ...suite('COMPLETED', 'FAILURE', 'text.yml'), databaseId: 11 },
      ],
    },
    annotationError: true,
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('Test');
  expect(world.err.at(-1)).toContain('/actions/runs/42/job/92');
  expect(
    world.calls.flat().filter((path) => path.includes('/annotations')),
  ).toEqual([`repos/${PRODUCT.repo}/check-runs/92/annotations?per_page=100`]);
});

test('a malformed job cannot supply a job path or annotation read', () => {
  const world = fixture({
    checkRuns: [{ ...compileJob(-1, 'failure'), name: 42 as never }],
    suites: { nodes: [suite('COMPLETED', 'FAILURE')] },
  });
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('workflow https://');
  expect(world.err.at(-1)).not.toContain('/job/');
  expect(world.calls.flat().some((arg) => arg.includes('/annotations'))).toBe(
    false,
  );
});

const askedAt = '2026-12-23T08:00:00Z';
const laterRun = (conclusion: string) => ({
  ...suite('COMPLETED', conclusion),
  databaseId: 11,
  workflowRun: { ...suite('COMPLETED').workflowRun, databaseId: 43 },
});

test.each(['SKIPPED', 'SUCCESS'])(
  'a later %s run cannot hide an active request or allow a label change',
  (conclusion) => {
    const active = suite('IN_PROGRESS');
    const suites = {
      nodes: [laterRun(conclusion), active],
      pageInfo: { hasPreviousPage: false },
    };
    const facts = checkRequestFacts([], label, { askedAt, suites });
    expect(facts).toEqual({ requestedChecks: 'pending' });
    const subject = pull({
      ...facts,
      checks_requested_head: head,
      checks_requested_at: askedAt,
    });
    const wait = checksWait(subject, at, label);
    expect(wait).toBe('running');
    expect(checkNotice(subject, at, wait)).toBeUndefined();
    const world = fixture({ checkRuns: [] });
    expect(world.ask()).toBe(1);
    record(world.paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:4601',
      sha: head,
      fields: {
        foreign_head: false,
        checksReadAt: retryReadAt,
        requestedChecks: 'absent',
      },
    }));
    world.state.labels = ['run-heavy'];
    world.calls.length = 0;
    world.state.suites = suites;
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('/actions/runs/42');
    expect(world.err.at(-1)).toContain('nothing else is needed');
    expect(writes(world.calls)).toEqual([]);
    world.state.suites = null;
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('could not read');
    expect(writes(world.calls)).toEqual([]);
    active.status = 'COMPLETED';
    active.conclusion = 'CANCELLED';
    world.state.suites = suites;
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('required checks missing');
    expect(writes(world.calls).map((call) => call[3])).toEqual([
      'DELETE',
      'POST',
    ]);
  },
);

test.each(['CANCELLED', 'SKIPPED'])(
  'a lone %s request is missing after grace',
  (conclusion) => {
    const suites = {
      nodes: [suite('COMPLETED', conclusion)],
      pageInfo: { hasPreviousPage: false },
    };
    const facts = checkRequestFacts([], label, { askedAt, suites });
    expect(
      checksWait(
        pull({
          ...facts,
          checks_requested_head: head,
          checks_requested_at: askedAt,
          checksReadAt: at,
        }),
        at,
        label,
      ),
    ).toBe('missing');
  },
);

test.each(['SKIPPED', 'SUCCESS'])(
  'a later %s run preserves an earlier workflow failure',
  (conclusion) => {
    const suites = {
      nodes: [suite('COMPLETED', 'FAILURE'), laterRun(conclusion)],
      pageInfo: { hasPreviousPage: false },
    };
    expect(
      checkRequestFacts([], label, { askedAt, suites }).requestedChecks,
    ).toBe('failure');
  },
);

function staleMissingHead() {
  const world = fixture({ checkRuns: [] });
  expect(world.ask()).toBe(1);
  record(world.paths, () => ({
    by: 'collector:github',
    op: 'set',
    subject: 'pr:4601',
    sha: head,
    fields: {
      foreign_head: false,
      checksReadAt: retryReadAt,
      requestedChecks: 'absent',
    },
  }));
  world.state.labels = ['run-heavy'];
  world.calls.length = 0;
  return world;
}

test.each(['success', 'failure'])(
  'a live %s stops a stale retry',
  (conclusion) => {
    const world = staleMissingHead();
    world.state.suites = {
      nodes: [suite('COMPLETED', conclusion.toUpperCase())],
    };
    world.state.checkRuns = [
      compileJob(1, 'success', 10, 'Draft checks'),
      compileJob(2, conclusion, 10, 'Heavy suite'),
      compileJob(3, 'success', 10, 'Browser suite'),
    ];
    expect(world.ask()).toBe(1);
    expect(world.err.at(-1)).toContain('are ' + conclusion);
    if (conclusion === 'failure')
      expect(world.err.at(-1)).toContain('/actions/runs/42');
    expect(writes(world.calls)).toEqual([]);
  },
);

test('a retry requires a full page and an identifiable unfinished workflow', () => {
  const world = staleMissingHead();
  const cancelled = suite('COMPLETED', 'CANCELLED');
  const dynamic = {
    ...laterRun('SUCCESS'),
    status: 'QUEUED',
    conclusion: null,
    workflowRun: { ...laterRun('SUCCESS').workflowRun, file: null },
  };
  world.state.suites = {
    nodes: [cancelled],
    pageInfo: { hasPreviousPage: true },
  };
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('push a new commit');
  expect(writes(world.calls)).toEqual([]);
  world.state.suites = { nodes: [cancelled, dynamic] };
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('could not read');
  expect(writes(world.calls)).toEqual([]);
  dynamic.status = 'COMPLETED';
  world.state.suites = {
    nodes: [
      cancelled,
      dynamic,
      {
        app: { slug: 'github-actions' },
        status: 'COMPLETED',
        workflowRun: null,
      },
    ],
  };
  world.state.afterPost = () => {
    world.state.suites = { nodes: [laterRun('SUCCESS')] };
  };
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain('required checks missing');
  expect(writes(world.calls).map((call) => call[3])).toEqual([
    'DELETE',
    'POST',
  ]);
});

test('a failed prerequisite before a light success links the failed run on retry', () => {
  const world = staleMissingHead();
  world.state.suites = {
    nodes: [laterRun('SUCCESS'), suite('COMPLETED', 'FAILURE')],
  };
  expect(world.ask()).toBe(1);
  expect(world.err.at(-1)).toContain(
    'Rerun the failed jobs or push a fix: https://github.com/' +
      PRODUCT.repo +
      '/actions/runs/42',
  );
  expect(writes(world.calls)).toEqual([]);
});

const when = Date.parse('2026-12-23T08:00:00.000Z');
const heavy = { ...label, holdSharedFailures: true };
const oom =
  'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
function scenario(retry = false) {
  const world = retry ? staleMissingHead() : fixture();
  const leads: string[] = [];
  const builders: string[] = [];
  const { root } = world.paths;
  const repo = PRODUCT.repo;
  const base = 'b'.repeat(40);
  function fail(
    pr: number,
    message = oom,
    path = 'file' + pr,
    commit = String(pr).repeat(40),
    owner = 'seat' + pr,
    tip = base,
    landedAt = when - 50000,
  ) {
    const api: ReadGitHub = <T>(url: string) => {
      if (url.startsWith('check-runs/'))
        return [{ annotation_level: 'failure', message }] as T;
      if (url.startsWith('commits?sha='))
        return [
          {
            sha: tip,
            commit: { committer: { date: new Date(landedAt).toISOString() } },
          },
        ] as T;
      if (url.includes('/files')) return [{ filename: path }] as T;
      return [{ sha: commit }, { sha: String(pr).repeat(40) }] as T;
    };
    observeFailure(root, api, {
      repo,
      pr,
      owner,
      head: String(pr).repeat(40),
      branch: PRODUCT.base,
      now: when,
      job: {
        name: 'Heavy suite',
        id: pr,
        conclusion: 'failure',
        steps: [{ name: 'Compile', conclusion: 'failure' }],
        started_at: new Date(when - 30000).toISOString(),
        completed_at: new Date(when).toISOString(),
      },
    });
  }
  const pass = (
    now = when,
    merged = false,
    settings: CheckRequestSettings | null = heavy,
    broken = 0,
  ) =>
    maintainFaults({
      branch: PRODUCT.base,
      root,
      repo,
      now,
      settings,
      api: <T>(url: string) => {
        if (url === 'pulls/' + broken) throw new Error('unreadable');
        return {
          merged,
          merge_commit_sha: base,
          base: { ref: PRODUCT.base },
        } as T;
      },
      lead: (m) => !!leads.push(m),
      tell: (_, m) => !!builders.push(m),
    });
  const holds = (pr = 4601, at = when) => heldFor(root, repo, pr, heavy, at);
  const release = (contains = true) => {
    const run: Runner = (_, args) => {
      world.calls.push(args);
      if (args.includes('repos/' + repo + '/pulls/4601'))
        return ok({
          number: 4601,
          state: 'open',
          body:
            '<!-- factory-owner: ' +
            session +
            ' -->\n<!-- factory-owner-role: ' +
            role +
            ' -->',
          head: {
            sha: head,
            ref: role + '/issue-4566',
            repo: { full_name: repo },
          },
          labels: [],
        });
      return ok([]);
    };
    resumeChecks(
      world.paths,
      run,
      <T>() => ({ status: contains ? 'ahead' : 'diverged' }) as T,
      heavy,
      when + 999,
      (_, text) => !!builders.push(text),
    );
  };
  return {
    ...world,
    fail,
    leads,
    builders,
    pass,
    holds,
    release,
    decide: (fix: number | null, id = holds()[0]!) =>
      decideFault(root, id, fix, when),
  };
}

test('independent heap failures alert once and save a third request without asking GitHub', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  w.pass();
  expect(w.leads).toHaveLength(1);
  expect(w.leads[0]).toContain('1 job minute');
  expect(w.leads[0]).not.toContain(oom);
  expect(w.builders).toHaveLength(2);
  expect(w.ask(heavy)).toBe(0);
  expect(w.out.join(' ')).toContain('held');
  expect(writes(w.calls)).toEqual([]);
  const fields = current(w.paths).subjects['pr:4601']!.fields;
  expect(fields.checks_held).toBeTruthy();
  expect(fields.checks_requested_head).toBeUndefined();
  expect(w.decide(4601)).toBe(true);
  expect(w.ask(heavy)).toBe(0);
  expect(writes(w.calls)).toHaveLength(1);
});
test.each(['different', 'stack', 'file', 'owner', 'exit', 'empty'])(
  'no shared fault for %s',
  (reason) => {
    const w = scenario();
    const text =
      reason === 'exit'
        ? 'Process completed with exit code 1.'
        : reason === 'empty'
          ? ''
          : oom;
    w.fail(1, text);
    w.fail(
      2,
      reason === 'different' ? 'no space left on device' : text,
      reason === 'file' ? 'file1' : undefined,
      reason === 'stack' ? '1'.repeat(40) : undefined,
      reason === 'owner' ? 'seat1' : undefined,
    );
    w.pass();
    expect(w.leads).toEqual([]);
    expect(w.holds()).toEqual([]);
  },
);
test.each(['dismiss', 'expire', 'land', 'behind'])('release on %s', (mode) => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  expect(w.ask(heavy)).toBe(0);
  if (mode === 'dismiss') expect(w.decide(null)).toBe(true);
  else if (mode === 'expire') {
    w.pass(when + 7200001);
    expect(w.leads).toHaveLength(2);
  } else {
    expect(w.decide(3)).toBe(true);
    expect(w.holds(3)).toEqual([]);
    expect(w.holds()).toHaveLength(1);
    w.pass(when + 500, true);
  }
  expect(w.holds()).toEqual([]);
  w.release(mode !== 'behind');
  w.release();
  expect(writes(w.calls)).toHaveLength(mode === 'behind' ? 0 : 1);
  if (mode === 'behind') expect(w.builders.at(-1)).toContain('Merge');
  expect(current(w.paths).subjects['pr:4601']!.fields.checks_held).toBeFalsy();
});
test('a project without request settings still hears the diagnosis', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass(when, false, null);
  expect(w.leads).toHaveLength(1);
  expect(w.ask()).toBe(0);
  expect(writes(w.calls)).toHaveLength(1);
});
test('default is alert only and missing diagnostic data cannot open a hold', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  expect(heldFor(w.paths.root, PRODUCT.repo, 4601, label, when)).toEqual([]);
  expect(signature('build', [])).toBeUndefined();
  expect(signature('build', ['exit code 137'])).toBeUndefined();
  expect(signature('build', ['No space left on device'])).not.toEqual(
    signature('test', ['No space left on device']),
  );
  expect(signature('build', ['Runner lost communication'])).toMatch(
    /^runner-lost/,
  );
  expect(
    signature('build', ['##[error]Process completed with exit code 1.']),
  ).toBeUndefined();
});
test('normalize locations and revisions without erasing distinct errors', () => {
  expect(
    signature('test', [
      '12:34:12 /tmp/a.js:11:9 Error: invalid format 89abcdef',
    ]),
  ).toEqual(
    signature('test', [
      '01:01:01 /repo/b.js:14:9 Error: invalid format 01234567',
    ]),
  );
  expect(
    signature('test', ['Process completed with exit code 1.']),
  ).toBeUndefined();
  expect(signature('test', ['ENOSPC'])).toMatch(/^disk-full/);
});

test('a builder cannot exempt a fix or dismiss a shared failure', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  const id = w.holds()[0]!;
  const errors: string[] = [];
  writeFileSync(
    rosterPath(w.paths.root),
    [
      '# Factory roster',
      '',
      '## Roster',
      '<!-- roster:begin -->',
      '| Role or slot | Current agent ID | Model |',
      '| --- | --- | --- |',
      '| Lead | ' + other + ' | Test |',
      '<!-- roster:end -->',
      '',
    ].join('\n'),
  );
  const leader = { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: other };
  const common = {
    paths: w.paths,
    out: () => {},
    err: (line: string) => errors.push(line),
    now: () => new Date(when),
  };
  expect(
    task(['shared-check', id, 'dismiss'], {
      ...common,
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: session },
    }),
  ).toBe(2);
  expect(w.holds()).toHaveLength(1);
  expect(
    task(['shared-check', id, 'pr:7'], {
      ...common,
      env: { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: session },
    }),
  ).toBe(2);
  expect(w.holds(7)).toHaveLength(1);
  expect(errors.join(' ')).toContain('Only the current lead');
  expect(task(['shared-check', id, 'pr:7'], { ...common, env: leader })).toBe(
    0,
  );
  expect(w.holds(7)).toEqual([]);
  expect(
    task(['shared-check', id, 'dismiss'], { ...common, env: leader }),
  ).toBe(0);
  expect(w.holds()).toEqual([]);
});
test('a landing splits the history even for the same failure', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2, oom, undefined, undefined, undefined, 'c'.repeat(40));
  w.fail(3, oom, undefined, undefined, undefined, 'b'.repeat(40), when - 10000);
  w.pass();
  expect(w.holds()).toEqual([]);
  expect(w.leads).toEqual([]);
});

test.each([
  "The process '/usr/bin/git' failed with exit code 128",
  'ELIFECYCLE Command failed with exit code 1.',
  'Command failed with exit code 1: pnpm test',
  'The operation was canceled.',
])('no evidence for wrapper %s', (line) => {
  expect(signature('Run', [line])).toBeUndefined();
  expect(signature('Run', [line, 'Out of memory'])).toMatch(/^out-of-memory/);
});
test('held pulls do not consume the release slot ahead of an eligible request', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  expect(w.ask(heavy)).toBe(0);
  expect(w.decide(4601)).toBe(true);
  expect(
    releasePlan(
      w.paths.root,
      PRODUCT.repo,
      [8, 4601].map((pr) => ({
        pr,
        held: {
          ids: [],
          since: when,
          head,
          owner: session,
          by: role + ':88f005b3',
        },
      })),
      heavy,
      when,
    )?.pr,
  ).toBe(4601);
});
test('a marked fault survives a landing without opening another hold on its fix', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  const ids = w.holds();
  expect(w.decide(7)).toBe(true);
  for (const pr of [3, 4])
    w.fail(pr, oom, undefined, undefined, undefined, 'c'.repeat(40));
  w.pass();
  expect(w.leads).toHaveLength(1);
  expect(w.holds()).toEqual(ids);
  expect(w.holds(7)).toEqual([]);
});
test('a held retry of a previously requested but missing check resumes exactly once', () => {
  const w = scenario(true);
  w.fail(1);
  w.fail(2);
  w.pass();
  expect(w.ask(heavy)).toBe(0);
  expect(w.out.at(-1)).toContain('held');
  expect(w.decide(null)).toBe(true);
  w.release();
  w.release();
  expect(writes(w.calls)).toHaveLength(1);
});
test('a later shared fault landing during a hold adds its own required merge proof', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  const earlier = w.holds()[0]!;
  expect(w.ask(heavy)).toBe(0);
  w.fail(3, 'no space left on device');
  w.fail(4, 'no space left on device');
  w.pass();
  expect(w.holds()).toHaveLength(2);
  const later = w.holds().find((id) => id !== earlier)!;
  expect(w.decide(7, later)).toBe(true);
  w.pass(when + 200, true);
  expect(w.decide(null, earlier)).toBe(true);
  w.release(false);
  expect(writes(w.calls)).toEqual([]);
  expect(w.builders.at(-1)).toContain('Merge');
  w.release();
  expect(
    releasePlan(w.paths.root, PRODUCT.repo, [], heavy, when + 999),
  ).toBeUndefined();
  expect(
    readFileSync(join(w.paths.root, 'shared-checks.json'), 'utf8'),
  ).not.toContain(later);
});
test('an unreadable marked fix warns once and does not prevent a dismissal', () => {
  const w = scenario();
  w.fail(1);
  w.fail(2);
  w.pass();
  const fault = w.holds()[0]!;
  expect(w.decide(4601)).toBe(true);
  w.fail(3, 'no space left on device');
  w.fail(4, 'no space left on device');
  w.pass(when + 10, false, heavy, 4601);
  expect(w.ask(heavy)).toBe(0);
  expect(w.decide(null)).toBe(true);
  w.pass(when + 20, false, heavy, 4601);
  expect(
    w.leads.filter((m) => m.includes(fault) && m.includes('cannot read')),
  ).toHaveLength(1);
  w.release();
  expect(writes(w.calls)).toHaveLength(1);
});

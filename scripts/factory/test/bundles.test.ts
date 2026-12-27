import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { bundleProblems } from '../bundles.ts';
import { candidates, liveClaim } from '../claims.ts';
import { closeTasks } from '../close-tasks.ts';
import { collect } from '../collect.ts';
import {
  backlog,
  readBundleMembers,
  readIssue,
} from '../collectors/backlog.ts';
import { bundlePullProblems } from '../collectors/github.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_REPO, TASK_PROJECT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { current, record } from '../state.ts';
import { statusLines } from '../status.ts';
import { postTaskHandoff } from '../task-idle.ts';
import { perClosedIssueLines } from '../task-metrics.ts';
import { finished, type TaskCost } from '../task-runner.ts';
import { run as drTask } from '../task-main.ts';

const now = new Date('2026-12-10T12:00:00Z');
const agent = 'b1b75648-9528-445d-b6e5-d61790acb7e6';
const repoUrl = `https://api.github.com/repos/${PRODUCT_REPO}`;
const endpoint = `repos/${PRODUCT_REPO}/issues`;
const parentUrl = `https://api.github.com/${endpoint}/500`;
const ok = (data: unknown) => ({
  code: 0,
  stdout: JSON.stringify(data),
  stderr: '',
});

function world() {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('shop-bundles-') });
  const issue = (number: number, labels: string[], parent?: string) => ({
    number,
    id: 10_000 + number,
    created_at: '2020-01-01T00:00:00Z',
    title: `Work ${number}`,
    labels: labels.map((name) => ({ name })),
    state: 'open',
    state_reason: null as string | null,
    closed_at: null as string | null,
    body: '',
    parent_issue_url: parent,
    repository_url: repoUrl,
  });
  const labels = ['role:platform', 'wave:ci-v2'];
  const parent = {
    ...issue(500, ['bundle', ...labels]),
    sub_issues_summary: { total: 2, completed: 0 },
  };
  const first = issue(501, labels, parentUrl);
  const second = issue(502, labels, parentUrl);
  const single = issue(503, labels);
  const all = [parent, first, second];
  const calls: string[][] = [];
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'paseo')
      return ok([
        {
          id: agent,
          labels: { team: TASK_PROJECT.team, role: 'platform', task: '500' },
        },
      ]);
    if (args[0] === 'issue' && args[1] === 'close') {
      expect(args[2]).toBe('500');
      parent.state = 'closed';
      parent.state_reason = 'completed';
      return ok({});
    }
    if (args[1] === '--method' && args[2] === 'DELETE') {
      expect(args.slice(3)).toEqual([
        `${endpoint}/500/sub_issue`,
        '-F',
        'sub_issue_id=10501',
      ]);
      first.parent_issue_url = undefined;
      parent.sub_issues_summary.total--;
      return ok({});
    }
    const path = args[1];
    if (path === 'rate_limit')
      return ok({
        resources: {
          core: { limit: 5000, remaining: 5000 },
          graphql: { limit: 5000, remaining: 5000 },
        },
      });
    // The claim reads the open pull requests (issue 4987): none.
    if (/^repos\/[^/]+\/[^/]+\/pulls\?state=open&/.test(path ?? ''))
      return ok([]);
    if (path?.startsWith(`${endpoint}?state=open&`))
      return ok(all.filter((one) => one.state === 'open'));
    if (path?.startsWith(`${endpoint}?state=closed&`))
      return ok(all.filter((one) => one.state === 'closed'));
    if (path === `${endpoint}/501/dependencies/blocked_by?per_page=100`)
      return ok([{ ...second, state: 'open' }]);
    if (path === `${endpoint}/500/sub_issues?per_page=6`)
      return ok(all.filter((one) => one.parent_issue_url === parentUrl));
    const match = all.find((one) => path === `${endpoint}/${one.number}`);
    if (match) return ok(match);
    throw new Error(`unexpected: ${command} ${args.join(' ')}`);
  };
  const sync = () => {
    expect(collect([backlog], { paths, run, now: () => now })[0]?.ok).toBe(
      true,
    );
    return current(paths);
  };
  const out: string[] = [];
  const err: string[] = [];
  const task = (...args: string[]) =>
    drTask(args, {
      paths,
      runner: run,
      now: () => now,
      env: { FACTORY_AGENT_ROLE: 'platform', PASEO_AGENT_ID: agent },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
  return {
    paths,
    all,
    single,
    parent,
    first,
    second,
    run,
    calls,
    sync,
    task,
    out,
    err,
  };
}

describe('bundle scheduling', () => {
  test('holds each member and claims the group through one shared lease', () => {
    const w = world();
    const state = w.sync();
    expect(candidates(state, 'platform', now).map(({ id }) => id)).toEqual([
      '500',
    ]);
    expect(
      statusLines({
        state,
        now,
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      }).join('\n'),
    ).toContain('#501 held by bundle #500');
    expect(w.task('claim', '501')).toBe(1);
    expect(w.err.join('\n')).toContain('held by bundle #500');
    expect(w.task('claim', '500')).toBe(0);
    expect(w.out.join('\n')).toContain('bundle members: #501, #502');
    const claimed = current(w.paths);
    expect(liveClaim(claimed.subjects['issue:500'], now, claimed)).toBe(
      'platform:b1b75648',
    );
    expect(liveClaim(claimed.subjects['issue:501'], now, claimed)).toBe(
      'platform:b1b75648',
    );
    expect(liveClaim(claimed.subjects['issue:502'], now, claimed)).toBe(
      'platform:b1b75648',
    );
    expect(claimed.subjects['issue:501'].fields.claimed_by).toBeUndefined();
    expect(w.task('release', '500')).toBe(0);
    const released = current(w.paths);
    expect(liveClaim(released.subjects['issue:501'], now, released)).toBeNull();
    expect(candidates(released, 'platform', now).map(({ id }) => id)).toEqual([
      '500',
    ]);
  });

  test.each([false, true])(
    'unbundle releases the relation and respects a separate block (%s)',
    (blocked) => {
      const w = world();
      w.sync();
      expect(w.task('unbundle', '500', '501')).toBe(1);
      expect(w.err.join('\n')).toContain('do not hold bundle');
      expect(w.task('claim', '500')).toBe(0);
      if (blocked) w.first.labels.push({ name: 'blocked' });
      expect(w.task('unbundle', '500', '501')).toBe(0);
      const state = current(w.paths);
      expect(liveClaim(state.subjects['issue:501'], now, state)).toBeNull();
      expect(liveClaim(state.subjects['issue:502'], now, state)).toBe(
        'platform:b1b75648',
      );
      expect(candidates(state, 'platform', now).map(({ id }) => id)).toEqual(
        blocked ? [] : ['501'],
      );
      expect(
        statusLines({
          state,
          now,
          watch: [],
          capacity: [],
          cost: null,
          costAt: null,
          factoryMerge: null,
        }).join('\n'),
      ).not.toContain('bundle #500:');
    },
  );

  test('unbundle keeps the GitHub blockers of the member it releases', () => {
    const w = world();
    Object.assign(w.first, {
      issue_dependencies_summary: { total_blocked_by: 1 },
    });
    expect(w.sync().subjects['issue:501']?.fields.issue_dependencies).toEqual([
      '502',
    ]);
    expect(w.task('claim', '500')).toBe(0);
    expect(w.task('unbundle', '500', '501')).toBe(0);
    expect(
      current(w.paths).subjects['issue:501']?.fields.issue_dependencies,
    ).toEqual(['502']);
  });

  test('unbundle keeps free a member whose open GitHub blocker the last collect found landed', () => {
    const w = world();
    Object.assign(w.first, {
      issue_dependencies_summary: { total_blocked_by: 1 },
    });
    w.sync();
    // What the backlog collector writes once a pull request naming 502 lands.
    record(w.paths, () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:501',
      fields: {
        waiting_for_issues: [],
        dependency_ends: [{ issue: '502', by: 'landed', pr: '41' }],
      },
    }));
    expect(w.task('claim', '500')).toBe(0);
    expect(w.task('unbundle', '500', '501')).toBe(0);
    expect(
      current(w.paths).subjects['issue:501']?.fields.waiting_for_issues,
    ).toEqual([]);
  });

  test('unbundle holds a member that gained an open GitHub blocker since the last collect', () => {
    const w = world();
    expect(w.sync().subjects['issue:501']?.fields.issue_dependencies).toEqual(
      [],
    );
    expect(w.task('claim', '500')).toBe(0);
    Object.assign(w.first, {
      issue_dependencies_summary: { total_blocked_by: 1 },
    });
    expect(w.task('unbundle', '500', '501')).toBe(0);
    const state = current(w.paths);
    expect(state.subjects['issue:501']?.fields.waiting_for_issues).toEqual([
      '502',
    ]);
    expect(
      candidates(state, 'platform', now).map(({ id }) => id),
    ).not.toContain('501');
  });

  test.each([
    'no bundle label',
    'closed parent',
    'non-member',
    'unconfirmed deletion',
  ])('refuses to split when GitHub reports %s', (scenario) => {
    const w = world();
    w.sync();
    expect(w.task('claim', '500')).toBe(0);
    if (scenario === 'no bundle label')
      w.parent.labels = w.parent.labels.filter(({ name }) => name !== 'bundle');
    if (scenario === 'closed parent') w.parent.state = 'closed';
    if (scenario === 'non-member')
      w.first.parent_issue_url = repoUrl + '/issues/499';
    const attempts: string[][] = [];
    const erred: string[] = [];
    const result = drTask(['unbundle', '500', '501'], {
      paths: w.paths,
      now: () => now,
      env: { FACTORY_AGENT_ROLE: 'platform', PASEO_AGENT_ID: agent },
      out: () => {},
      err: (line) => erred.push(line),
      runner: (command, args, options) => {
        if (args.includes('DELETE')) {
          attempts.push(args);
          return { code: 1, stderr: 'deletion unconfirmed', stdout: '' };
        }
        return w.run(command, args, options);
      },
    });
    expect(result).toBe(1);
    expect(attempts).toHaveLength(scenario === 'unconfirmed deletion' ? 1 : 0);
    expect(erred[0]).toContain(
      scenario === 'non-member'
        ? 'not a member'
        : scenario === 'unconfirmed deletion'
          ? 'did not confirm removal'
          : 'not an open bundle',
    );
    expect(current(w.paths).subjects['issue:501'].fields.issue_parent).toBe(
      '500',
    );
  });

  test.each([
    ['role:frontend', 'must match the bundle role and wave'],
    ['wave:2b', 'must match the bundle role and wave'],
    ['size:L', 'has size:L'],
    ['blocked', 'is blocked'],
    ['needs-g6', 'different G6 expectation'],
  ])('rejects membership with %s and explains it', (label, error) => {
    const w = world();
    const prefix = label.split(':')[0] + ':';
    w.first.labels = w.first.labels.filter(
      ({ name }) => !name.startsWith(prefix),
    );
    w.first.labels.push({ name: label });
    w.sync();
    expect(w.task('claim', '500')).toBe(1);
    expect(w.err.join('\n')).toContain(error);
  });

  test.each([1, 6])(
    'rejects a bundle of %d when it has the wrong size',
    (total) => {
      const w = world();
      w.parent.sub_issues_summary.total = total;
      w.sync();
      expect(w.task('claim', '500')).toBe(1);
      expect(w.err.join('\n')).toContain('requires 2 to 5 members');
    },
  );

  test('accepts an internal dependency, then refuses when it points outside the bundle', () => {
    const w = world();
    w.first.body = 'Depends on: #502';
    const valid = w.sync();
    expect(bundleProblems(valid, valid.subjects['issue:500'])).toEqual([]);
    w.first.body = 'Depends on: #502, #999';
    w.sync();
    expect(w.task('claim', '500')).toBe(1);
    expect(w.err.join('\n')).toContain('depends on work outside the bundle');
  });

  test('refuses an issue-linked owner ask on a member', () => {
    const w = world();
    w.sync();
    const ask = record(
      w.paths,
      () => ({
        by: 'lead:b1b75648',
        op: 'ask',
        subject: 'ask:bundle-decision',
        links: ['issue:501'],
        fields: {
          for: 'owner',
          question: 'Proceed?',
          answer_kind: 'choice',
          options: [
            { id: '1', label: 'Proceed' },
            { id: '2', label: 'Hold' },
          ],
        },
      }),
      { now: () => now },
    );
    expect(ask.written).toBe(true);
    expect(w.task('claim', '500')).toBe(1);
    expect(w.err.join('\n')).toContain('member #501 has an open owner ask');
  });

  test('closing the last member closes the parent and frees the slot, including not planned', () => {
    const w = world();
    w.sync();
    expect(w.task('claim', '500')).toBe(0);
    const session = { id: agent, labels: { task: '500' } };
    w.first.state = 'closed';
    w.first.state_reason = 'completed';
    w.parent.sub_issues_summary.completed = 1;
    const partial = w.sync();
    expect(
      finished(partial, 'platform', session, now.getTime() - 1_000, now).done,
    ).toBe(false);
    expect(
      closeTasks({ paths: w.paths, run: w.run, now, write: true }).lines,
    ).toEqual([]);
    w.second.state = 'closed';
    w.second.state_reason = 'not_planned';
    w.sync();
    expect(
      closeTasks({ paths: w.paths, run: w.run, now, write: true }).lines,
    ).toEqual(['close-tasks: bundle #500 closed: #501, #502']);
    expect(
      finished(w.sync(), 'platform', session, now.getTime() - 1_000, now).done,
    ).toBe(true);
  });
});

describe('live membership verification', () => {
  test.each([
    ['missing parent', { parent_issue_url: undefined }],
    ['different parent', { parent_issue_url: repoUrl + '/issues/499' }],
    [
      'different parent repo',
      {
        parent_issue_url: 'https://api.github.com/repos/other/repo/issues/500',
      },
    ],
    [
      'foreign member',
      { repository_url: 'https://api.github.com/repos/other/repo' },
    ],
    ['missing member repo', { repository_url: undefined }],
  ])('rejects a sub-issue with a %s', (_name, patch) => {
    const testWorld = world();
    const result = readBundleMembers(
      () => ok([{ ...testWorld.first, ...patch }, testWorld.second]),
      testWorld.parent,
    );
    expect(result).toBeNull();
  });

  test.each(['truncated', 'duplicate'])(
    'rejects a %s membership response',
    (shape) => {
      const testWorld = world();
      const members =
        shape === 'truncated'
          ? [testWorld.first]
          : [testWorld.first, testWorld.first];
      expect(readBundleMembers(() => ok(members), testWorld.parent)).toBeNull();
    },
  );

  test.each([0, 6, 1.5, NaN])(
    'avoids GitHub reads for an invalid member count (%s)',
    (total) => {
      const testWorld = world();
      testWorld.parent.sub_issues_summary.total = total;
      let calls = 0;
      expect(
        readBundleMembers(() => {
          calls++;
          return ok([]);
        }, testWorld.parent),
      ).toBeNull();
      expect(calls).toBe(0);
    },
  );

  test('an issue transferred to a different repository is not a valid local issue', () => {
    const testWorld = world();
    expect(
      readIssue(
        () =>
          ok({
            ...testWorld.first,
            repository_url: 'https://api.github.com/repos/other/repo',
          }),
        '501',
      ),
    ).toBeNull();
  });

  test.each(['reopened', 'unavailable'])(
    'does not close a parent when live membership is %s',
    (shape) => {
      const testWorld = world();
      testWorld.first.state = 'closed';
      testWorld.second.state = 'closed';
      testWorld.parent.sub_issues_summary.completed = 2;
      testWorld.sync();
      if (shape === 'reopened') testWorld.second.state = 'open';
      const guarded: Runner = (command, args, options) =>
        shape === 'unavailable' && args[1]?.includes('/sub_issues?')
          ? { code: 1, stdout: '', stderr: 'unavailable' }
          : testWorld.run(command, args, options);
      closeTasks({ paths: testWorld.paths, run: guarded, now, write: true });
      expect(
        testWorld.calls.some(
          (call) => call[1] === 'issue' && call[2] === 'close',
        ),
      ).toBe(false);
      expect(testWorld.parent.state).toBe('open');
    },
  );

  test('leaves a bundle closed as not planned without blocking or reopening it', () => {
    const testWorld = world();
    testWorld.sync();
    testWorld.parent.state = 'closed';
    testWorld.parent.state_reason = 'not_planned';
    expect(
      postTaskHandoff(
        {
          paths: testWorld.paths,
          program: '',
          now: () => now,
          run: testWorld.run,
          out: () => {},
        },
        'platform',
        { session: agent, issue: '500', claimedAt: now.toISOString() },
        'the task PR landed',
        'Bundle handoff.',
        true,
      ),
    ).toBe(true);
    expect(testWorld.calls.filter((call) => call.includes('--method'))).toEqual(
      [],
    );
    expect(testWorld.parent.state).toBe('closed');
    expect(testWorld.first.state).toBe('open');
  });
});

describe('bundle PR and cost reporting', () => {
  test('accepts the exact cap and flags a larger diff, guarded paths, and missing closing lines', () => {
    expect(
      bundlePullProblems(
        { guarded: false, changes: 600 },
        false,
        ['500', '501'],
        [500, 501],
        600,
      ),
    ).toBeNull();
    const findings = bundlePullProblems(
      { guarded: true, changes: 601 },
      false,
      ['500', '501'],
      [500],
      600,
    );
    expect(findings).toContain('601 changed lines exceed cap 600');
    expect(findings).toContain('G6-guarded paths with non-G6 members');
    expect(findings).toContain('missing closing lines for #501');
  });

  test('counts closed members once and records cost and timing coverage', () => {
    const w = world();
    w.first.state = 'closed';
    w.second.state = 'closed';
    w.first.closed_at = '2026-12-10T11:00:00Z';
    w.second.closed_at = '2026-12-10T11:30:00Z';
    w.single.state = 'closed';
    w.single.closed_at = '2026-12-10T11:30:00Z';
    w.all.push(w.single);
    const state = w.sync();
    const sample: TaskCost = {
      slot: 'platform',
      issue: '500',
      bundleMembers: ['501', '502'],
      at: now.toISOString(),
      cost: 4,
      elapsedMs: 7_200_000,
      provider: 'codex',
      model: null,
    };
    const lines = perClosedIssueLines(
      [
        sample,
        { ...sample, cost: null, elapsedMs: undefined },
        { ...sample, issue: '503', bundleMembers: undefined, cost: 3 },
      ],
      state,
      now.getTime() - 86_400_000,
      now.getTime() + 1,
    );
    expect(lines[0]).toContain(
      '2 closed issues, $2.00 cost and 1h 0m session wall time',
    );
    expect(lines[0]).toContain('2 finished sessions, 1 priced, 1 timed');
    expect(lines[1]).toContain(
      '1 closed issue, $3.00 cost and 2h 0m session wall time',
    );
  });
});

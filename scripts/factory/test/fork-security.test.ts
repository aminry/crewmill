import { expect, test } from 'vitest';
import {
  FORK_SECURITY_STATUS,
  reportForkSecurity,
} from '../collectors/fork-security.ts';
import { openPullsRest } from '../collectors/github.ts';
import { PRODUCT } from '../project.ts';
import type { RunResult, Runner } from '../runner.ts';

const { repo, labels } = PRODUCT;
const prefix = `repos/${repo}`;
const policyPath = `${prefix}/actions/permissions/fork-pr-workflows-private-repos`;
const sha = 'a'.repeat(40);
const pushed = 'b'.repeat(40);
const labelPath = (number: number) => `${prefix}/issues/${number}/labels`;
const statusPath = (head: string) => `${prefix}/statuses/${head}`;
const combinedStatusPath = (head: string) =>
  `${prefix}/commits/${head}/status?per_page=100`;

const ok = (body: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: '',
});
const failed: RunResult = { code: 1, stdout: '', stderr: 'GitHub unavailable' };

function listed(
  number: number,
  headRepo: string | null | undefined,
  head = sha,
  privateBase = true,
  baseRepo = repo,
) {
  return {
    number,
    title: 'Fixture PR',
    base: { ref: 'main', repo: { full_name: baseRepo, private: privateBase } },
    head: {
      sha: head,
      ref: 'feature',
      repo: headRepo ? { full_name: headRepo } : headRepo,
    },
    labels: [] as { name: string }[],
  };
}

function fake(initial: ReturnType<typeof listed>[]) {
  const statuses = new Map<string, object[]>();
  const reads: string[] = [];
  const writes: { endpoint: string; payload: Record<string, unknown> }[] = [];
  const refuses = new Set<string>();
  const policy: { run_workflows_from_fork_pull_requests?: boolean } = {
    run_workflows_from_fork_pull_requests: false,
  };
  const run: Runner = (command, args, options) => {
    expect(command).toBe('gh');
    if (args[1] === '-X') {
      expect(args.slice(0, 6)).toEqual([
        'api',
        '-X',
        'POST',
        args[3],
        '--input',
        '-',
      ]);
      const endpoint = args[3];
      const payload = JSON.parse(options?.input ?? '') as Record<
        string,
        unknown
      >;
      writes.push({ endpoint, payload });
      if (refuses.has(endpoint)) return failed;
      const pull = initial.find(({ number }) => endpoint === labelPath(number));
      if (pull) pull.labels.push({ name: labels.needsG6 });
      else if (endpoint.startsWith(`${prefix}/statuses/`))
        statuses.set(endpoint.split('/').at(-1)!, [payload]);
      else throw new Error(`Unexpected write: ${endpoint}`);
      return ok({});
    }

    const endpoint = args[1];
    reads.push(endpoint);
    if (refuses.has(endpoint)) return failed;
    if (endpoint === policyPath) return ok(policy);
    if (endpoint.startsWith(`${prefix}/pulls?state=open&`)) return ok(initial);
    const head = endpoint.split('/').at(-2)!;
    if (endpoint === combinedStatusPath(head)) {
      const existing = statuses.get(head) ?? [];
      return ok({ total_count: existing.length, statuses: existing });
    }
    throw new Error(`Unexpected read: ${endpoint}`);
  };
  return {
    policy,
    reads,
    refuses,
    statuses,
    writes,
    pass: () =>
      reportForkSecurity(run, repo, labels.needsG6, openPullsRest(run)),
  };
}

test('reports private fork metadata only, including draft and deleted source repos', () => {
  const draft = { ...listed(1, 'contributor/fork'), draft: true };
  const f = fake([
    draft,
    listed(2, repo.toUpperCase()),
    listed(3, 'contributor/public-fork', sha, false),
    listed(4, undefined),
    listed(5, 'contributor/other', sha, true, 'different/base'),
    listed(6, 'contributor/malformed-head', 'heads/main'),
    listed(7, null),
  ]);

  expect(f.pass()).toEqual([]);
  expect(f.writes).toEqual([
    { endpoint: labelPath(1), payload: { labels: [labels.needsG6] } },
    {
      endpoint: statusPath(sha),
      payload: {
        context: FORK_SECURITY_STATUS,
        state: 'failure',
        description: expect.stringContaining('Security CI cannot run'),
      },
    },
    { endpoint: labelPath(7), payload: { labels: [labels.needsG6] } },
  ]);
  expect(
    f.reads.filter((endpoint) => endpoint === combinedStatusPath(sha)),
  ).toHaveLength(1);
});

test('spends no additional API calls when all open heads are in the base repository', () => {
  const f = fake([listed(1, repo)]);
  expect(f.pass()).toEqual([]);
  expect(f.reads).toEqual([expect.stringContaining('/pulls?state=open')]);
  expect(f.writes).toEqual([]);
});

test('requires a definite disabled policy before applying the fallback', () => {
  const f = fake([listed(1, 'contributor/fork')]);
  f.policy.run_workflows_from_fork_pull_requests = true;
  expect(f.pass()).toEqual([]);
  delete f.policy.run_workflows_from_fork_pull_requests;
  expect(f.pass()).toEqual([
    'could not establish the private-fork Actions policy',
  ]);
  f.refuses.add(policyPath);
  expect(f.pass()).toEqual(['could not read the private-fork Actions policy']);
  expect(f.writes).toEqual([]);
});

test('repeated passes retain the label and report only a new head', () => {
  const pull = listed(1, 'contributor/fork');
  const f = fake([pull]);
  expect(f.pass()).toEqual([]);
  expect(f.pass()).toEqual([]);
  pull.head.sha = pushed;
  expect(f.pass()).toEqual([]);
  expect(f.writes.map(({ endpoint }) => endpoint)).toEqual([
    labelPath(1),
    statusPath(sha),
    statusPath(pushed),
  ]);
});

test('retries each failed write independently without reapplying a successful one', () => {
  const f = fake([
    listed(1, 'contributor/fork'),
    listed(2, 'contributor/fork', pushed),
  ]);
  f.refuses.add(labelPath(1));
  f.refuses.add(statusPath(pushed));
  expect(f.pass()).toEqual([
    '#1: could not apply the G6 label',
    '#2: could not publish the security status',
  ]);
  f.refuses.clear();
  f.writes.length = 0;
  expect(f.pass()).toEqual([]);
  expect(f.writes.map(({ endpoint }) => endpoint)).toEqual([
    labelPath(1),
    statusPath(pushed),
  ]);
});

test('leaves a failed status read for the next pass and still labels the PR', () => {
  const f = fake([listed(1, 'contributor/fork')]);
  f.refuses.add(combinedStatusPath(sha));
  expect(f.pass()).toEqual(["#1: could not read the head's security status"]);
  expect(f.writes.map(({ endpoint }) => endpoint)).toEqual([labelPath(1)]);
});

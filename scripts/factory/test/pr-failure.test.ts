import { beforeEach, expect, test, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT, PROJECT } from '../project.ts';
import { needsFix } from '../pr-failure.ts';
import type { Runner } from '../runner.ts';
import * as draft from '../pr-check-notices.ts';
import * as health from '../main-health-state.ts';
import * as revert from '../main-revert.ts';

const head = 'a'.repeat(40);
const owner = 'a1b2c3d4-0000-4000-8000-00000000f00d';
const now = new Date('2026-12-25T10:00:00Z');
const branch = 'backend-a/issue-5';
const pull = {
  number: 5,
  state: 'open',
  body: [
    `<!-- factory-owner: ${owner} -->`,
    '<!-- factory-owner-role: backend-a -->',
    `<!-- factory-owner-project: ${PROJECT.team} -->`,
  ].join('\n'),
  base: { ref: PRODUCT.base },
  head: { sha: head, ref: branch, repo: { full_name: PRODUCT.repo } },
  draft: true,
  labels: [] as { name: string }[],
};
const entry = {
  head,
  at: '2026-12-25T07:00:00Z',
  dequeued: { at: '2026-12-25T08:00:00Z', reason: 'Failed checks' },
};
const comment = { author: PRODUCT.owner, at: '2026-12-25T07:15:00Z', body: '' };
const workflow = {
  id: 77,
  head_sha: head,
  status: 'completed',
  conclusion: 'failure',
};
const check = {
  id: 33,
  head_sha: head,
  status: 'completed',
  conclusion: 'failure',
  app: { slug: 'github-actions' },
  details_url: `https://github.com/${PRODUCT.repo}/actions/runs/77/job/100`,
};
const notice = {
  runId: 33,
  attempt: 1,
  result: 'red' as const,
  complete: true,
  source: 'workflow' as const,
  workflow,
  slotRefusal: false,
  failedJobs: ['checks'],
  jobs: [],
  link: '',
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(health, 'readHealth').mockReturnValue(null);
  vi.spyOn(revert, 'classify').mockReturnValue('regression');
  vi.spyOn(draft, 'currentDraftNotice').mockReturnValue(notice);
});

function setup(cause: 'draft-red' | 'dequeue' = 'draft-red') {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('fix-') });
  const pr = structuredClone(pull);
  const receipt = structuredClone(entry);
  const report = { ...comment };
  const job = { ...check };
  const runData = { ...workflow };
  const runs = { total_count: 1, workflow_runs: [{ status: 'completed' }] };
  const calls: string[] = [];
  const run: Runner = (_command, args) => {
    const path = args[1] ?? '';
    calls.push(path);
    const result = args.some((part) => part.includes('issues/5/comments'))
      ? report
      : path.includes('check-runs/33')
        ? job
        : path.endsWith('actions/runs/77')
          ? runData
          : path.includes('actions/runs?')
            ? runs
            : pr;
    return { code: 0, stdout: JSON.stringify(result), stderr: '' };
  };
  if (cause === 'dequeue') {
    pr.draft = false;
    pr.labels = [{ name: 'dequeued' }];
  }
  const verify = () => {
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({ queue: { [PRODUCT.repo]: { 5: receipt } } }),
    );
    return needsFix(paths, now, run, 5, head, pr.head.ref, cause, owner);
  };
  return { verify, paths, calls, pr, receipt, report, runs, job, runData };
}

test.each(['draft-red', 'dequeue'] as const)(
  '%s requires the same open, owned, unheld head',
  (cause) => {
    const t = setup(cause);
    expect(t.verify()).toBe(true);
    for (const patch of [
      { number: 6 },
      { state: 'closed' },
      { draft: !t.pr.draft },
      { labels: [{ name: 'hold' }] },
      { labels: [{ name: 'queued' }] },
      { base: { ref: 'other' } },
      { head: { ...pull.head, repo: { full_name: 'elsewhere/repo' } } },
      { head: { ...pull.head, sha: 'b'.repeat(40) } },
      { head: { ...pull.head, ref: 'feature' } },
      { body: pull.body.replace(owner, 'invalid') },
      { body: pull.body.replace(PROJECT.team, 'another-team') },
      { body: pull.body.replace(owner, owner.replace('a1', 'b2')) },
      { body: pull.body.replace('backend-a', 'lead') },
    ]) {
      const was = structuredClone(t.pr);
      Object.assign(t.pr, patch);
      expect(t.verify(), JSON.stringify(patch)).toBe(false);
      Object.assign(t.pr, was);
    }
    vi.mocked(health.readHealth).mockReturnValue({
      status: 'red',
    } as ReturnType<typeof health.readHealth>);
    expect(t.verify()).toBe(false);
  },
);

test('a final red must be a complete, attributable failure, not a pending retry or a flake', () => {
  const t = setup();
  for (const patch of [
    { early: true },
    { pendingRun: 44 },
    { pendingChecks: ['test'] },
    { slotRefusal: true },
    { runId: 0 },
    { complete: false },
    { result: 'green' as const },
    { workflow: { ...workflow, conclusion: 'timed_out' } },
  ]) {
    vi.mocked(draft.currentDraftNotice).mockReturnValue({
      ...notice,
      ...patch,
    });
    expect(t.verify()).toBe(false);
  }
  expect(revert.classify).not.toHaveBeenCalled();
  vi.mocked(draft.currentDraftNotice).mockReturnValue(notice);
  vi.mocked(revert.classify).mockReturnValue('known-flake');
  expect(t.verify()).toBe(false);
  expect(revert.classify).toHaveBeenCalledWith(
    expect.any(Function),
    expect.any(Function),
    { databaseId: 77, conclusion: 'failure' },
  );
});

test('a check ID is never a workflow ID, and the linked Actions run must fail on this head', () => {
  const t = setup();
  const { workflow: unused, ...rest } = notice;
  expect(unused.id).toBe(77);
  vi.mocked(draft.currentDraftNotice).mockReturnValue({
    ...rest,
    source: 'checks',
    complete: true,
  });
  t.runData.head_sha = 'b'.repeat(40);
  expect(t.verify()).toBe(false);
  t.runData.head_sha = head;
  t.runData.status = 'in_progress';
  expect(t.verify()).toBe(false);
  t.runData.status = 'completed';
  t.job.app = { slug: 'other' };
  expect(t.verify()).toBe(false);
  t.job.app = check.app;
  t.job.details_url = 'https://other.invalid/actions/runs/77/job/100';
  expect(t.verify()).toBe(false);
  expect(revert.classify).not.toHaveBeenCalled();
  t.job.details_url = check.details_url;
  expect(t.verify()).toBe(true);
  expect(vi.mocked(revert.classify).mock.calls[0]?.[2].databaseId).toBe(77);
  expect(t.calls.join()).not.toContain('actions/runs/33');
});

test.each([
  'Failed checks',
  'Merge conflict',
  'BATCH_MAX_FAILURE_RESOLUTION_ATTEMPTS',
  'CHECKS_FAILED',
  'CONFLICT_WITH_BASE_BRANCH',
])('admission proves the head for %s', (reason) => {
  const t = setup('dequeue');
  t.receipt.dequeued.reason = reason;
  expect(t.verify()).toBe(true);
  t.receipt.head = 'b'.repeat(40);
  expect(t.verify()).toBe(false);
});

test('retry and triage signals since admission suppress a verified drop', () => {
  const t = setup('dequeue');
  t.report.body = 'Matches flaky issue #12';
  expect(t.verify()).toBe(false);
  t.report.author = 'untrusted';
  expect(t.verify()).toBe(true);
  t.report.author = PRODUCT.owner;
  t.report.at = '2026-12-25T06:59:59Z';
  expect(t.verify()).toBe(true);
  t.report.at = entry.at;
  t.report.body = 'Base branch is red';
  expect(t.verify()).toBe(false);
  t.report.body =
    '<!-- factory-area-requeue #33 -->\n<!-- factory-area-requeue-head ' +
    head +
    ' -->';
  expect(t.verify()).toBe(false);
  t.report.body = '';
  t.runs.workflow_runs[0]!.status = 'in_progress';
  expect(t.verify()).toBe(false);
  t.runs.workflow_runs[0]!.status = 'completed';
  t.receipt.dequeued.reason = 'Failed checks on the base';
  expect(t.verify()).toBe(false);
  t.receipt.dequeued.reason = 'Manual removal';
  expect(t.verify()).toBe(false);
  t.receipt.dequeued.reason = 'Checks failed';
  writeFileSync(
    join(t.paths.root, 'queue-commands.json'),
    JSON.stringify([
      {
        number: 5,
        head,
        id: 23,
        at: Date.parse(comment.at),
        command: 'requeue',
      },
    ]),
  );
  expect(t.verify()).toBe(false);
});

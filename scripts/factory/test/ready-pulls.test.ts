// The review-ready pass's reads (issue 505, item 1): the Draft checks of a
// head whoever owns it, and whether two heads carry the same change.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { draftChecksGreen, currentDraftNotice } from '../pr-check-notices.ts';
import { PRODUCT } from '../project.ts';
import { readyPulls } from '../ready-pulls.ts';
import type { Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const sha = (digit: string) => digit.repeat(40);
const pull = { number: 5, headRefOid: sha('a'), headRefName: 'feature' };

let root: string;
let file: string;
let calls: string[];
/** GitHub's answer per path, or a failure when absent. */
let answers: Record<string, unknown>;
beforeEach(() => {
  root = testTempDir('ready-pulls-');
  file = join(root, 'pr-check-notices.json');
  calls = [];
  answers = {};
});
const run: Runner = (_command, args) => {
  const path = args[1] ?? '';
  calls.push(path);
  const key = Object.keys(answers).find((prefix) => path.includes(prefix));
  return key === undefined
    ? { code: 1, stdout: '', stderr: 'unreadable' }
    : { code: 0, stdout: JSON.stringify(answers[key]), stderr: '' };
};

function draftRun(conclusion: string, number = 5) {
  answers['/actions/workflows/'] = {
    total_count: 1,
    workflow_runs: [
      {
        id: 7,
        run_attempt: 1,
        status: 'completed',
        conclusion,
        event: 'pull_request',
        head_sha: sha('a'),
        head_branch: 'feature',
        head_repository: { full_name: PRODUCT.repo },
        pull_requests: [{ number }],
      },
    ],
  };
  answers['/actions/runs/7/'] = {
    total_count: 1,
    jobs: [{ name: 'Draft checks', status: 'completed', conclusion }],
  };
}

test('a fresh red distinguishes an incomplete listing and keeps the actual workflow conclusion', () => {
  draftRun('timed_out');
  expect(currentDraftNotice(run, pull)).toMatchObject({
    complete: true,
    workflow: { id: 7, conclusion: 'timed_out' },
  });
  Object.assign(answers['/actions/workflows/']!, { total_count: 11 });
  expect(currentDraftNotice(run, pull)?.complete).toBe(false);
});

const record = (entry: Record<string, unknown>) =>
  writeFileSync(file, JSON.stringify({ [`${PRODUCT.repo}#5`]: entry }));

test('a green the check notice told for this head answers with no read', () => {
  record({ head: sha('a'), owner: 'x', result: 'green' });
  expect(draftChecksGreen(run, file, pull)).toBe(true);
  expect(calls).toEqual([]);
});

test('a red the check notice told for this head reads the head, since a later run may be green (issue 110)', () => {
  record({ head: sha('a'), owner: 'x', result: 'red' });
  draftRun('failure');
  expect(draftChecksGreen(run, file, pull)).toBe(false);
  draftRun('success');
  expect(draftChecksGreen(run, file, pull)).toBe(true);
  answers = {};
  expect(draftChecksGreen(run, file, pull)).toBe(false);
  expect(calls.filter((path) => path.includes('/workflows/'))).toHaveLength(3);
});

test('a record for another head, with no result or for another pull request, reads the head', () => {
  draftRun('success');
  for (const entry of [
    { head: sha('b'), owner: 'x', result: 'red' },
    { head: sha('a'), owner: 'x' },
  ]) {
    record(entry);
    expect(draftChecksGreen(run, file, pull)).toBe(true);
  }
  writeFileSync(
    file,
    JSON.stringify({
      [`${PRODUCT.repo}#6`]: { head: sha('a'), result: 'red' },
    }),
  );
  expect(draftChecksGreen(run, file, pull)).toBe(true);
  expect(calls.filter((path) => path.includes('/workflows/'))).toHaveLength(3);
});

test('with no record or a damaged one, the head is green only on a green Draft run of this pull request', () => {
  expect(draftChecksGreen(run, file, pull)).toBe(false);
  draftRun('success');
  expect(draftChecksGreen(run, file, pull)).toBe(true);
  writeFileSync(file, '{damaged');
  expect(draftChecksGreen(run, file, pull)).toBe(true);
  draftRun('failure');
  expect(draftChecksGreen(run, file, pull)).toBe(false);
  draftRun('success', 6);
  expect(draftChecksGreen(run, file, pull)).toBe(false);
  answers = {};
  expect(draftChecksGreen(run, file, pull)).toBe(false);
});

test('readyPulls reads the head branch and base, and asks the Draft checks with the branch', () => {
  answers['/pulls/5'] = {
    number: 5,
    state: 'open',
    body: 'text',
    head: { sha: sha('a'), ref: 'feature' },
    base: { ref: 'main' },
  };
  draftRun('success');
  const pulls = readyPulls(run, root);
  expect(pulls.read(5)).toEqual({
    body: 'text',
    head: sha('a'),
    branch: 'feature',
    base: 'main',
  });
  expect(pulls.green(5, sha('a'), 'feature')).toBe(true);
  expect(calls).toContainEqual(expect.stringContaining('branch=feature'));
  answers['/pulls/5'] = { number: 5, body: null, head: { sha: sha('a') } };
  expect(pulls.read(5)).toBeNull();
});

test('samePatch compares each head against the base, and an unreadable side is different', () => {
  const file = (patch: string) => ({
    filename: 'a.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    changes: 1,
    patch,
  });
  const compare = (head: string) =>
    `/compare/${encodeURIComponent(PRODUCT.base)}...${head}`;
  answers[compare(sha('b'))] = { files: [file('@@ -1,1 +1,2 @@\n x\n+y')] };
  answers[compare(sha('a'))] = { files: [file('@@ -3,1 +3,2 @@\n x\n+y')] };
  // A reader is one pass's: each case gets its own.
  const same = () => readyPulls(run, root).samePatch(sha('b'), sha('a'));
  // Only a base merge since: the hunk moved, the change did not.
  expect(same()).toBe(true);
  answers[compare(sha('a'))] = { files: [file('@@ -3,1 +3,2 @@\n x\n+z')] };
  expect(same()).toBe(false);
  delete answers[compare(sha('a'))];
  expect(same()).toBe(false);
  answers[compare(sha('a'))] = { files: 'none' };
  expect(same()).toBe(false);
});

describe('baseMergesOnly', () => {
  const compare = (head: string) =>
    `/compare/${encodeURIComponent(PRODUCT.base)}...${head}`;
  const commit = (digit: string, parents = 1) => ({
    sha: sha(digit),
    parents: Array.from({ length: parents }, (_, i) => ({ sha: sha(`${i}`) })),
  });
  /** The pull request's own commits at the stated head `b`, oldest first. */
  const stated = [commit('c'), commit('b')];
  const at = (head: string, commits: unknown[], total = commits.length) => {
    answers[compare(head)] = { files: [], commits, total_commits: total };
  };
  const merges = () => readyPulls(run, root).baseMergesOnly(sha('b'), sha('a'));

  test('is true when every own commit since the stated head is a merge, a conflict resolution included', () => {
    at(sha('b'), stated);
    at(sha('a'), [...stated, commit('a', 2)]);
    expect(merges()).toBe(true);
    at(sha('a'), [...stated, commit('d', 2), commit('a', 2)]);
    expect(merges()).toBe(true);
  });

  test('is false for a commit of its own since, another branch merged in, or a stated head that is not an ancestor', () => {
    at(sha('b'), stated);
    at(sha('a'), [...stated, commit('a')]);
    expect(merges()).toBe(false);
    // A branch merged in brings commits of its own with one parent.
    at(sha('a'), [...stated, commit('e'), commit('a', 2)]);
    expect(merges()).toBe(false);
    // A rebase: the stated head is no longer one of the head's own.
    at(sha('a'), [commit('c'), commit('f'), commit('a', 2)]);
    expect(merges()).toBe(false);
    at(sha('a'), [commit('b'), commit('a', 2)]);
    expect(merges()).toBe(false);
    at(sha('a'), stated);
    expect(merges()).toBe(false);
  });

  test('is false when GitHub lists fewer commits than there are, or a side is unreadable', () => {
    at(sha('b'), stated);
    at(sha('a'), [...stated, commit('a', 2)], 300);
    expect(merges()).toBe(false);
    at(sha('a'), [...stated, { sha: sha('a') }]);
    expect(merges()).toBe(false);
    delete answers[compare(sha('a'))];
    expect(merges()).toBe(false);
  });

  test("shares the compare reads with samePatch, once per head for the reader's life", () => {
    at(sha('b'), stated);
    at(sha('a'), [...stated, commit('a', 2)]);
    const pulls = readyPulls(run, root);
    pulls.samePatch(sha('b'), sha('a'));
    expect(pulls.baseMergesOnly(sha('b'), sha('a'))).toBe(true);
    expect(calls.filter((path) => path.includes('/compare/'))).toHaveLength(2);
  });
});

describe('markReady', () => {
  const node = 'PR_kwDOexample';
  const draft = (fields: Record<string, unknown> = {}) => {
    answers['/pulls/5'] = {
      number: 5,
      state: 'open',
      draft: true,
      node_id: node,
      labels: [],
      head: {
        sha: sha('a'),
        ref: 'feature',
        repo: { full_name: PRODUCT.repo },
      },
      base: { ref: 'main' },
      ...fields,
    };
  };
  const ready = (isDraft = false, head = sha('a')) => {
    answers['graphql'] = {
      data: {
        markPullRequestReadyForReview: {
          pullRequest: { number: 5, isDraft, headRefOid: head },
        },
      },
    };
  };
  const graphql = () => calls.filter((path) => path === 'graphql');

  test('marks an open draft of this head ready, confirmed on the head', () => {
    draft();
    ready();
    expect(readyPulls(run, root).markReady(5, sha('a'))).toBe(true);
    expect(graphql()).toHaveLength(1);
    ready(true);
    expect(readyPulls(run, root).markReady(5, sha('a'))).toBe(false);
    ready(false, sha('b'));
    expect(readyPulls(run, root).markReady(5, sha('a'))).toBe(false);
  });

  test.each([
    [
      'a moved head',
      { head: { sha: sha('b'), repo: { full_name: PRODUCT.repo } } },
    ],
    ['a ready pull request', { draft: false }],
    ['a closed one', { state: 'closed' }],
    ['a held one', { labels: [{ name: 'hold' }] }],
    [
      'a fork',
      { head: { sha: sha('a'), repo: { full_name: 'someone/fork' } } },
    ],
  ])('leaves %s alone, with no write', (_case, fields) => {
    draft(fields);
    ready();
    expect(readyPulls(run, root).markReady(5, sha('a'))).toBe(false);
    expect(graphql()).toEqual([]);
  });

  test('an unreadable pull request is no', () => {
    ready();
    expect(readyPulls(run, root).markReady(5, sha('a'))).toBe(false);
    expect(graphql()).toEqual([]);
  });
});

test('the head line keeps the body line ends', async () => {
  const { withHeadLine } = await import('../review-checklist.ts');
  const body = `## Self-check\r\n\r\nHead: ${sha('b')}\r\n- g5-caps: checked`;
  expect(withHeadLine(body, sha('a'))).toBe(
    `## Self-check\r\n\r\nHead: ${sha('a')}\r\n- g5-caps: checked`,
  );
  expect(withHeadLine('## Self-check\n- x', sha('a'))).toBe(
    `## Self-check\n\nHead: ${sha('a')}\n- x`,
  );
});

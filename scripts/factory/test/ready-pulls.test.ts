// The review-ready pass's reads (issue 505, item 1): the Draft checks of a
// head whoever owns it, and whether two heads carry the same change.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { draftChecksGreen } from '../pr-check-notices.ts';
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

const record = (entry: Record<string, unknown>) =>
  writeFileSync(file, JSON.stringify({ [`${PRODUCT.repo}#5`]: entry }));

test("the check notice's record for this head answers with no read", () => {
  record({ head: sha('a'), owner: 'x', result: 'green' });
  expect(draftChecksGreen(run, file, pull)).toBe(true);
  record({ head: sha('a'), owner: 'x', result: 'red' });
  expect(draftChecksGreen(run, file, pull)).toBe(false);
  expect(calls).toEqual([]);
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
  const pulls = readyPulls(run, root);
  // Only a base merge since: the hunk moved, the change did not.
  expect(pulls.samePatch(sha('b'), sha('a'))).toBe(true);
  answers[compare(sha('a'))] = { files: [file('@@ -3,1 +3,2 @@\n x\n+z')] };
  expect(pulls.samePatch(sha('b'), sha('a'))).toBe(false);
  delete answers[compare(sha('a'))];
  expect(pulls.samePatch(sha('b'), sha('a'))).toBe(false);
  answers[compare(sha('a'))] = { files: 'none' };
  expect(pulls.samePatch(sha('b'), sha('a'))).toBe(false);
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

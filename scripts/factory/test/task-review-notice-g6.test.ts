import { expect, test } from 'vitest';
import { emptyState } from '../fold.ts';
import { G6_APPROVAL, PRODUCT } from '../project.ts';
import { taskReviewNotice } from '../task-idle.ts';

const head = 'a'.repeat(40);
const other = 'b'.repeat(40);
const pulls = [
  {
    repo: PRODUCT.repo,
    number: 4139,
    head,
    draft: false,
    updated: 0,
    owner: null,
    role: null,
    branch: 'backend-b/issue-4112',
  },
] as never;

interface Live {
  comments?: string[];
  labels?: string[];
  state?: string;
  head?: string;
  down?: boolean;
}

/** A runner that answers the two reads the notice makes, from "live" GitHub. */
function runner(live: Live) {
  return ((command: string, args: string[]) => {
    const path = args[1] ?? '';
    if (live.down || command !== 'gh')
      return { code: 1, stdout: '', stderr: 'no network' };
    if (path.includes('/issues/4139/comments'))
      return {
        code: 0,
        stdout: JSON.stringify(
          (live.comments ?? []).map((body, index) => ({
            body,
            id: 100 + index,
            created_at: `2026-12-13T02:0${index}:00Z`,
            user: { login: PRODUCT.owner },
          })),
        ),
        stderr: '',
      };
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 4139,
        state: live.state ?? 'open',
        head: { sha: live.head ?? head },
        labels: (live.labels ?? []).map((name) => ({ name })),
      }),
      stderr: '',
    };
  }) as never;
}

function stateWith(fields: Record<string, unknown>) {
  const state = emptyState();
  state.subjects['pr:4139'] = {
    kind: 'pr',
    id: '4139',
    state: 'review',
    sha: head,
    fields: { g5Head: head, g5Verdict: 'APPROVE', ...fields },
  } as never;
  return state;
}

const g5 = `### G5 review of #4139 at ${head}\n\n**APPROVE**`;
const owed = stateWith({ reviewGuarded: true });
const MISSING = `#4139 at ${head}: G6 has not approved this head`;

test('the check-in names G6 beside the live G5 verdict when G6 is still owed (issue 4152)', () => {
  const notice = taskReviewNotice(runner({ comments: [g5] }), pulls, owed);
  expect(notice).toContain('Current review verdicts:');
  expect(notice).toContain(`G5 APPROVE`);
  expect(notice).toContain(MISSING);
});

test('a carried G5 approval, with no verdict on this head, still names G6 once the PR is confirmed open at the head', () => {
  expect(taskReviewNotice(runner({}), pulls, owed)).toContain(MISSING);
  expect(taskReviewNotice(runner({ state: 'closed' }), pulls, owed)).toBe('');
  expect(taskReviewNotice(runner({ head: other }), pulls, owed)).toBe('');
});

test('a live verdict or label newer than the collector state settles it', () => {
  const approved = `g6-approved ${head}`;
  // G6 approved with the label since the collector's last tick.
  const settled = taskReviewNotice(
    runner({ comments: [g5, approved], labels: [G6_APPROVAL] }),
    pulls,
    owed,
  );
  expect(settled).toContain('G6 APPROVE');
  expect(settled).not.toContain(MISSING);
  // The comment without the label does not settle it, as for Review gates.
  expect(
    taskReviewNotice(runner({ comments: [g5, approved] }), pulls, owed),
  ).toContain(MISSING);
  // G6 answered CHANGES.
  const changes = taskReviewNotice(
    runner({ comments: [g5, `g6-changes ${head}`] }),
    pulls,
    owed,
  );
  expect(changes).toContain('G6 CHANGES');
  expect(changes).not.toContain(MISSING);
  // G5 has since asked for changes: G5 is the one owed, not G6.
  const g5Changes = taskReviewNotice(
    runner({
      comments: [g5, `### G5 review of #4139 at ${head}\n\n**CHANGES**`],
    }),
    pulls,
    owed,
  );
  expect(g5Changes).toContain('G5 CHANGES');
  expect(g5Changes).not.toContain(MISSING);
});

test('the check-in says nothing about G6 when it is not needed, state is not given, or GitHub cannot be read', () => {
  const notNeeded = stateWith({ reviewGuarded: false });
  expect(
    taskReviewNotice(runner({ comments: [g5] }), pulls, notNeeded),
  ).not.toContain('G6 has not approved');
  expect(taskReviewNotice(runner({}), pulls)).toBe('');
  expect(taskReviewNotice(runner({ down: true }), pulls, owed)).toBe('');
});

import { expect, test } from 'vitest';
import {
  g6Approved,
  g6Missing,
  g6Needed,
  labelsNeedG6,
} from '../review-facts.ts';
import { G6_APPROVAL, PRODUCT } from '../project.ts';

const head = 'a'.repeat(40);
const pull = (fields: Record<string, unknown>) => ({ sha: head, fields });

test('the label half of the G6 rule is one function over the project config', () => {
  expect(labelsNeedG6([PRODUCT.labels.needsG6])).toBe(true);
  expect(labelsNeedG6([`${PRODUCT.labels.risk}billing`])).toBe(true);
  expect(labelsNeedG6(['hold', 'no-task', 42])).toBe(false);
  expect(labelsNeedG6([])).toBe(false);
});

test('G6 is needed by a label or by the paths the collector read, and unknown while they are unread', () => {
  expect(g6Needed(pull({ labels: [PRODUCT.labels.needsG6] }))).toBe(true);
  expect(g6Needed(pull({ reviewGuarded: true }))).toBe(true);
  expect(g6Needed(pull({ reviewGuarded: false, labels: [] }))).toBe(false);
  expect(g6Needed(pull({ reviewGuarded: null }))).toBeNull();
  expect(g6Needed(pull({}))).toBeNull();
  // A label wins over a clear path read.
  expect(
    g6Needed(pull({ reviewGuarded: false, labels: [PRODUCT.labels.needsG6] })),
  ).toBe(true);
});

test('G6 is missing only when needed and not approved on this head the way Review gates counts it', () => {
  const approved = { reviewGuarded: true, g6Head: head, labels: [G6_APPROVAL] };
  expect(g6Missing(pull({ reviewGuarded: true }))).toBe(true);
  expect(g6Missing(pull(approved))).toBe(false);
  // The comment without the g6-approved label does not satisfy the gate.
  expect(g6Missing(pull({ ...approved, labels: [] }))).toBe(true);
  expect(g6Missing(pull({ ...approved, g6Head: 'b'.repeat(40) }))).toBe(true);
  expect(g6Missing(pull({ reviewGuarded: false }))).toBe(false);
  expect(g6Missing(pull({ reviewGuarded: null }))).toBe(false);
});

test('G6 is not asked again for a head it already answered CHANGES on', () => {
  const review = (head: string, word: string) => ({
    head,
    reviewer: 'G6',
    word,
    at: '2026-12-13T02:00:00Z',
    id: 7,
  });
  const owed = { reviewGuarded: true };
  expect(
    g6Missing(pull({ ...owed, headReviews: [review(head, 'CHANGES')] })),
  ).toBe(false);
  // CHANGES on an older head, or G5's CHANGES, is not G6's answer on this one.
  expect(
    g6Missing(
      pull({ ...owed, headReviews: [review('b'.repeat(40), 'CHANGES')] }),
    ),
  ).toBe(true);
  expect(
    g6Missing(
      pull({
        ...owed,
        headReviews: [{ ...review(head, 'CHANGES'), reviewer: 'G5' }],
      }),
    ),
  ).toBe(true);
});

test('a carried G6 approval counts only with its label, the head it carries to and the approved head recorded', () => {
  const approved = 'b'.repeat(40);
  const carried = (fields: Record<string, unknown>) =>
    pull({
      reviewGuarded: true,
      g6Head: approved,
      labels: [G6_APPROVAL],
      reviewCarry: { head, g6: approved },
      ...fields,
    });
  expect(g6Missing(carried({}))).toBe(false);
  // No approval label: the carry is not trusted.
  expect(g6Missing(carried({ labels: [] }))).toBe(true);
  // The carry is for another head.
  expect(
    g6Missing(carried({ reviewCarry: { head: 'c'.repeat(40), g6: approved } })),
  ).toBe(true);
  // The recorded G6 head moved off the carried approval.
  expect(g6Missing(carried({ g6Head: 'd'.repeat(40) }))).toBe(true);
});

test('G6 approval needs a valid head, the comment for it and the label', () => {
  const fields = { g6Head: head, labels: [G6_APPROVAL] };
  expect(g6Approved({ sha: head, fields })).toBe(true);
  expect(g6Approved({ sha: head, fields: { ...fields, labels: [] } })).toBe(
    false,
  );
  expect(g6Approved({ sha: 'b'.repeat(40), fields })).toBe(false);
  // No head on either side is not a match.
  expect(g6Approved({ sha: null, fields: { labels: [G6_APPROVAL] } })).toBe(
    false,
  );
  expect(
    g6Approved({
      sha: 'abc',
      fields: { g6Head: 'abc', labels: [G6_APPROVAL] },
    }),
  ).toBe(false);
});

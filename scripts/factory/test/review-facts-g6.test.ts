import { expect, test } from 'vitest';
import {
  g5Missing,
  g5Needed,
  g6Approved,
  g6Missing,
  g6Needed,
  gatesApproved,
  hasObjectingReview,
  isObjectingG5Verdict,
  labelsNeedG6,
  observedReviewGates,
  reviewFreeOf,
} from '../review-facts.ts';
import { G6_APPROVAL, PRODUCT } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';

function policyOf(policy?: ReviewPolicy) {
  const review: ProjectFile['review'] = {
    g6Approval: G6_APPROVAL,
    roles: {
      g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
      g6: {
        label: 'security',
        header: 'g6-{verdict} {head}',
        verdicts: {
          APPROVE: 'approved',
          CHANGES: 'changes',
          WITHDRAWN: 'withdrawn',
        },
      },
    },
    exempt: [{ source: '^docs/', flags: '' }],
    scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
    ...(policy ? { policy } : {}),
  };
  return compiledReviewPolicy(review);
}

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

test('observedReviewGates validates gate lists and fails closed on unknown values', () => {
  expect(observedReviewGates([])).toEqual([]);
  expect(observedReviewGates(['g6', 'g5', 'g6'])).toEqual(['g5', 'g6']);
  expect(observedReviewGates(null)).toBeNull();
  expect(observedReviewGates(['g5', 'g9'])).toBeNull();
  expect(observedReviewGates('g6')).toBeNull();
});

test('explicit G6-only policy never asks for G5 and marks empty-gate and G6-approved heads approved', () => {
  const freeze = policyOf({
    maxRounds: 2,
    default: ['g6'],
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
        gates: [],
      },
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  });

  // Empty-gate PR: neither G5 nor G6 required, approved without verdicts.
  const docs = pull({ reviewGates: [], reviewGuarded: false, labels: [] });
  expect(g5Needed(docs, freeze)).toBe(false);
  expect(g6Needed(docs, freeze)).toBe(false);
  expect(g5Missing(docs, freeze)).toBe(false);
  expect(g6Missing(docs, freeze)).toBe(false);
  expect(gatesApproved(docs, freeze)).toBe(true);

  // Explicit G6 label still requires G6 even when paths matched an empty class.
  const labelledDocs = pull({
    reviewGates: [],
    reviewGuarded: false,
    labels: [PRODUCT.labels.needsG6],
  });
  expect(g6Needed(labelledDocs, freeze)).toBe(true);
  expect(g6Missing(labelledDocs, freeze)).toBe(true);
  expect(gatesApproved(labelledDocs, freeze)).toBe(false);

  // Code PR: G6 required, G5 never required.
  const code = pull({ reviewGates: ['g6'], reviewGuarded: true, labels: [] });
  expect(g5Needed(code, freeze)).toBe(false);
  expect(g6Needed(code, freeze)).toBe(true);
  expect(g6Missing(code, freeze)).toBe(true);
  expect(gatesApproved(code, freeze)).toBe(false);

  const codeApproved = pull({
    reviewGates: ['g6'],
    reviewGuarded: true,
    g6Head: head,
    labels: [G6_APPROVAL],
  });
  expect(g6Missing(codeApproved, freeze)).toBe(false);
  expect(gatesApproved(codeApproved, freeze)).toBe(true);

  // Unread paths fail closed until paths are observed or default gate (G6) approves.
  const unread = pull({
    reviewGates: null,
    reviewGuarded: null,
    labels: [],
  });
  expect(g5Needed(unread, freeze)).toBe(false);
  expect(g6Needed(unread, freeze)).toBeNull();
  expect(gatesApproved(unread, freeze)).toBe(false);
  // Legacy cutover (reviewGuarded: false with no reviewGates) or malformed
  // reviewGates paired with reviewGuarded: false must fail closed, never open.
  const legacyCutover = pull({
    reviewGates: null,
    reviewGuarded: false,
    labels: [],
  });
  expect(g6Needed(legacyCutover, freeze)).toBeNull();
  expect(gatesApproved(legacyCutover, freeze)).toBe(false);
  const malformedWithFalse = pull({
    reviewGates: ['bad'],
    reviewGuarded: false,
    labels: [],
  });
  expect(g6Needed(malformedWithFalse, freeze)).toBeNull();
  expect(gatesApproved(malformedWithFalse, freeze)).toBe(false);
  expect(
    gatesApproved(
      pull({
        reviewGates: null,
        reviewGuarded: null,
        g6Head: head,
        labels: [G6_APPROVAL],
      }),
      freeze,
    ),
  ).toBe(true);
});

test('explicit two-gate policy with empty-gate class distinguishes docs, G5-only, two-gate and unread heads', () => {
  const mixed = policyOf({
    maxRounds: 2,
    default: ['g5', 'g6'],
    classes: [
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
      { name: 'ui', paths: [{ source: '^src/ui/', flags: '' }], gates: ['g5'] },
    ],
  });
  const g5Ok = { g5Head: head, g5Verdict: 'APPROVE' };
  const g6Ok = { g6Head: head, labels: [G6_APPROVAL] };

  expect(gatesApproved(pull({ reviewGates: [] }), mixed)).toBe(true);
  expect(g5Needed(pull({ reviewGates: [] }), mixed)).toBe(false);
  expect(g6Needed(pull({ reviewGates: [] }), mixed)).toBe(false);

  expect(g5Needed(pull({ reviewGates: ['g5'] }), mixed)).toBe(true);
  expect(g6Needed(pull({ reviewGates: ['g5'] }), mixed)).toBe(false);
  expect(g5Missing(pull({ reviewGates: ['g5'] }), mixed)).toBe(true);
  expect(gatesApproved(pull({ reviewGates: ['g5'] }), mixed)).toBe(false);
  expect(gatesApproved(pull({ reviewGates: ['g5'], ...g5Ok }), mixed)).toBe(
    true,
  );

  expect(
    gatesApproved(pull({ reviewGates: ['g5', 'g6'], ...g5Ok }), mixed),
  ).toBe(false);
  expect(
    gatesApproved(pull({ reviewGates: ['g5', 'g6'], ...g5Ok, ...g6Ok }), mixed),
  ).toBe(true);

  // Unread or invalid reviewGates fails closed to requiring both default gates.
  expect(g5Needed(pull({ reviewGates: null }), mixed)).toBeNull();
  expect(gatesApproved(pull({ reviewGates: null, ...g5Ok }), mixed)).toBe(
    false,
  );
  expect(gatesApproved(pull({ reviewGates: ['bad'], ...g5Ok }), mixed)).toBe(
    false,
  );
  expect(
    gatesApproved(pull({ reviewGates: null, ...g5Ok, ...g6Ok }), mixed),
  ).toBe(true);

  // Legacy default requires G5 always and G6 only when reviewGuarded or labelled.
  const legacy = policyOf();
  expect(g5Needed(pull({}), legacy)).toBe(true);
  expect(gatesApproved(pull({ ...g5Ok }), legacy)).toBe(true);
  expect(gatesApproved(pull({ ...g5Ok, reviewGuarded: true }), legacy)).toBe(
    false,
  );
  expect(
    gatesApproved(pull({ ...g5Ok, ...g6Ok, reviewGuarded: true }), legacy),
  ).toBe(true);

  // guardedPathsFloor keeps G6 possible even when default omits g6.
  const g5WithFloor = policyOf({
    maxRounds: 2,
    default: ['g5'],
    guardedPathsFloor: true,
    classes: [],
  });
  expect(g6Needed(pull({ reviewGates: ['g5', 'g6'] }), g5WithFloor)).toBe(true);
  expect(g6Missing(pull({ reviewGates: ['g5', 'g6'] }), g5WithFloor)).toBe(
    true,
  );
  expect(
    gatesApproved(pull({ reviewGates: ['g5', 'g6'], ...g5Ok }), g5WithFloor),
  ).toBe(false);
  expect(
    gatesApproved(
      pull({ reviewGates: ['g5', 'g6'], ...g5Ok, ...g6Ok }),
      g5WithFloor,
    ),
  ).toBe(true);
  expect(g6Needed(pull({ reviewGates: ['g5'] }), g5WithFloor)).toBe(false);
  expect(
    gatesApproved(pull({ reviewGates: ['g5'], ...g5Ok }), g5WithFloor),
  ).toBe(true);
  expect(g6Needed(pull({ reviewGates: null }), g5WithFloor)).toBeNull();
  expect(gatesApproved(pull({ reviewGates: null, ...g5Ok }), g5WithFloor)).toBe(
    false,
  );

  // Even when every policy class names g5, an observed empty reviewGates list
  // (from a passing review-free check) satisfies G5.
  expect(g5Needed(pull({ reviewGates: [] }), g5WithFloor)).toBe(false);
  expect(gatesApproved(pull({ reviewGates: [] }), g5WithFloor)).toBe(true);
});

test('reviewFreeOf accepts only single-line review-free class lists', () => {
  expect(reviewFreeOf('review-free: operations')).toBe('operations');
  expect(reviewFreeOf('review-free: docs, operations\n')).toBe(
    'docs, operations',
  );
  expect(reviewFreeOf('The reviews #12 needs approve ' + head + '.')).toBe(
    undefined,
  );
  expect(
    reviewFreeOf('review-free: operations\n- G5 carried from ' + head),
  ).toBe(undefined);
  expect(reviewFreeOf('review-free: ')).toBe(undefined);
  expect(reviewFreeOf('review-free: Operations')).toBe(undefined);
  expect(reviewFreeOf('review-free: ops; rm -rf /')).toBe(undefined);
  expect(reviewFreeOf('')).toBe(undefined);
  // Bounded class count and length prevent oversized text entering fold state.
  expect(
    reviewFreeOf(
      'review-free: ' +
        Array.from({ length: 21 }, (_, i) => `c-${i}`).join(', '),
    ),
  ).toBe(undefined);
  expect(
    reviewFreeOf(
      'review-free: ' +
        Array.from({ length: 15 }, () => 'a'.repeat(38)).join(', '),
    ),
  ).toBe(undefined);
});

test('hasObjectingReview and isObjectingG5Verdict block CHANGES/UNKNOWN and allow APPROVE/WITHDRAWN', () => {
  const older = 'b'.repeat(40);
  const makeComment = (body: string, id: number, author = PRODUCT.owner) => ({
    id,
    author,
    body,
    createdAt: '2026-12-20T10:00:00Z',
  });
  expect(isObjectingG5Verdict(undefined)).toBe(false);
  expect(isObjectingG5Verdict('APPROVE')).toBe(false);
  expect(isObjectingG5Verdict('WITHDRAWN')).toBe(false);
  expect(isObjectingG5Verdict('CHANGES')).toBe(true);
  expect(isObjectingG5Verdict('UNKNOWN')).toBe(true);

  expect(hasObjectingReview(42, head, PRODUCT.owner, [])).toBe(false);
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(`### G5 review of #42 at ${head}\n\n**CHANGES**`, 1),
    ]),
  ).toBe(true);
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(`### G5 review of #42 at ${older}\n\n**CHANGES**`, 1),
    ]),
  ).toBe(true);
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(`### G5 review of #42 at ${head}\n\n**WITHDRAWN**`, 1),
    ]),
  ).toBe(false);
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(`g6-changes ${head}`, 1),
    ]),
  ).toBe(true);
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(`g6-changes ${older}`, 1),
    ]),
  ).toBe(true);
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(`g6-changes ${older}`, 1),
      makeComment(`g6-withdrawn ${older}`, 2),
    ]),
  ).toBe(false);
  // Untrusted author comments never count as objecting reviewer verdicts.
  expect(
    hasObjectingReview(42, head, PRODUCT.owner, [
      makeComment(
        `### G5 review of #42 at ${head}\n\n**CHANGES**`,
        1,
        'stranger',
      ),
      makeComment(`g6-changes ${head}`, 2, 'stranger'),
    ]),
  ).toBe(false);
});

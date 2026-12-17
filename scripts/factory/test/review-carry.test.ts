import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { G6_APPROVAL } from '../project.ts';
import {
  carryDecisionAt,
  carryDecisionOf,
  type CarryOutcome,
  carryText,
  refusedCarries,
} from '../review-facts.ts';

// product issue 4869: the product gate's carry check says, per reviewer,
// whether an approval of an earlier head carried to the head and why not.

const head = 'c'.repeat(40);
const g5From = 'a'.repeat(40);
const g6From = 'b'.repeat(40);

// The same lines are checked into the product, whose gate
// (scripts/train/review-gates.ts, carryLine) must write them as listed.
const cases: {
  name: string;
  line: string;
  parsed: { reviewer: 'g5' | 'g6'; outcome: CarryOutcome };
}[] = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/carry-line-cases.json'),
    'utf8',
  ),
);

test.each(cases)('shared carry line: $name', ({ line, parsed }) => {
  expect(
    carryDecisionOf(head, `Whether the approvals carry.\n${line}`),
  ).toEqual({ head, [parsed.reviewer]: parsed.outcome });
});

test('a summary gives each reviewer its first line, and nothing it cannot read', () => {
  const summary = [
    'Whether the approvals of earlier heads carry.',
    `- G5 not carried from ${g5From} [patch a.ts]: a.ts changes`,
    `- G5 carried from ${g5From}`,
    `- G6 carried from ${head}`,
    `- G6 not carried from ${g6From.slice(0, 39)} [patch]: short`,
    `- G6 not carried from ${g6From} [Patch]: an upper-case kind`,
    `- G6 not carried from ${g6From} [patch a b]: a file with a space`,
    `- G6 not carried from ${g6From} [patch a.ts] a missing colon`,
    ` - G6 carried from ${g6From}`,
  ].join('\n');
  expect(carryDecisionOf(head, summary)).toEqual({
    head,
    g5: { from: g5From, carried: false, code: 'patch', file: 'a.ts' },
  });
  expect(carryDecisionOf(head, 'nothing here')).toBeUndefined();
  expect(carryDecisionOf('not a sha', `- G5 carried from ${g5From}`)).toBe(
    undefined,
  );
  // A kind the factory does not know yet is kept, and said as such.
  const future = carryDecisionOf(
    head,
    `- G5 not carried from ${g5From} [submodule]: a submodule moved`,
  );
  expect(future?.g5).toEqual({
    from: g5From,
    carried: false,
    code: 'submodule',
  });
  expect(carryText('g5', future!.g5!)).toBe(
    'G5 not carried from aaaaaaaa: a difference of kind submodule; see the carry check',
  );
});

test('each kind of refusal is said in the factory’s words', () => {
  const said = (code: string, file?: string) =>
    carryText('g6', {
      from: g6From,
      carried: false,
      code,
      ...(file ? { file } : {}),
    });
  expect(carryText('g5', { from: g5From, carried: true })).toBe(
    'G5 carried from aaaaaaaa',
  );
  expect(said('patch', 'apps/web/src/App.tsx')).toBe(
    "G6 not carried from bbbbbbbb: a file's patch changed (apps/web/src/App.tsx)",
  );
  expect(said('binary', 'apps/web/e2e/visual/editor.png')).toBe(
    'G6 not carried from bbbbbbbb: a file without a patch changed its content or mode (apps/web/e2e/visual/editor.png)',
  );
  expect(said('clean-merge')).toBe(
    'G6 not carried from bbbbbbbb: Git did not prove the head a clean merge of the approved one',
  );
  expect(said('files', 'docs/a.md')).toContain('changes other files');
  expect(said('status', 'docs/a.md')).toContain("a file's status changed");
  expect(said('compare')).toContain('GitHub would not compare');
});

test('a review_carry field counts only for its own head and only as the gate writes it', () => {
  const refused = { from: g5From, carried: false, code: 'patch', file: 'a.ts' };
  expect(carryDecisionAt({ head, g5: refused }, head)).toEqual({
    head,
    g5: refused,
  });
  expect(carryDecisionAt({ head, g5: refused }, 'd'.repeat(40))).toBe(
    undefined,
  );
  expect(carryDecisionAt(null, head)).toBeUndefined();
  expect(carryDecisionAt({ head, g5: refused }, null)).toBeUndefined();
  for (const bad of [
    { ...refused, from: 'short' },
    { ...refused, code: 'Patch' },
    { ...refused, file: 'a b.ts' },
    { ...refused, file: 'x'.repeat(201) },
    { ...refused, carried: 'no' },
    'carried',
  ])
    expect(carryDecisionAt({ head, g5: bad }, head)).toBeUndefined();
  // A bad entry for one reviewer leaves the other's.
  expect(
    carryDecisionAt(
      {
        head,
        g5: { from: 'short', carried: true },
        g6: { from: g6From, carried: true },
      },
      head,
    ),
  ).toEqual({ head, g6: { from: g6From, carried: true } });
});

test('a refusal stops being shown once its reviewer approves the head itself', () => {
  const pull = (fields: Record<string, unknown>) => ({
    sha: head,
    fields: {
      review_carry: {
        head,
        g5: { from: g5From, carried: false, code: 'patch', file: 'a.ts' },
        g6: { from: g6From, carried: false, code: 'clean-merge' },
      },
      ...fields,
    },
  });
  const both = [
    "G5 not carried from aaaaaaaa: a file's patch changed (a.ts)",
    'G6 not carried from bbbbbbbb: Git did not prove the head a clean merge of the approved one',
  ];
  expect(refusedCarries(pull({ g5Head: g5From, g6Head: g6From }))).toEqual(
    both,
  );
  expect(refusedCarries(pull({ g5Head: head, g5Verdict: 'APPROVE' }))).toEqual([
    both[1],
  ]);
  // Another verdict on the head leaves the earlier approval refused.
  for (const verdict of ['CHANGES', 'WITHDRAWN', undefined])
    expect(refusedCarries(pull({ g5Head: head, g5Verdict: verdict }))).toEqual(
      both,
    );
  // G6 approves a head the way Review gates counts it: the comment and the label.
  expect(refusedCarries(pull({ g6Head: head }))).toEqual(both);
  expect(
    refusedCarries(
      pull({
        g5Head: head,
        g5Verdict: 'APPROVE',
        g6Head: head,
        labels: [G6_APPROVAL],
      }),
    ),
  ).toEqual([]);
  // A carried approval is not a refusal, and another head's record says nothing.
  expect(
    refusedCarries({
      sha: head,
      fields: { review_carry: { head, g5: { from: g5From, carried: true } } },
    }),
  ).toEqual([]);
  expect(refusedCarries({ ...pull({}), sha: 'd'.repeat(40) })).toEqual([]);
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { type ChangedFile, changeDifference } from '../patch-comparison.ts';

// The product's Review gates (scripts/train/review-gates.ts in the product
// repository) holds the same file, test for test: the two comparisons must
// give one answer (issue 4868). Change both copies together.
const cases: {
  name: string;
  approved: { head: string; change: ChangedFile[] };
  head: { head: string; change: ChangedFile[] };
  difference: string | null;
}[] = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/change-difference-cases.json'),
    'utf8',
  ),
);

test.each(cases)('shared case: $name', (one) => {
  expect(changeDifference(one.approved, one.head)).toBe(
    one.difference ?? undefined,
  );
});

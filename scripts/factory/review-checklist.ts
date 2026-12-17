// What each gate checks, in one list: the reviewer's prompt and the builder's
// self-check read the same items, so a builder looks for what will be asked.
import type { Reviewer } from './review-request.ts';

export interface ChecklistItem {
  id: string;
  text: string;
  /** Which changed paths the prompt lists this item for; absent means always. */
  paths?: RegExp;
}

export const CHECKLIST: Record<Reviewer, readonly ChecklistItem[]> = {
  g5: [
    {
      id: 'g5-criteria',
      text: 'Every completion criterion the change claims is met, and behaviour a user sees is proven on real inputs: fixtures prove plumbing only.',
    },
    {
      id: 'g5-proof-plan',
      text: 'The proof plan was carried out and each line has its evidence.',
    },
    {
      id: 'g5-defects',
      text: 'The patch is read for defects: errors, edge cases, concurrency, state left by a failure and, for a UI change, the screens themselves.',
    },
    {
      id: 'g5-assertions',
      text: 'No assertion is weakened or removed and no test skipped without a named approval, and new behaviour has a test that fails without the change.',
    },
    {
      id: 'g5-caps',
      text: 'A changed cap or limit rises only by the measured amount, stated in the body.',
    },
    {
      id: 'g5-checks',
      text: 'Lint, typecheck and the tests of the touched code ran, and the checks of this head are green or their state is stated.',
    },
  ],
  g6: [
    {
      id: 'g6-boundaries',
      text: 'Review only the affected guarded behavior. Enumerate trust boundaries, failure paths and the checks that enforce them. Use the repository review guidance when more detail is needed.',
    },
    {
      id: 'g6-authorization',
      text: 'Check caller identity, tenant and object scoping and failures at each authorization boundary. Check operations on user data and handling of untrusted inputs.',
      paths:
        /auth|oauth|session|permission|sharing|billing|public|upload|import|worker|migrat/i,
    },
    {
      id: 'g6-execution',
      text: 'Check provenance of executed code and inputs, identities and scopes on writes, failure behavior of gates and cleanup, and retry and concurrent-operation safety.',
      paths: /\.github|scripts\/|\.factory|wrangler|deploy|runner/i,
    },
    {
      id: 'g6-tests',
      text: 'Match each guarded invariant to a distinct assertion. If a specific doubt requires a targeted run, isolate it and identify the doubt in the verdict.',
      paths: /\/test\/|\.test\.|review|gate|auth|perm|delete|migrat|runner/i,
    },
  ],
};

const itemsFor = (gates: readonly Reviewer[]) =>
  gates.flatMap((gate) => CHECKLIST[gate]);

export const SELF_CHECK_HEADING = '## Self-check';

/** The section a builder fills in for one head. */
export function selfCheckTemplate(
  gates: readonly Reviewer[],
  head: string,
): string {
  return [
    SELF_CHECK_HEADING,
    '',
    `Head: ${head}`,
    '',
    ...itemsFor(gates).map((item) => `- ${item.id}: <what you checked>`),
  ].join('\n');
}

export function checklistText(
  gates: readonly Reviewer[],
  head: string,
): string {
  return [
    'Check your diff against every item, as the reviewers will, and fix what you find before you ask.',
    '',
    ...itemsFor(gates).map((item) => `- ${item.id}: ${item.text}`),
    '',
    'Then record the result in the pull request body, one line per item (an item that does not apply says why):',
    '',
    selfCheckTemplate(gates, head),
  ].join('\n');
}

function selfCheckSection(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) =>
    /^#{1,6}\s+self-check\s*$/i.test(line),
  );
  if (start < 0) return [];
  const depth = /^#+/.exec(lines[start]!)![0].length;
  const heading = new RegExp(`^#{1,${depth}}\\s`);
  const end = lines.findIndex((line, i) => i > start && heading.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** What the body's self-check still lacks for this head; empty when complete. */
export function selfCheckMissing(
  body: string | null | undefined,
  gates: readonly Reviewer[],
  head: string,
): string[] {
  const lines = selfCheckSection(body ?? '');
  if (!lines.length) return [`a ${SELF_CHECK_HEADING} section`];
  const missing = lines.some((line) =>
    new RegExp(`^Head:\\s*\`?${head}\`?\\s*$`).test(line),
  )
    ? []
    : [`the line "Head: ${head}"`];
  for (const { id } of itemsFor(gates)) {
    const result = new RegExp(
      `^\\s*[-*]\\s+(?:\\[[ xX]\\]\\s+)?${id}:\\s*[^\\s<]`,
    );
    if (!lines.some((line) => result.test(line))) missing.push(id);
  }
  return missing;
}

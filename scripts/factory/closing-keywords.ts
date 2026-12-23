// GitHub closes every issue in a pull request's closing references when it
// lands: closing keywords anywhere in the body ("will close #N" in prose too)
// and manual links. A pull request that declares an issue only as `Part of`,
// `Refs:` or `No-task:` must not close it: one interface pull request's body said
// "full implementation PR will close #12", and its landing closed #12 while the
// full pull request was still a red draft (issue 505).
import { maskedProse } from '../train/fixed-issues.ts';

const PARTIAL = /^ {0,3}(?:[-*][ \t]+)?(?:No-task:|Part of\b|Refs?:)/i;
const FIXES = /^ {0,3}(?:[-*][ \t]+)?Fixes:/i;
// A bare `#N` or `issue N`; `owner/repo#N` names another repository's issue.
const NUMBER = /(?:(?<![\w/.-])#|\bissue[ \t]+#?)([1-9]\d{0,6})\b/gi;

function numbers(line: string): number[] {
  return [...line.matchAll(NUMBER)].map((match) => Number(match[1]));
}

/** The issues a body names on a `Part of`, `Refs:` or `No-task:` line and on no `Fixes:` line. */
export function partialIssues(body: string | null | undefined): Set<number> {
  const partial = new Set<number>();
  const fixed = new Set<number>();
  // As `issuesClosedBy` reads it: comments, code and quotes are not declarations.
  for (const line of maskedProse(body ?? '').split(/\r?\n/)) {
    if (FIXES.test(line)) for (const n of numbers(line)) fixed.add(n);
    else if (PARTIAL.test(line)) for (const n of numbers(line)) partial.add(n);
  }
  for (const n of fixed) partial.delete(n);
  return partial;
}

/** The issues GitHub would close on landing that the body declares only as partial, ascending. */
export function closesPartial(
  body: string | null | undefined,
  closing: readonly number[] | undefined,
): number[] {
  if (!closing?.length) return [];
  const partial = partialIssues(body);
  return [...new Set(closing.filter((n) => partial.has(n)))].sort(
    (a, b) => a - b,
  );
}

/** Why the factory will not queue such a pull request. */
export function closesPartialReason(issues: readonly number[]): string {
  const named = issues.map((n) => `#${n}`).join(', ');
  return `GitHub would close ${named} when this lands, though the body declares it only as Part of, Refs or No-task: a "close", "fix" or "resolve" before ${named} anywhere in the body (or a manual Development link) is a closing reference. Rephrase that wording (for example "the full pull request finishes ${named}") or remove the link, then push or edit the body.`;
}

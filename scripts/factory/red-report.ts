// What a red CI run's job logs say: the failing tests, and the open `flaky`
// issue that names them.

/**
 * The failing tests in a CI log: Vitest's `FAIL file > name` lines and
 * Playwright's numbered failures, ANSI colour removed. A job log from the API
 * also starts every line with its time, which is removed too.
 */
export function failingTests(log: string): string[] {
  const plain = log
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /gm, '');
  const found = new Set<string>();
  for (const match of plain.matchAll(
    /\bFAIL\s+(?:[A-Za-z0-9_.-]+\s+)?(\S+\.(?:test|spec)\.\w+)(?: > (.+))?$/gm,
  ))
    found.add(match[2] ? `${match[1]} > ${match[2].trim()}` : match[1]!);
  for (const match of plain.matchAll(
    /^\s+\d+\) \[[\w-]+\] › (\S+?):\d+(?::\d+)? › (.+)$/gm,
  ))
    found.add(`${match[1]} > ${match[2]!.trim()}`);
  return [...found];
}

export interface FlakyIssue {
  number: number;
  title: string;
  body: string;
}

/** The open `flaky` issue that names every failing test, or none. */
export function matchFlake(
  tests: string[],
  issues: FlakyIssue[],
): number | null {
  if (!tests.length) return null;
  for (const issue of issues) {
    const text = `${issue.title}\n${issue.body}`;
    const named = (test: string) => {
      const [file, name] = test.split(' > ');
      return (
        text.includes(test) ||
        (name !== undefined && text.includes(name)) ||
        (file !== undefined && name === undefined && text.includes(file))
      );
    };
    if (tests.every(named)) return issue.number;
  }
  return null;
}

// The issues a pull request says it fixes. A module of its own, so the factory's
// landing pass can read it without the train code behind merge-checks.ts.

function bodyProse(body: string, omit: (match: string) => string = () => '') {
  return (
    body
      .replace(/<!--[\s\S]*?(?:-->|$)/g, omit)
      .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1|(?![\s\S]))/gm, omit)
      // A code span may run over the lines of one paragraph.
      .replace(/(`+)(?:(?!\r?\n[ \t]*\r?\n)[\s\S])*?\1/g, omit)
      // A quote runs on over unmarked lines until a blank one.
      .replace(/^ {0,3}>.*(?:\r?\n(?![ \t]*\r?$).+)*/gm, omit)
  );
}

/** A body with HTML comments, code and quotes blanked in place (line numbers kept). */
export function maskedProse(body: string): string {
  return bodyProse(body, (part) => part.replace(/[^\r\n]/g, ' '));
}

/** Exact directives in prose, with quoted text and code masked in place. */
export function fixedIssueLines(body: string, line: RegExp): number[] {
  const prose = bodyProse(body, (part) => part.replace(/[^\r\n]/g, ' '));
  const issues = prose
    .split(/\r?\n/)
    .map((text) => Number(line.exec(text)?.[1]));
  return [
    ...new Set(
      issues.filter((issue) => Number.isSafeInteger(issue) && issue > 0),
    ),
  ];
}

/** The issues marked for manual closure with a `Fixes: issue N` line. */
export function fixedIssues(body: string): number[] {
  return manualFixes(bodyProse(body));
}

function manualFixes(said: string): number[] {
  const lines = said.matchAll(/^Fixes: issue ([1-9]\d{0,6})\.?[ \t]*\r?$/gm);
  return [...new Set([...lines].map((match) => Number(match[1])))];
}

/** The manual and GitHub closing references to issues in this repository. */
export function issuesClosedBy(body: string, repository: string): number[] {
  const prose = bodyProse(body);
  const issues = new Set(manualFixes(prose));
  const keywords =
    /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?[ \t]+(?:([\w.-]+\/[\w.-]+))?#([1-9]\d{0,6})\b/gi;
  const local = repository.toLowerCase();
  for (const line of prose.split('\n')) {
    if (/^(?: {4}|\t)/.test(line)) continue;
    for (const [, target, number] of line.matchAll(keywords)) {
      if (!target || target.toLowerCase() === local) issues.add(Number(number));
    }
  }
  return [...issues];
}

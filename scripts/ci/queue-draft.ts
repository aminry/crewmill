// Mergify's merge-queue draft text, read the same way by Factory CI
// (contract-projects.ts, which checks out only scripts/ci) and by the
// installation (queue-members.ts, contract-runs.ts). The tests pin each form
// to real drafts: scripts/factory/test/queue-title.test.ts and
// scripts/ci/test/contract-projects.test.ts.

/**
 * The pull requests a queue draft's title says it checks; the rest are queued
 * ahead ("stacked on #3 and #4"). Mergify titles a draft of one
 * "merge queue: checking #1 on main (...)" and a batch
 * "merge queue: checking #1 + #2 + #3 together on main (...)" (Mergify's batch
 * drafts on public repositories, 2026-12-11 to 12-13), and since 2026-12-22
 * names the batch first: "merge queue: batch <name> checking #1 on main (...)"
 * or "merge queue: batch <name> checking #1 + #2 together on main (...)".
 */
export function namedByTitle(title: string): number[] {
  const named =
    /^merge queue: (?:batch [a-z0-9-]+ )?checking ((?:#\d+(?: \+ |, | and )?)+)/.exec(
      title,
    );
  return [...new Set(named?.[1]!.match(/\d+/g)?.map(Number))];
}

/**
 * The pull requests a queue draft's title says are queued ahead of its batch
 * ("..., stacked on #3", "stacked on #3 and #4", "stacked on #3, #4 and #5"),
 * for a title namedByTitle reads.
 */
export function stackedByTitle(title: string): number[] {
  if (!namedByTitle(title).length) return [];
  const ahead = /, stacked on ((?:#\d+(?:, | and )?)+)$/.exec(title);
  return [...new Set(ahead?.[1]!.match(/\d+/g)?.map(Number))];
}

/**
 * The pull requests a merge-queue draft holds, in order, once each: those its
 * title checks and is stacked on ("merge queue: [batch <name> ]checking #1 +
 * #2 on main (...), stacked on #3, #4 and #5"), those its build order lists
 * ("3. [#1](...) + [#2](...), the pull requests of this batch"), and those
 * under its "Queued ahead of this batch" heading ("- [#3](...)"). A stacked
 * draft holds the code of the pull requests queued ahead of it too, and its
 * build order names them only by count.
 */
export function queueDraftMembers(title: string, body: string): number[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const built = lines
    .filter((line) => /^\d+\. \[#\d+\]/.test(line))
    .flatMap((line) => [...line.matchAll(/\[#(\d+)\]/g)].map((m) => m[1]!));
  const ahead: string[] = [];
  let inAhead = false;
  for (const line of lines) {
    if (/^#{1,6} /.test(line) || /^<details>/.test(line))
      inAhead = /^#{1,6} Queued ahead of this batch\s*$/.test(line);
    else if (inAhead) {
      const bullet = /^- \[#(\d+)\]/.exec(line);
      if (bullet) ahead.push(bullet[1]!);
    }
  }
  return [
    ...new Set(
      [
        ...namedByTitle(title),
        ...stackedByTitle(title),
        ...built.map(Number),
        ...ahead.map(Number),
      ].filter((n) => n > 0),
    ),
  ];
}

// A factory change that needs a matching project change on purpose names that
// project's pull request on a line of its own in the factory pull request's
// body, `Contract pair: <owner>/<name>#<number>`; that project's suite then runs
// at the pull request's merge ref (its head merged into the default branch)
// instead of the default branch. GitHub keeps that ref only while the pull
// request is open.

export interface ContractProject {
  repo: string;
}
const PAIR = /^Contract pair:[ \t]*(\S+?)#([1-9]\d*)[ \t]*$/gm;
const MENTION = /^[ \t>*-]*contract[ \t]+pair[ \t]*:/gim;

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The project pull requests a factory pull request's body pairs it with, by
 * the listed repository's name. A line that names an unlisted repository, pairs
 * one project twice or almost has the form throws, so a typo cannot quietly
 * test the default branch.
 */
export function contractPairs(
  body: string,
  projects: readonly ContractProject[],
): Map<string, number> {
  const text = withoutFences(body.replace(/\r\n?/g, '\n'));
  const pairs = new Map<string, number>();
  const lines = [...text.matchAll(PAIR)];
  for (const [line, repo = '', number = ''] of lines) {
    const project = projects.find((project) => sameRepo(project.repo, repo));
    if (!project)
      throw new Error(
        `"${line.trim()}" names ${repo}, which the installation does not list.`,
      );
    if (pairs.has(project.repo))
      throw new Error(`The body pairs ${project.repo} more than once.`);
    pairs.set(project.repo, Number(number));
  }
  const mentions = [...text.matchAll(MENTION)].length;
  if (mentions !== lines.length)
    throw new Error(
      `The body has ${mentions} contract pair line(s) but ${lines.length} in the form ` +
        '"Contract pair: <owner>/<name>#<number>" on a line of its own.',
    );
  return pairs;
}

/** The body without its fenced code blocks, which quote rather than pair. */
function withoutFences(text: string) {
  let fence: string | undefined;
  return text
    .split('\n')
    .filter((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        // CommonMark: only a run of the same character, at least as long,
        // with nothing after it, closes the block.
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
        if (closing?.[0] === fence[0] && closing.length >= fence.length)
          fence = undefined;
        return false;
      }
      if (marker) fence = marker;
      return !marker;
    })
    .join('\n');
}
/**
 * A queue draft's pairs: every member's `Contract pair:` lines, since the
 * draft holds all their code. Two members pairing one project with different
 * pull requests throw, as one body pairing it twice does.
 */
export function batchPairs(
  bodies: readonly { number: number; body: string }[],
  projects: readonly ContractProject[],
): Map<string, number> {
  const pairs = new Map<string, number>();
  for (const { number, body } of bodies)
    for (const [repo, paired] of contractPairs(body, projects)) {
      const earlier = pairs.get(repo);
      if (earlier !== undefined && earlier !== paired)
        throw new Error(
          `The batch pairs ${repo} with #${earlier} and, in #${number}, with #${paired}.`,
        );
      pairs.set(repo, paired);
    }
  return pairs;
}

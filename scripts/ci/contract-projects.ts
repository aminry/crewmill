// Which projects' contract suites a factory pull request's CI runs, and which
// revision of each (.github/workflows/ci.yml, README "Working on the factory").
//
// The repository variable FACTORY_CONTRACT_PROJECTS lists the projects as JSON,
// `[{"repo": "<owner>/<name>", "key": "<secret name>"}]`, where the secret holds
// a read-only deploy key of that project's repository. The factory's code names
// no project, so the list lives in the repository's settings.
//
// A factory change that needs a matching project change on purpose names that
// project's pull request on a line of its own in the factory pull request's
// body, `Contract pair: <owner>/<name>#<number>`; that project's suite then runs
// at the pull request's merge ref (its head merged into the default branch)
// instead of the default branch. GitHub keeps that ref only while the pull
// request is open, so its checkout fails for a closed or merged one. GitHub
// refreshes it lazily: it can lag the default branch, and a conflicting pull
// request keeps its last one (the job warns when it lags).
//
//   matrix                 write `matrix=<JSON>` to $GITHUB_OUTPUT: the
//                          projects (FACTORY_CONTRACT_PROJECTS), each with the
//                          `ref` to test, the paired pull request's merge ref
//                          or empty for the default branch, from the pull
//                          request's current body (GITHUB_REPOSITORY,
//                          PULL_REQUEST, GITHUB_TOKEN)
//   with <owner/name> <key>
//                          print FACTORY_CONTRACT_PROJECTS with the project
//                          listed under that key (scripts/factory/contract-key-setup.sh);
//                          unset is no project yet
//
// It imports no package (only queue-draft.ts beside it), so it runs before any
// package is installed.
import { appendFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { queueDraftMembers } from './queue-draft.ts';

export interface ContractProject {
  repo: string;
  key: string;
}

export interface ContractTarget extends ContractProject {
  /** `refs/pull/<number>/merge`, or '' for the default branch. */
  ref: string;
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
// GitHub's secret names: letters, digits and underscores, not starting with a
// digit or GITHUB_. Upper case only, as GitHub stores them.
const SECRET = /^(?!GITHUB_)[A-Z_][A-Z0-9_]*$/;
const PAIR = /^Contract pair:[ \t]*(\S+?)#([1-9]\d*)[ \t]*$/gm;
const MENTION = /^[ \t>*-]*contract[ \t]+pair[ \t]*:/gim;

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The projects the variable lists; an unset or malformed variable throws. */
export function contractProjects(
  variable: string | undefined,
): ContractProject[] {
  if (!variable?.trim())
    throw new Error(
      'The repository variable FACTORY_CONTRACT_PROJECTS is not set. ' +
        'Set it to the projects whose contract suites Factory CI runs, ' +
        '[{"repo": "<owner>/<name>", "key": "<deploy key secret>"}], or to [] for none.',
    );
  let value: unknown;
  try {
    value = JSON.parse(variable);
  } catch {
    throw new Error('FACTORY_CONTRACT_PROJECTS is not JSON.');
  }
  if (!Array.isArray(value))
    throw new Error('FACTORY_CONTRACT_PROJECTS is not a JSON array.');
  const projects = value.map((entry: unknown, index) => {
    const { repo, key, ...rest } = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof repo !== 'string' ||
      !REPO.test(repo) ||
      typeof key !== 'string' ||
      !SECRET.test(key) ||
      Object.keys(rest).length
    )
      throw new Error(
        `FACTORY_CONTRACT_PROJECTS entry ${index} is not {"repo": "<owner>/<name>", "key": "<SECRET_NAME>"}.`,
      );
    return { repo, key };
  });
  projects.forEach(({ repo, key }, index) => {
    if (projects.findIndex((other) => sameRepo(other.repo, repo)) !== index)
      throw new Error(`FACTORY_CONTRACT_PROJECTS lists ${repo} twice.`);
    // One secret holds one repository's deploy key.
    if (projects.findIndex((other) => other.key === key) !== index)
      throw new Error(
        `FACTORY_CONTRACT_PROJECTS gives the secret ${key} to more than one project.`,
      );
  });
  return projects;
}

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
        `"${line.trim()}" names ${repo}, which FACTORY_CONTRACT_PROJECTS does not list.`,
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

/** Each project with the ref to test: the paired pull request's merge, or ''. */
export function contractTargets(
  body: string,
  projects: readonly ContractProject[],
): ContractTarget[] {
  const pairs = contractPairs(body, projects);
  return projects.map((project) => {
    const number = pairs.get(project.repo);
    return { ...project, ref: number ? `refs/pull/${number}/merge` : '' };
  });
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

/** Each project with the ref to test for a queue draft's members' bodies. */
export function batchTargets(
  bodies: readonly { number: number; body: string }[],
  projects: readonly ContractProject[],
): ContractTarget[] {
  const pairs = batchPairs(bodies, projects);
  return projects.map((project) => {
    const number = pairs.get(project.repo);
    return { ...project, ref: number ? `refs/pull/${number}/merge` : '' };
  });
}

/**
 * Factory CI's test of a merge-queue draft, from the REST API's pull request.
 * The installation's twin is `queued` in scripts/factory/contract-runs.ts,
 * from `gh pr list`; keep the two in step.
 */
export const QUEUE_DRAFT_BOT = 'mergify[bot]';
export const isQueueDraft = (pull: PullFacts, repository: string) =>
  pull.draft === true &&
  (pull.head?.ref ?? '').startsWith('mergify/merge-queue/') &&
  pull.user?.login === QUEUE_DRAFT_BOT &&
  pull.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase();

interface PullFacts {
  body?: string | null;
  state?: string;
  merged?: boolean;
  title?: string;
  draft?: boolean;
  head?: { ref?: string; repo?: { full_name?: string } | null };
  user?: { login?: string } | null;
}

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

async function readPull(number: string): Promise<PullFacts> {
  const repository = required('GITHUB_REPOSITORY');
  if (!/^[1-9]\d*$/.test(number))
    throw new Error(`PULL_REQUEST is not a number: ${number}`);
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  // Read now rather than from the event, so a re-run reads the current body.
  const response = await fetch(`${api}/repos/${repository}/pulls/${number}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${required('GITHUB_TOKEN')}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!response.ok)
    throw new Error(
      `Reading pull request ${number} failed: ${response.status} ${response.statusText}`,
    );
  return (await response.json()) as PullFacts;
}

/**
 * The bodies whose pair lines count: the pull request's own, or, for a
 * merge-queue draft, every member's, since the draft holds their code.
 */
async function pairBodies(): Promise<{ number: number; body: string }[]> {
  const number = required('PULL_REQUEST');
  const pull = await readPull(number);
  if (!isQueueDraft(pull, required('GITHUB_REPOSITORY')))
    return [{ number: Number(number), body: pull.body ?? '' }];
  const members = queueDraftMembers(pull.title ?? '', pull.body ?? '');
  if (!members.length)
    throw new Error(`The queue draft #${number} names no pull request.`);
  const bodies = [];
  for (const member of members) {
    const facts = await readPull(String(member));
    // A member that merged meanwhile is on main, and its project side is
    // meant to land right after it: it pairs nothing any more.
    if (facts.merged === true) continue;
    if (facts.state !== undefined && facts.state !== 'open')
      throw new Error(
        `#${member} of the queue draft #${number} is closed without merging.`,
      );
    // As the installation's lane does (contract-runs.ts, FORK_BATCH): a fork's
    // code, or one GitHub does not place in this repository, never runs here.
    if (
      facts.head?.repo?.full_name?.toLowerCase() !==
      required('GITHUB_REPOSITORY').toLowerCase()
    )
      throw new Error(
        `#${member} of the queue draft #${number} is a fork's pull request: the batch holds a fork's pull request.`,
      );
    bodies.push({ number: member, body: facts.body ?? '' });
  }
  return bodies;
}

function output(name: string, value: string) {
  const file = required('GITHUB_OUTPUT');
  appendFileSync(file, `${name}=${value}\n`);
}

/** The list with `repo` under `key`, replacing an entry for the same repo. */
export function withProject(
  variable: string | undefined,
  repo: string,
  key: string,
): string {
  const projects = variable?.trim() ? contractProjects(variable) : [];
  const listed = [
    ...projects.filter((project) => !sameRepo(project.repo, repo)),
    { repo, key },
  ];
  // Checked as the job will read it.
  return JSON.stringify(contractProjects(JSON.stringify(listed)));
}

async function main(argv: string[]) {
  const [command, repo, extra, more] = argv;
  if (command === 'with' && repo && extra && !more) {
    console.log(
      withProject(process.env.FACTORY_CONTRACT_PROJECTS, repo, extra),
    );
    return;
  }
  if (command !== 'matrix' || repo)
    throw new Error(
      'usage: contract-projects.ts matrix | with <owner/name> <key>',
    );
  const projects = contractProjects(process.env.FACTORY_CONTRACT_PROJECTS);
  // Factory CI skips this job for exactly `[]`; any other spelling of an empty
  // list would pass it empty, which the merge queue takes for a tested draft.
  if (!projects.length && process.env.FACTORY_CONTRACT_PROJECTS !== '[]')
    throw new Error(
      'FACTORY_CONTRACT_PROJECTS lists no project but is not exactly [], the value that skips this job: write it as [].',
    );
  if (!projects.length) {
    output('matrix', '[]');
    console.log(
      '::notice::FACTORY_CONTRACT_PROJECTS lists no project: no contract suite runs.',
    );
    return;
  }
  const targets = batchTargets(await pairBodies(), projects);
  output('matrix', JSON.stringify(targets));
  for (const { repo, ref } of targets)
    console.log(
      ref
        ? `${repo}: the body pairs this change with ${ref}.`
        : `${repo}: its default branch.`,
    );
}

// Node resolves symlinks in the module's path but not in argv[1].
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.log(
      `::error::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}

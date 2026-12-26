// A fork's head runs on an installation (the contract suites, contract-runs.ts)
// only once G6 approved that exact head and the lead released it for that sha
// with `crewmill fork-release`. Until then its contract status stays pending:
// the fork waits, it does not skip. The release is a comment by the factory's
// reviewer login, which no fork's author can post, and only the lead's session
// posts it (the same trust boundary as a verdict, docs/contributing/landing.md,
// "Outside contributions").
import { parseArgs } from 'node:util';
import { verdicts } from './factory-merge.ts';
import type { Project } from './project-types.ts';
import { json, type Runner } from './runner.ts';

const SHA = /^[0-9a-f]{40}$/;

/** The first line of a release comment: `fork-released <sha>`. */
export const FORK_RELEASE = /^fork-released ([0-9a-f]{40})[ \t]*(?:\r?\n|$)/;

export const forkReleaseBody = (head: string) =>
  `fork-released ${head}\n\nThe lead read this fork head and released it for the contract runs on the factory's installation (crewmill fork-release). A later head needs a release of its own.`;

export interface Comment {
  login?: string;
  body: string;
}

/**
 * Why a fork's head may not run on the installation yet, or null once G6's
 * latest verdict approves exactly this head and the lead released it.
 */
export function forkHold(
  project: Pick<Project, 'reviewerLogin' | 'reviewers'>,
  g6: string,
  number: number,
  head: string,
  comments: readonly Comment[],
): string | null {
  const verdict = verdicts(project as Project, number, comments).get(g6);
  // A merge of main carries G6 in the merge job, but not here: every head
  // that runs needs its own verdict and release.
  if (!verdict || verdict.head !== head || !verdict.approves)
    return `waiting for ${g6} to approve fork head ${head.slice(0, 8)} (each new head needs its own ${g6} verdict and release)`;
  const released = comments.some(
    ({ login, body }) =>
      login === project.reviewerLogin && FORK_RELEASE.exec(body)?.[1] === head,
  );
  return released
    ? null
    : `waiting for the lead's release of fork head ${head.slice(0, 8)}`;
}

/** A pull request's comments as the release and the verdicts read them. */
export function readComments(
  run: Runner,
  repo: string,
  number: number,
): Comment[] {
  const pages = json<{ user?: { login?: string }; body?: string }[][]>(
    run,
    'gh',
    [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repo}/issues/${number}/comments?per_page=100`,
    ],
  );
  if (!Array.isArray(pages)) throw new Error('comments: not a list');
  return pages.flat().map((comment) => ({
    login: comment.user?.login,
    body: String(comment.body ?? ''),
  }));
}

export interface ReleaseDeps {
  run: Runner;
  project: Project;
  /** G6's reviewer name in `project.reviewers`. */
  g6: string;
  /** Whether the caller is the lead or the owner's shell (lead-check.ts leadOrOwner). */
  lead: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * `crewmill fork-release <repo>#<pr> --head <sha>`: the lead releases a fork
 * head G6 approved for the contract runs. It refuses anyone but the lead, a
 * pull request that is not a fork's, a head that moved, and a head G6 has not
 * approved; a head already released is no error.
 */
export function releaseFork(args: string[], deps: ReleaseDeps): number {
  const usage = 'usage: crewmill fork-release <owner/repo>#<pr> --head <sha>';
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { head: { type: 'string' } },
    });
  } catch {
    deps.err(usage);
    return 2;
  }
  const target = parsed.positionals[0] ?? '';
  const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(target);
  const head = parsed.values.head;
  if (parsed.positionals.length !== 1 || !match || !head || !SHA.test(head)) {
    deps.err(usage);
    return 2;
  }
  if (!deps.lead) {
    deps.err(
      "crewmill fork-release: a fork's release is the lead's: send the lead a DECISION:",
    );
    return 2;
  }
  const repo = match[1]!;
  const number = Number(match[2]);
  if (repo.toLowerCase() !== deps.project.repo.toLowerCase()) {
    deps.err(`crewmill fork-release: only ${deps.project.repo} takes forks`);
    return 1;
  }
  let pull: {
    state?: string;
    head?: { sha?: string; repo?: { full_name?: string } | null };
  };
  let comments: Comment[];
  try {
    pull = json(deps.run, 'gh', ['api', `repos/${repo}/pulls/${number}`]);
    comments = readComments(deps.run, repo, number);
  } catch {
    deps.err('crewmill fork-release: could not read the pull request');
    return 1;
  }
  if (pull.head?.repo === null) {
    deps.err(
      "crewmill fork-release: the fork's repository is gone, so its head cannot be released",
    );
    return 1;
  }
  const from = pull.head?.repo?.full_name;
  if (typeof from !== 'string' || from.toLowerCase() === repo.toLowerCase()) {
    deps.err(
      "crewmill fork-release: this is not a fork's pull request, which needs no release",
    );
    return 1;
  }
  if (pull.state !== 'open' || pull.head?.sha !== head) {
    deps.err(
      `crewmill fork-release: the pull request is not open at ${head.slice(0, 8)}`,
    );
    return 1;
  }
  const hold = forkHold(deps.project, deps.g6, number, head, comments);
  if (hold === null) {
    deps.out(`${repo}#${number} at ${head.slice(0, 8)}: already released`);
    return 0;
  }
  if (!hold.startsWith("waiting for the lead's release")) {
    deps.err(`crewmill fork-release: ${hold}`);
    return 1;
  }
  const posted = deps.run('gh', [
    'api',
    '--method',
    'POST',
    `repos/${repo}/issues/${number}/comments`,
    '-f',
    `body=${forkReleaseBody(head)}`,
  ]);
  if (posted.code !== 0) {
    deps.err('crewmill fork-release: could not post the release');
    return 1;
  }
  deps.out(`${repo}#${number} at ${head.slice(0, 8)}: released`);
  return 0;
}

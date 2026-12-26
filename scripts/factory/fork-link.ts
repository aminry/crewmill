// `crewmill fork-link <repo>#<pr> <issue>`: the lead links a fork's pull
// request to an open issue it fixes. Anyone can write a fork's `Fixes: issue N`
// line, so the merge job's landing follow-up closes only an issue the lead
// linked: a comment on the pull request by the factory's login whose whole
// first line is `fork-fixes N` (factory-merge.ts). The lead links after reading
// the fork's change; a fork with no link closes nothing.
import type { Project } from './project-types.ts';
import { json, type Runner } from './runner.ts';
import { taskStore } from './task-store/index.ts';

export const FORK_LINK = 'fork-fixes';

export const forkLinkBody = (issue: number) =>
  `${FORK_LINK} ${issue}\n\nThe lead linked this pull request to issue ${issue}: its \`Fixes: issue ${issue}\` line closes the issue when it lands.`;

interface Deps {
  run: Runner;
  project: Pick<Project, 'repo' | 'reviewerLogin' | 'landing'>;
  /** Whether the caller is the lead or the owner's shell (lead-check.ts leadOrOwner). */
  lead: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

interface Read {
  state?: string;
  pull_request?: unknown;
  head?: { repo?: { full_name?: string } | null } | null;
}

export function linkFork(args: string[], deps: Deps): number {
  const { run, project, out, err } = deps;
  const target = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,6})$/.exec(args[0] ?? '');
  const issue = /^[1-9]\d{0,6}$/.test(args[1] ?? '') ? Number(args[1]) : 0;
  if (args.length !== 2 || !target || !issue) {
    err('usage: crewmill fork-link <repo>#<pr> <issue>');
    return 2;
  }
  if (!deps.lead) {
    err('crewmill fork-link: only the lead or the owner links a fork');
    return 2;
  }
  const [, repo, pr] = target;
  if (repo!.toLowerCase() !== project.repo.toLowerCase()) {
    err(`crewmill fork-link: forks land only in ${project.repo}`);
    return 1;
  }
  const api = <T>(path: string, paginate = false, at = project.repo) =>
    json<T>(run, 'gh', [
      'api',
      ...(paginate ? ['--paginate', '--slurp'] : []),
      `repos/${at}/${path}`,
    ]);
  // Where the landing follow-up closes a `Fixes:` issue.
  const issues = project.landing?.issueRepo ?? project.repo;
  try {
    const pull = api<Read>(`pulls/${pr}`);
    const head = pull.head?.repo;
    const fork =
      head === null ||
      (typeof head?.full_name === 'string' &&
        head.full_name.toLowerCase() !== project.repo.toLowerCase());
    if (!fork) {
      err(
        `crewmill fork-link: #${pr} is not from a fork; its own Fixes: lines close its issues`,
      );
      return 1;
    }
    if (pull.state !== 'open') {
      err(`crewmill fork-link: #${pr} is not open`);
      return 1;
    }
    const read = taskStore(run, { repo: issues }).inspect(String(issue));
    if (read.kind === 'not_found' || read.kind === 'error')
      throw new Error(read.error ?? `could not read ${issues}#${issue}`);
    if (read.kind !== 'open') {
      err(`crewmill fork-link: ${issues}#${issue} is not an open issue`);
      return 1;
    }
    const pages = api<
      ({ body?: unknown; user?: { login?: string } } | null)[][]
    >(`issues/${pr}/comments?per_page=100`, true);
    if (!Array.isArray(pages) || !pages.every(Array.isArray))
      throw new Error('the pull request comments are not a list');
    const linked = pages
      .flat()
      .some(
        (note) =>
          note?.user?.login === project.reviewerLogin &&
          String(note.body ?? '').split(/\r?\n/, 1)[0] ===
            `${FORK_LINK} ${issue}`,
      );
    if (linked) {
      out(`#${pr} is already linked to issue ${issue}`);
      return 0;
    }
    const posted = run('gh', [
      'api',
      '--method',
      'POST',
      `repos/${project.repo}/issues/${pr}/comments`,
      '-f',
      `body=${forkLinkBody(issue)}`,
    ]);
    if (posted.code !== 0) {
      err(`crewmill fork-link: could not comment on #${pr}`);
      return 1;
    }
  } catch (error) {
    err(`crewmill fork-link: ${(error as Error).message}`);
    return 1;
  }
  out(
    `linked #${pr} to issue ${issue}: its Fixes: issue ${issue} line closes it when it lands`,
  );
  return 0;
}

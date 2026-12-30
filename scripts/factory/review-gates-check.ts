// The review-gates check (issue 5, docs/plans/review-gates-check.md): whether
// the review gates the committed review policy needs approve a pull request's
// exact head, judged by the merge job's own judgeGates. The review-gates
// workflow runs it from main, with no secret, and its publishing job turns the
// answer into the `Review gates` check of the factory's review-gates app,
// which Mergify's queue rules require. It reads the pull request, its comments
// and its change afresh from the API and trusts nothing else, so a run started
// by anybody can only say again what the gates say now.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { carryHeader } from './review-facts.ts';
import { isEntryPoint } from './entry-point.ts';
import { defaultBranch, PRODUCT_DIR } from './project-bootstrap.ts';
import {
  asRead,
  cleanMergeRefusal,
  type ClosingIssue,
  type Comparison,
  forkClosingProblem,
  forkLinksIn,
  forkTextProblem,
  fromFork,
  judgeGates,
  type Pull,
  readClosingIssues,
  verdicts,
  withBlobs,
} from './factory-merge.ts';
import { foldInReason, pendingFoldIns } from './fold-in-hold.ts';
import { factorySettingsOnly } from './review-settings.ts';
import { FACTORY, type Project } from './project.ts';
import { realRunner, type Runner } from './runner.ts';
import { sharedScratchRoot } from './scratch.ts';

const FACTORY_ROOT = resolve(import.meta.dirname, '../..');
const SHA = /^[0-9a-f]{40}$/;
const short = (sha: string) => sha.slice(0, 8);
/** The summary GitHub shows is kept to this many lines of reasons. */
const SUMMARY_LINES = 10;

// Bound each human-readable field before joining lines. Never put these
// strings into the machine header, even after escaping.
export function summaryLine(text: string) {
  let line = '';
  for (const character of text) {
    const escaped = /[\p{Cc}\p{Zl}\p{Zp}]/u.test(character)
      ? '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')
      : character;
    if (line.length + escaped.length > 512) return line + '...';
    line += escaped;
  }
  return line;
}

/** What the publishing job turns into the check run. */
export interface GateCheck {
  head: string;
  conclusion: 'success' | 'failure';
  title: string;
  summary: string;
  carry?: string;
}

/** A read GitHub refused, with its HTTP status (0 when none was given). */
export class Unreadable extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

/** A read of `repos/<repo>/<path>` through `gh api`. */
export type Api = <T>(path: string, paginate?: boolean) => T;

export function ghApi(run: Runner, repo: string): Api {
  return <T>(path: string, paginate = false): T => {
    const result = run('gh', [
      'api',
      ...(paginate ? ['--paginate', '--slurp'] : []),
      `repos/${repo}/${path}`,
    ]);
    const where = path.split('?')[0]!;
    if (result.code !== 0)
      throw new Unreadable(
        `${where}: ${result.stderr.trim().split('\n')[0]?.slice(0, 160) ?? ''}`,
        Number(/HTTP (\d{3})/.exec(result.stderr)?.[1]) || 0,
      );
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new Unreadable(`${where}: not JSON`);
    }
  };
}

export interface CheckDeps {
  api: Api;
  /** Why the clean-merge proof of `approved` on `head` fails, or null (cleanMergeRefusal). */
  cleanMerge: (
    approved: string,
    head: string,
    base: string | undefined,
    earlierBase: string | undefined,
    carryPaths?: readonly string[],
  ) => string | null;
  /** The issues GitHub would close with the pull request at `head`, or null (readClosingIssues). */
  closingIssues: (number: number, head: string) => ClosingIssue[] | null;
  /**
   * The merge queue's switches: `on` while its variable has its value, `frozen`
   * while its freeze variable has any value (Mergify's `landing.queue`).
   */
  queue: { on: boolean; frozen: boolean };
}

/** A pull request the check does not judge: one of the queue's own drafts. */
export interface Skipped {
  skip: string;
}

/**
 * The check for pull request `number` at the head GitHub gives now. Throws
 * Unreadable when GitHub does not answer a read, so that no check is published
 * from a partial reading. With `expected`, the head of the event that started
 * the run (a workflow_run of Public text), it judges nothing unless that is
 * still the pull request's head: a later push has its own run.
 */
export function reviewGatesCheck(
  project: Project,
  number: number,
  { api, cleanMerge, closingIssues, queue }: CheckDeps,
  expected?: string,
): GateCheck | Skipped {
  // A fork's body is read without its owner-marker lines, and marked if it had any.
  const pull = asRead(project, api<Pull>(`pulls/${number}`));
  const head = String(pull.head?.sha ?? '');
  if (pull.number !== number || !SHA.test(head))
    throw new Unreadable(`pulls/${number}: no head`);
  if (expected !== undefined && expected !== head)
    return {
      skip: `#${number} is at ${short(head)}, not the run's ${short(expected)}`,
    };
  // The queue's drafts carry no verdicts, and Mergify reads no gate check there.
  const engine = project.landingQueue;
  const prefix =
    engine && engine.engine !== 'none' ? engine.branchPrefix : null;
  if (prefix && String(pull.head?.ref ?? '').startsWith(prefix))
    return { skip: `#${number} is a merge queue draft` };
  const refuse = (title: string, reasons: string[]): GateCheck => ({
    head,
    conclusion: 'failure',
    title: summaryLine(title),
    summary: reasons.slice(0, SUMMARY_LINES).map(summaryLine).join('\n'),
  });
  if (pull.base?.ref !== project.base)
    return refuse(`Not into ${project.base}`, [
      `#${number} is into ${String(pull.base?.ref ?? '?')}, and only a pull request into ${project.base} has review gates.`,
    ]);
  const pages = api<{ user?: { login?: string } | null; body?: unknown }[][]>(
    `issues/${number}/comments?per_page=100`,
    true,
  );
  if (!Array.isArray(pages) || !pages.every(Array.isArray))
    throw new Unreadable('comments: not a list');
  const comments = pages.flat();
  const found = verdicts(
    project,
    number,
    comments.map((comment) => ({
      login: comment?.user?.login,
      body: String(comment?.body ?? ''),
    })),
  );

  const comparisons = new Map<string, Comparison | null>();
  const compare = (sha: string): Comparison | null => {
    if (comparisons.has(sha)) return comparisons.get(sha)!;
    let found: Comparison | null;
    try {
      const read = api<Comparison>(
        `compare/${encodeURIComponent(project.base)}...${sha}`,
      );
      if (!Array.isArray(read.files)) throw new Unreadable('compare: no files');
      found = read;
    } catch (error) {
      // A commit GitHub does not have, or cannot compare with the base,
      // refuses the carry; any other failure is unreadable.
      const status = (error as { status?: number }).status;
      if (status !== 404 && status !== 422) throw error;
      found = null;
    }
    comparisons.set(sha, found);
    return found;
  };
  const trees = new Map<string, { tree?: unknown; truncated?: unknown }>();
  const tree = (sha: string) => {
    let known = trees.get(sha);
    if (!known) {
      known = api<{ tree?: unknown; truncated?: unknown }>(`git/trees/${sha}`);
      trees.set(sha, known);
    }
    return known;
  };
  const blobbed = new Map<string, Comparison>();
  const withObjects = (sha: string, change: Comparison): Comparison => {
    let known = blobbed.get(sha);
    if (!known) {
      known = { ...change, files: withBlobs(tree, change, sha) };
      blobbed.set(sha, known);
    }
    return known;
  };

  const change = compare(head);
  if (!change)
    return refuse(`No comparison with ${project.base}`, [
      `GitHub would not compare ${short(head)} with ${project.base}.`,
    ]);
  const fork = fromFork(project, pull);
  const settingsOnly =
    !fork && factorySettingsOnly(project.repo, FACTORY, api, head, change);
  const { refused, approvedBy } = judgeGates(
    project,
    { head, change, fork, found, settingsOnly },
    {
      compare,
      withObjects,
      cleanMerge: (approved, base, earlierBase, carryPaths) =>
        carryPaths
          ? cleanMerge(approved, head, base, earlierBase, carryPaths)
          : cleanMerge(approved, head, base, earlierBase),
    },
  );
  // The merge job's other admission rules that read only the pull request and
  // its comments, so a forged queue command waits for them too.
  const problems: { title: string; reason: string }[] = [];
  if (!queue.on)
    problems.push({
      title: 'Merge queue off',
      reason:
        'The merge queue is off, so the merge job posts no queue command and admits nothing to the queue.',
    });
  else if (queue.frozen)
    problems.push({
      title: 'Merge queue frozen',
      reason:
        'The merge queue is frozen (FACTORY_MERGE_QUEUE_FREEZE): nothing is admitted.',
    });
  if (fork) {
    const forkProblem =
      project.forks !== true
        ? "forks are off (factory.forks), so a fork's pull request does not land"
        : pull.base?.repo?.private !== false
          ? 'the factory takes forks only in a public repository'
          : pull.ownerLines
            ? "its body has owner-marker lines, which a fork's may not"
            : (forkTextProblem(pull) ??
              forkClosingProblem(
                closingIssues(number, head),
                forkLinksIn(project, comments),
                project.landing?.issueRepo ?? project.repo,
              ));
    if (forkProblem)
      problems.push({ title: 'Fork not admissible', reason: forkProblem });
  }
  for (const { reviewer, reason } of refused)
    problems.push({ title: `Waiting for ${reviewer}`, reason });
  const foldIns = pendingFoldIns(
    [...found].map(([reviewer, verdict]) => ({
      reviewer,
      head: verdict.head,
      word: verdict.approves ? 'APPROVE' : verdict.word,
      ...(verdict.foldIns ? { foldIns: verdict.foldIns } : {}),
      ...(verdict.foldInsDeferred ? { foldInsDeferred: true as const } : {}),
    })),
    head,
  );
  if (foldIns.length)
    problems.push({ title: 'Fold-ins pending', reason: foldInReason(foldIns) });
  if (problems.length) {
    const waiting = refused.map(({ reviewer }) => reviewer);
    const title = waiting.length
      ? `Waiting for ${waiting.join(' and ')}`
      : problems[0]!.title;
    const failure = refuse(
      title,
      problems.map(({ reason }) => reason),
    );
    // Publish only the judge's typed approvals, apart from failure prose.
    if (approvedBy.filter((approval) => approval.head !== head).length === 1)
      failure.carry = carryHeader(number, head, approvedBy);
    return failure;
  }
  if (!approvedBy.length)
    return {
      head,
      conclusion: 'success',
      title: 'No review gate needed',
      summary: `The review policy needs no gate for the paths ${short(head)} changes.`,
    };
  const header = project.carryPaths?.length
    ? [carryHeader(number, head, approvedBy)]
    : [];
  return {
    head,
    conclusion: 'success',
    title: `${approvedBy.map(({ reviewer }) => reviewer).join(' and ')} ${approvedBy.length === 1 ? 'approves' : 'approve'} ${short(head)}`,
    summary: header
      .concat(
        approvedBy
          .map(({ reviewer, head: given }) =>
            given === head
              ? `${reviewer} approved ${short(head)}.`
              : `${reviewer} approved ${short(given)}, which carries to ${short(head)}.`,
          )
          .map(summaryLine),
      )
      .join('\n'),
  };
}

/** The queue's switches from the workflow's copies of its variables. */
export function queueSwitches(
  project: Pick<Project, 'landingQueue'>,
  env: NodeJS.ProcessEnv,
): CheckDeps['queue'] {
  const queue = project.landingQueue;
  // The project file refuses a gate check with any queue but Mergify's.
  if (queue?.engine !== 'mergify') return { on: false, frozen: false };
  return {
    on: env[queue.variable] === queue.value,
    frozen: Boolean(queue.freezeVariable && env[queue.freezeVariable]),
  };
}

/**
 * The answer the publishing job reads, as one JSON line: the check with the
 * commit whose project file judged and the run attempt. Throws when the code
 * that ran is not that commit, since the review-gates workflow checks out
 * main's tip and its publishing job refuses any other commit; it also refuses
 * an answer of another attempt of the run, so a re-run of it alone cannot
 * publish this judgement again later.
 */
export function answerLine(
  check: GateCheck | Skipped,
  { app, judged, attempt }: { app: string; judged: string; attempt: string },
): string {
  if (app !== judged)
    throw new Error(
      `the code at ${short(app)} is not the project file's commit ${short(judged)}`,
    );
  return JSON.stringify({ ...check, judged, attempt });
}

/**
 * The arguments `<pr> [<head>]`: the pull request's number and the head of the
 * event that started the run, which must still be the pull request's.
 */
export function checkArgs(args: string[]): {
  number: number;
  head: string | undefined;
} {
  if (
    args.length < 1 ||
    args.length > 2 ||
    !/^[1-9]\d{0,8}$/.test(args[0] ?? '') ||
    (args.length === 2 && !SHA.test(args[1] ?? ''))
  )
    throw new Error(
      'usage: review-gates-check.ts <pull request number> [<head commit>]',
    );
  return { number: Number(args[0]), head: args[1] };
}

/**
 * `review-gates-check.ts <pr> [<head>]` in the review-gates workflow: prints
 * the check as one JSON line, or exits 1 with why it could not judge.
 */
function main(args: string[], env: NodeJS.ProcessEnv) {
  const { number, head } = checkArgs(args);
  const repo = String(env.GITHUB_REPOSITORY ?? FACTORY.repo);
  if (repo.toLowerCase() !== FACTORY.repo.toLowerCase())
    throw new Error(`${repo} is not ${FACTORY.repo}`);
  const scratch = sharedScratchRoot(env.FACTORY_SCRATCH);
  const check = reviewGatesCheck(
    FACTORY,
    number,
    {
      api: ghApi(realRunner, FACTORY.repo),
      closingIssues: (pr, head) =>
        readClosingIssues(realRunner, FACTORY.repo, pr, head),
      queue: queueSwitches(FACTORY, env),
      cleanMerge: (approved, head, base, earlierBase, carryPaths) =>
        cleanMergeRefusal(
          realRunner,
          FACTORY.repo,
          approved,
          head,
          base,
          earlierBase,
          scratch,
          carryPaths,
        ),
    },
    head,
  );
  const app = String(
    execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: FACTORY_ROOT,
      encoding: 'utf8',
    }),
  ).trim();
  process.stdout.write(
    `${answerLine(check, {
      app,
      judged: defaultBranch(PRODUCT_DIR).commit,
      attempt: String(env.GITHUB_RUN_ATTEMPT ?? ''),
    })}\n`,
  );
}

if (isEntryPoint(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`review-gates-check: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}

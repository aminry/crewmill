import { repositoryAfterRename } from './legacy-installation.ts';
// `crewmill factory-merge [--write]`: a repository merges its own pull
// requests (product #3501), so nobody has to ask the lead to. Today that is
// this repository; what it knows of a repository (its name and base branch,
// its reviewers and their verdict formats, which paths need which reviewer,
// the required checks, the merge method, the hold label) is the project
// config in project.ts, never a constant here. A pass merges an open pull
// request when every one of these holds on its exact head, and says why not
// otherwise:
//   1. it is open, into the base, from a branch of the repository, not a
//      draft, and without the hold label;
//   2. each reviewer whose paths it changes (all of them, for a reviewer
//      without paths) has a latest verdict that approves the head;
//   3. each required check, from the one app that may publish it, passed on
//      the head;
//   4. the head contains the current base.
// An approval of an earlier head counts on the head when the pull request's own
// change is the same at both, each against its merge base with the base branch,
// as a clean merge of the base leaves it: the rule of the product's Review
// gates (issue 3348, PR 3352), whose changeDifference this calls. G6 also
// requires a reproducible merge with matching file modes (issue 3822).
// Anything that cannot be read or compared refuses.
//
// Only the reviewers' login counts as a reviewer. It merges with
// `--match-head-commit`, so a push after the reads fails the merge. One merge a
// pass. A behind PR can advance first by safely merging the current base into
// its own branch, then waiting for CI before a later pass merges it. A merge GitHub fails with an error of its own (a 5xx, GraphQL's
// "Something went wrong", a timeout) is tried again in the same pass, after a
// wait and a fresh read that shows whether the failed call merged it after all;
// a refusal is told once per head to the session that owns the pull request,
// so it waits for the landing notice instead of watching for the retry.
//
// Dry unless `--write` and `factory-merge.on` in the factory home; a writing
// pass runs at most every PASS_EVERY_MS and prints a pull request's line only
// when it changed. Requests: see README.md, "Landing".
import { ownerOf } from './project.ts';
import { updateFactoryBranch } from './factory-branch-update.ts';
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { rateProblem } from './collectors/github.ts';
import type { Paths } from './log.ts';
import { productPath } from './product.ts';
import { defaultScratchRoot, ensureScratchRoot } from './scratch.ts';
import { fixedIssueLines } from '../train/fixed-issues.ts';
import {
  changeDifference,
  type ChangedFile,
  type Entry,
} from './patch-comparison.ts';
import {
  handoffRefs,
  REVERT_WINDOW_MS,
  type FactoryLanding,
} from './task-runner.ts';
import { CLAIM_TTL_MS } from './claims.ts';
import {
  FACTORY,
  type Project,
  type RequiredCheck,
  type Reviewer,
} from './project.ts';
import {
  enqueueReview,
  requestTier,
  pendingFinalReviews,
  readReviews,
  reviewsEnabled,
} from './review-request.ts';
import type { RunResult, Runner } from './runner.ts';

/** A writing pass runs at most this often. */
export const PASS_EVERY_MS = 5 * 60_000;
/** The most open pull requests judged in one pass, oldest first. */
export const PULLS_PER_PASS = 10;
/** A refusal for want of an approval is read again at least this often, even with nothing new. */
export const REVIEWS_KEPT_MS = 30 * 60_000;
/** Give the updated head a CI run before another PR moves main again. */
const UPDATED_CI_WAIT_MS = 30 * 60_000;
/** A merge GitHub fails with a server error of its own is tried this often in one pass. */
export const MERGE_TRIES = 3;
/** The wait before the second try; each later try waits that much longer again. */
export const MERGE_RETRY_WAIT_MS = 15_000;
/** GitHub lists at most this many files of a comparison. */
const FILE_LIMIT = 300;
/** A notice is useful only while the landing is fresh. Issue closures still retry. */
const NOTICE_WINDOW_MS = 60 * 60_000;

const SHA = /^[0-9a-f]{40}$/;
const short = (sha: string) => sha.slice(0, 8);

/**
 * Why a change needs this reviewer (the first such path, and how many more),
 * or null when it does not. A reviewer without paths is needed by every
 * change; a list GitHub may have cut short needs every reviewer.
 */
export function neededFor(
  reviewer: Reviewer,
  files: readonly ChangedFile[],
): string | null {
  if (!reviewer.needed) return 'every change';
  if (files.length === 0 || files.length >= FILE_LIMIT)
    return 'the list of files may be incomplete';
  const paths = files
    .flatMap((file) => [file.filename, file.previous_filename])
    .filter((name): name is string => typeof name === 'string' && name !== '')
    .filter(reviewer.needed);
  if (!paths.length) return null;
  return `it changes ${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ''}`;
}

/** An open pull request as GitHub's list gives it. */
export interface Pull {
  number: number;
  state?: string;
  draft?: boolean;
  created_at?: string;
  updated_at?: string;
  labels?: { name?: string }[];
  base?: { ref?: string } | null;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string } | null;
  } | null;
  /** Only a single pull request's read has these. */
  merged?: boolean;
  body?: string | null;
}

/**
 * Whether a failed command failed on GitHub's side, so the same call may pass
 * a moment later: a 5xx, GraphQL's "Something went wrong", or a timeout. A
 * refusal (a push since, a ruleset, a conflict) is not one.
 */
export function serverError(result: RunResult): boolean {
  if (result.signal) return true;
  return /HTTP 5\d\d\b|GraphQL: Something went wrong|\b50[234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out|timed? ?out|ETIMEDOUT|ECONNRESET/i.test(
    result.stderr,
  );
}

/** The first line of a failure, without GitHub's timestamp and request ID. */
function firstLine(stderr: string): string {
  return (
    (stderr.trim().split('\n')[0] ?? '')
      .replace(/ on \d{4}-\d\d-\d\dT[\d:]+Z\.?/, '')
      .replace(/\s*Please include `[^`]*` when reporting this issue\.?/, '')
      .trim()
      .slice(0, 160) || 'no message'
  );
}

/** Blocks the pass, which runs on its own in the tick, for `ms`. */
const sleep = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** One check run of a commit. */
export interface CheckRun {
  id: number;
  name?: string;
  head_sha?: string;
  status?: string;
  conclusion?: string | null;
  app?: { id?: number; slug?: string } | null;
}

/** A three-dot comparison with the base: the pull request's own change. */
export interface Comparison {
  status?: string;
  behind_by?: number;
  base_commit?: { sha?: string };
  merge_base_commit?: { sha?: string };
  files: ChangedFile[];
}

/**
 * The git mode and blob id of a path at a commit, read one tree at a time
 * from the root, or null where the path does not exist. Trees are kept by id.
 * Throws when GitHub cuts a tree short or cannot give one.
 */
export function entryAt(
  tree: (sha: string) => { tree?: unknown; truncated?: unknown },
  commit: string,
  path: string,
): Entry | null {
  const parts = path.split('/');
  let sha = commit;
  for (const [index, part] of parts.entries()) {
    const answer = tree(sha);
    if (!Array.isArray(answer.tree) || answer.truncated !== false)
      throw new Unreadable(`the tree ${short(sha)} is cut short`, 'cut');
    const entry = (
      answer.tree as {
        path?: unknown;
        mode?: unknown;
        sha?: unknown;
        type?: unknown;
      }[]
    ).find((one) => one?.path === part);
    if (entry === undefined) return null;
    if (index === parts.length - 1)
      return { mode: String(entry.mode), sha: String(entry.sha) };
    if (entry.type !== 'tree') return null;
    sha = String(entry.sha);
    if (!SHA.test(sha)) throw new Unreadable('a tree id is not a SHA', 'cut');
  }
  return null;
}

/**
 * The files with `blobs` read for each one without a patch, at the merge base
 * and at the head of the comparison; any `blobs` GitHub's answer carried is
 * dropped. A file whose objects GitHub will not give (a tree it does not have
 * or cuts short), or are not where its status says, keeps none, which the
 * comparison counts as a difference. A failure that may pass on the next run
 * (a 5xx, a rate limit, a read that is not JSON) is thrown, as `compare` does,
 * so that the pass is unreadable instead of refusing the carry.
 */
export function withBlobs(
  tree: (sha: string) => { tree?: unknown; truncated?: unknown },
  comparison: Comparison,
  head: string,
): ChangedFile[] {
  const base = String(comparison.merge_base_commit?.sha ?? '');
  const files = comparison.files.map((file) => {
    const own = { ...file };
    delete own.blobs;
    return own;
  });
  if (!SHA.test(base) || !SHA.test(head)) return files;
  return files.map((file) => {
    if (typeof file.patch === 'string' && file.patch !== '') return file;
    try {
      const atBase = entryAt(
        tree,
        base,
        file.previous_filename ?? file.filename,
      );
      const atHead = entryAt(tree, head, file.filename);
      // A path absent where its status says it exists (or present where it
      // says it does not) is a listing that cannot be trusted: left unread.
      if (
        (atBase === null) !== (file.status === 'added') ||
        (atHead === null) !== (file.status === 'removed')
      )
        return file;
      return { ...file, blobs: { base: atBase, head: atHead } };
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (
        (error instanceof Unreadable && error.kind === 'cut') ||
        status === 404 ||
        status === 422
      )
        return file;
      throw error;
    }
  });
}

/** Why the pull request is no candidate at all, or null. Reads nothing. */
export function pullProblem(project: Project, pull: Pull): string | null {
  if (pull.state !== undefined && pull.state !== 'open')
    return 'it is not open';
  if (pull.base?.ref !== project.base) return `its base is not ${project.base}`;
  if (pull.head?.repo?.full_name !== project.repo)
    return 'its branch is not in this repository';
  if (!SHA.test(String(pull.head?.sha))) return 'its head cannot be read';
  if (pull.draft !== false) return 'it is a draft';
  if ((pull.labels ?? []).some((label) => label.name === project.holdLabel))
    return `it has the ${project.holdLabel} label`;
  return null;
}

export function latestCheck(
  check: RequiredCheck,
  runs: readonly CheckRun[],
  head: string,
) {
  return runs
    .filter(
      (run) =>
        run.name === check.name &&
        run.head_sha === head &&
        run.app?.id === check.app.id &&
        run.app?.slug === check.app.slug,
    )
    .sort((a, b) => b.id - a.id)[0];
}

/** Why a required check does not pass the head, or null: only its app's latest run counts. */
export function checkProblem(
  check: RequiredCheck,
  runs: readonly CheckRun[],
  head: string,
): string | null {
  return checkRunProblem(check, latestCheck(check, runs, head), head);
}

function checkRunProblem(
  check: RequiredCheck,
  latest: CheckRun | undefined,
  head: string,
) {
  if (!latest) return `${check.name} has not run on ${short(head)}`;
  if (latest.status !== 'completed')
    return `${check.name} is still running on ${short(head)}`;
  if (latest.conclusion !== 'success')
    return `${check.name} is ${latest.conclusion ?? 'unknown'} on ${short(head)}`;
  return null;
}

/** Why the head does not contain the current base, or null. */
export function baseProblem(
  project: Project,
  change: Comparison,
  head: string,
): string | null {
  if (change.status === 'identical') return `${short(head)} changes nothing`;
  if (change.status !== 'ahead' || change.behind_by !== 0)
    return `${short(head)} does not contain the current ${project.base} (${Number(change.behind_by) || '?'} behind): merge ${project.base}`;
  return null;
}

/**
 * Why an approval of `approved` does not count on `head`, or null. An earlier
 * head counts only when its own change is the head's (changeDifference);
 * `earlier` is null when GitHub would not compare it with the base.
 */
export function carryProblem(
  who: string,
  approved: string,
  head: string,
  change: Comparison,
  earlier: Comparison | null | undefined,
): string | null {
  if (approved === head) return null;
  const why =
    earlier === null || earlier === undefined
      ? `GitHub would not compare ${short(approved)} with the base`
      : changeDifference(
          { head: approved, change: earlier.files },
          { head, change: change.files },
        );
  return why === undefined
    ? null
    : `${who} has not approved ${short(head)}: its approval of ${short(approved)} does not carry, ${why}`;
}

/** Ask the trusted product checkout to reproduce the merge on the pinned base. */
function cleanMergeRefusal(
  run: Runner,
  repository: string,
  approved: string,
  head: string,
  base: string | undefined,
  earlierBase: string | undefined,
  scratch: string,
): string | null {
  if (!base || !SHA.test(base) || base !== earlierBase)
    return 'no clean-merge proof (main changed or could not be verified)';
  const checked = ensureScratchRoot(scratch, {
    uid: process.getuid!(),
    home: homedir(),
    repo: resolve(import.meta.dirname, '../..'),
  });
  if ('refused' in checked)
    return 'no clean-merge proof (factory scratch root was refused)';
  const proof = run(
    process.execPath,
    [
      '--experimental-strip-types',
      productPath('scripts/train/review-clean-merge-run.ts'),
      repository,
      approved,
      head,
      base,
      checked.root,
    ],
    { timeoutMs: 95_000 },
  );
  if (
    proof.code === 0 &&
    !proof.signal &&
    proof.stdout === 'clean merge verified\n'
  )
    return null;
  const reason = proof.stdout.trim();
  return /^no clean-merge proof \([a-zA-Z -]+\)$/.test(reason)
    ? reason
    : 'no clean-merge proof';
}

/** A reviewer's latest verdict: the head it judges, and its word. */
export interface Verdict {
  head: string;
  word: string;
  approves: boolean;
}

/**
 * Each reviewer's latest verdict on pull request `number`, from the comments of
 * the reviewers' login (oldest first); only a comment that starts with the
 * reviewer's header is a verdict, so a header quoted further down is none.
 */
export function verdicts(
  project: Project,
  number: number,
  comments: readonly { login?: string; body: string }[],
): Map<string, Verdict> {
  const found = new Map<string, Verdict>();
  for (const { login, body } of comments) {
    if (login !== project.reviewerLogin) continue;
    for (const reviewer of project.reviewers) {
      const match = reviewer.header.exec(body);
      const sha = match?.groups?.sha;
      if (!match || !sha) continue;
      const named = match.groups?.number;
      if (named !== undefined && Number(named) !== number) continue;
      if (!reviewer.verdict) {
        const negative = match.groups?.negative;
        found.set(reviewer.name, {
          head: sha,
          word: negative?.toUpperCase() ?? 'APPROVE',
          approves: negative === undefined,
        });
        continue;
      }
      const word =
        reviewer.verdict.word.exec(
          body.slice(match.index + match[0].length),
        )?.[1] ?? 'UNKNOWN';
      found.set(reviewer.name, {
        head: sha,
        word,
        approves: reviewer.verdict.approves.test(word),
      });
    }
  }
  return found;
}

/** Why a reviewer's latest verdict approves no head, or null. */
export function verdictProblem(
  reviewer: Reviewer,
  verdict: Verdict | undefined,
  head: string,
  needed?: string,
): string | null {
  if (!verdict)
    return reviewer.verdict
      ? `${reviewer.name} has not reviewed ${short(head)}`
      : `${reviewer.name} has not approved ${short(head)}${needed && needed !== 'every change' ? ` (${needed})` : ''}`;
  if (!verdict.approves)
    return `${reviewer.name}'s latest verdict (on ${short(verdict.head)}) is ${verdict.word}`;
  return null;
}

interface Remembered {
  /** The pull request's `updated_at` when its reviews refused it. */
  updated: string;
  at: string;
  reason: string;
}

interface Followup {
  /** Missing until GitHub has confirmed the merge. */
  landing?: {
    sha: string;
    at: number;
    owner: string | null;
    issues: number[];
    handoffIssues?: string[];
    noticePending: boolean;
  };
}

const refusalActions = {
  behind:
    'The head is behind the default branch. Merge the base and check which approvals still apply.',
  'behind-and-reviews':
    'The head is behind the default branch and lacks required approval. Merge the base and request any outstanding reviews.',
  'missing-reviews':
    'This green head lacks required approval. Check whether the outstanding reviews have been requested.',
  identical:
    'The head has no changes against the base. Check whether the change already landed.',
  conflict:
    'Merging the base would conflict. Merge it by hand, resolve the conflicts, and ask for re-review.',
  approval:
    'The approvals would not carry to the updated branch. Merge the base and ask for re-review.',
  push: 'The guarded branch push was refused. Check the branch and its rules, then fix it or tell the lead.',
  merge:
    'GitHub refused to merge. Check the PR and its branch rules, then fix the branch or tell the lead.',
};

interface Refusal {
  owner: string | null;
  head: string;
  at: string;
  reason: keyof typeof refusalActions;
  reviewers?: string[];
  resolved?: boolean;
  reported?: string[];
  delivery?: 'sent' | 'deferred' | 'desk-pending';
}

interface BranchPending {
  owner?: string;
  number: number;
  head: string;
  at: string;
}

interface State {
  /** When the last writing pass ran. */
  last?: string;
  /** Each open pull request's last line. */
  said: Record<string, string>;
  /** Refusals for want of an approval, kept while nothing on the pull request changes. */
  reviews: Record<string, Remembered>;
  /** Work left after merge, by repository and factory pull request number. */
  followups: Record<string, Record<string, Followup>>;
  /** The head whose refused merge each open pull request's owner was told of. */
  told: Record<string, string>;
  /** Actionable refusals for the current head, scoped to repository and PR. */
  refusals: Record<string, Record<string, Refusal>>;
  /** The branch just updated by each repository's pass, while its CI is pending. */
  pending: Record<string, BranchPending>;
  /** Branch updates that need fresh approval, by repository and PR. */
  reviewHeads: Record<string, Record<string, string>>;
}

function transferredRecords<T>(
  from: Record<string, T>,
  repo: string,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(from)
      .filter(([key]) => key !== repo)
      .map(([key, value]) => [repositoryAfterRename(repo, key), value])
      .concat(Object.hasOwn(from, repo) ? [[repo, from[repo]!]] : []),
  );
}

function transferredWork<T>(
  from: Record<string, Record<string, T>>,
  repo: string,
) {
  const result = transferredRecords(from, repo);
  for (const [key, records] of Object.entries(from)) {
    if (key !== repo && repositoryAfterRename(repo, key) === repo)
      result[repo] = { ...records, ...from[repo] };
  }
  return result;
}

function readState(file: string, repo = FACTORY.repo): State {
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
    return {
      ...(typeof read.last === 'string' ? { last: read.last } : {}),
      said: read.said && typeof read.said === 'object' ? read.said : {},
      reviews:
        read.reviews && typeof read.reviews === 'object' ? read.reviews : {},
      followups:
        read.followups && typeof read.followups === 'object'
          ? transferredWork(read.followups, repo)
          : {},
      told: read.told && typeof read.told === 'object' ? read.told : {},
      refusals:
        read.refusals && typeof read.refusals === 'object'
          ? transferredWork(read.refusals, repo)
          : {},
      pending:
        read.pending && typeof read.pending === 'object'
          ? transferredRecords(read.pending, repo)
          : {},
      reviewHeads:
        read.reviewHeads && typeof read.reviewHeads === 'object'
          ? transferredWork(read.reviewHeads, repo)
          : {},
    };
  } catch {
    return {
      said: {},
      reviews: {},
      followups: {},
      told: {},
      refusals: {},
      pending: {},
      reviewHeads: {},
    };
  }
}

/** The most recent verified factory landing of this exact owner session. */
export function factoryLandingFor(
  paths: Paths,
  owner: string,
): FactoryLanding | undefined {
  const followups = readState(join(paths.root, 'factory-merge.json')).followups;
  return Object.entries(followups[FACTORY.repo] ?? {})
    .flatMap(([number, job]) =>
      job.landing?.owner === owner
        ? [
            {
              number: Number(number),
              at: job.landing.at,
              handoffIssues: job.landing.handoffIssues,
            },
          ]
        : [],
    )
    .sort((a, b) => b.at - a.at)[0];
}

function refusalKey(reason: Refusal['reason'], reviewers: string[] = []) {
  return JSON.stringify([reason, ...[...reviewers].sort()]);
}

function refusalPrompt(project: Project, number: number, refusal: Refusal) {
  const reviewers = project.reviewers
    .map(({ name }) => name)
    .filter(
      (name) =>
        Array.isArray(refusal.reviewers) && refusal.reviewers.includes(name),
    );
  const review = reviewers.length
    ? ` Outstanding approval from ${reviewers.join(' and ')}.`
    : '';
  return `https://github.com/${project.repo}/pull/${number} at ${short(refusal.head)} needs your attention. ${refusalActions[refusal.reason]}${review}`;
}

/** Factory merge refusals use the same closed-seat wake path as other PR activity. */
export function factoryRefusalPrompts(
  paths: Paths,
  owner: string,
  after: number,
  now: Date,
  isCurrent: (number: number, head: string) => boolean = () => true,
): string[] {
  const refusals = readState(join(paths.root, 'factory-merge.json')).refusals;
  return Object.entries(refusals[FACTORY.repo] ?? {}).flatMap(
    ([number, refusal]) => {
      if (
        !refusal ||
        refusal.owner !== owner ||
        refusal.delivery === 'sent' ||
        refusal.delivery === 'desk-pending' ||
        refusal.resolved ||
        !/^[1-9]\d*$/.test(number) ||
        !Number.isSafeInteger(Number(number)) ||
        !SHA.test(refusal.head) ||
        !Object.hasOwn(refusalActions, refusal.reason) ||
        !isCurrent(Number(number), refusal.head)
      )
        return [];
      const at = Date.parse(refusal.at);
      // Delivery may find a closed owner even when the pass began before its
      // last activity. An explicit deferral belongs to that still-exact owner.
      return at <= now.getTime() &&
        (at > after || refusal.delivery === 'deferred')
        ? [refusalPrompt(FACTORY, Number(number), refusal)]
        : [];
    },
  );
}

export interface MergeDeps {
  paths: Paths;
  run: Runner;
  now: Date;
  /** Merges only with this and `factory-merge.on`; else it says what it would do. */
  write: boolean;
  /** The repository and its rules (project.ts); this repository by default. */
  project?: Project;
  /** Tells the exact live builder session, or reports why it was not sent. */
  notify?: (owner: string, message: string) => boolean | 'absent';
  /** Receives branch update refusals with no live builder. */
  notifyDesk?: (message: string) => boolean;
  /** Waits between tries of a merge GitHub failed on its side; blocks by default. */
  wait?: (ms: number) => void;
  scratch?: string;
}

class Unreadable extends Error {
  /** `cut` marks an answer GitHub will give again: a listing that cannot be used. */
  kind?: 'cut';
  constructor(message: string, kind?: 'cut') {
    super(message);
    if (kind) this.kind = kind;
  }
}

/** One pass. */
export function factoryMerge(deps: MergeDeps): {
  lines: string[];
  failed: boolean;
  merged: number | null;
} {
  const { paths, run, now } = deps;
  const project = deps.project ?? FACTORY;
  const repo = project.repo;
  const lines: string[] = [];
  let failed = false;
  let merged: number | null = null;
  let advanced: number | null = null;
  const say = (line: string) => lines.push(`factory-merge: ${line}`);
  const stateFile = join(paths.root, 'factory-merge.json');
  const state = readState(stateFile, repo);
  const switchedOn = existsSync(join(paths.root, 'factory-merge.on'));
  // A writing pass keeps its state and paces itself; it merges only when switched on.
  const keeps = deps.write;
  const merges = deps.write && switchedOn;
  if (
    keeps &&
    state.last &&
    now.getTime() - Date.parse(state.last) < PASS_EVERY_MS
  )
    return { lines, failed, merged };
  const save = () => {
    if (!keeps) return;
    const temp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, stateFile);
  };

  const api = <T>(path: string, paginate = false, readRepo = repo): T => {
    const result = run('gh', [
      'api',
      ...(paginate ? ['--paginate', '--slurp'] : []),
      `repos/${readRepo}/${path}`,
    ]);
    if (result.code !== 0)
      throw Object.assign(
        new Unreadable(
          `${path.split('?')[0]}: ${result.stderr.trim().split('\n')[0]?.slice(0, 160) ?? ''}`,
        ),
        { status: Number(/HTTP (\d{3})/.exec(result.stderr)?.[1]) || 0 },
      );
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new Unreadable(`${path.split('?')[0]}: not JSON`);
    }
  };

  try {
    const limited = rateProblem(run);
    if (limited) {
      say(limited);
      return { lines, failed, merged };
    }
  } catch (error) {
    say(`could not read the rate limit: ${(error as Error).message}`);
    return { lines, failed: true, merged };
  }
  state.last = now.toISOString();
  save();

  const landingRules = project.landing;
  const followups = (state.followups[repo] ??= {});
  const settle = (number: string, job: Followup, justMerged = false) => {
    if (!landingRules) return;
    if (!job.landing) {
      try {
        const pull = api<{
          merged?: boolean;
          merged_at?: string;
          merge_commit_sha?: string;
          body?: string | null;
        }>(`pulls/${number}`);
        if (pull?.merged === false && !justMerged) {
          // A prior pass saved its intent but did not complete the merge.
          delete followups[number];
          return;
        }
        const at = Date.parse(pull?.merged_at ?? '');
        const sha = pull?.merge_commit_sha ?? '';
        if (
          pull?.merged !== true ||
          !SHA.test(sha) ||
          !Number.isFinite(at) ||
          (pull.body != null && typeof pull.body !== 'string')
        )
          throw new Unreadable('merge has not been confirmed');
        const body = pull.body ?? '';
        const owner = ownerOf(body);
        job.landing = {
          sha,
          at,
          owner,
          issues: fixedIssueLines(body, landingRules.fixLine),
          handoffIssues: handoffRefs(body, landingRules.issueRepo),
          noticePending: owner !== null,
        };
        // The task runner must be able to see this landing before any issue closes.
        save();
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        failed = true;
        say(`#${number}: could not read the merged pull request, will retry`);
        return;
      }
    }
    const landing = job.landing;
    const pullUrl = `https://github.com/${repo}/pull/${number}`;
    const age = now.getTime() - landing.at;
    landing.issues = landing.issues.filter((issue) => {
      const target = landingRules.issueRepo;
      const path = `issues/${issue}`;
      const endpoint = `repos/${target}/${path}`;
      const body = `Fixed by ${pullUrl}, merged as ${landing.sha}.`;
      try {
        const read = api<{ state?: string; pull_request?: unknown }>(
          path,
          false,
          target,
        );
        if (read?.pull_request) {
          say(`#${number}: ${target}#${issue} is a pull request`);
          return false;
        }
        if (read?.state === 'closed') return false;
        if (read?.state !== 'open') throw new Unreadable('issue state');
        const notes = api<
          ({ body?: string; user?: { login?: string } } | null)[][]
        >(`${path}/comments?per_page=100`, true, target);
        if (!Array.isArray(notes) || !notes.every(Array.isArray))
          throw new Unreadable('issue comments');
        if (
          !notes
            .flat()
            .some(
              (note) =>
                note?.body === body &&
                note.user?.login === project.reviewerLogin,
            )
        ) {
          const comment = run('gh', [
            'api',
            '--method',
            'POST',
            `${endpoint}/comments`,
            '-f',
            `body=${body}`,
          ]);
          if (comment.code !== 0) throw new Unreadable('could not comment');
        }
        const close = run('gh', [
          'api',
          '--method',
          'PATCH',
          endpoint,
          '-f',
          'state=closed',
          '-f',
          'state_reason=completed',
        ]);
        if (close.code !== 0) throw new Unreadable('could not close');
        say(`#${number}: closed ${target}#${issue}`);
        return false;
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        failed = true;
        say(`#${number}: could not close ${target}#${issue}, will retry`);
        return true;
      }
    });
    if (landing.noticePending && age >= NOTICE_WINDOW_MS)
      landing.noticePending = false;
    if (landing.noticePending && landing.issues.length === 0 && landing.owner) {
      const result = deps.notify?.(
        landing.owner,
        `${pullUrl} landed as ${landing.sha}. If ${project.base} goes red from it, revert within 15 minutes.`,
      );
      landing.noticePending = result !== true && result !== 'absent';
      if (landing.noticePending) {
        failed = true;
        say(`#${number}: could not tell its owner, will retry`);
      } else if (result === 'absent') {
        say(`#${number}: no notice (no live owner session)`);
      }
    }
    if (
      landing.issues.length === 0 &&
      !landing.noticePending &&
      (!landing.owner ||
        age >=
          (landing.handoffIssues?.length ? CLAIM_TTL_MS : REVERT_WINDOW_MS))
    )
      delete followups[number];
  };
  if (merges && landingRules && Object.keys(followups).length) {
    for (const [number, job] of Object.entries(followups)) settle(number, job);
    save();
  }

  let pulls: Pull[];
  try {
    pulls = api<Pull[]>(
      `pulls?state=open&base=${encodeURIComponent(project.base)}&sort=created&direction=asc&per_page=100`,
    );
    if (!Array.isArray(pulls)) throw new Unreadable('pulls: not a list');
  } catch (error) {
    say(`could not list the open pull requests: ${(error as Error).message}`);
    return { lines, failed: true, merged };
  }

  const refusals = (state.refusals[repo] ??= {});
  for (const number of Object.keys(refusals)) {
    const current = pulls.find((pull) => String(pull.number) === number);
    const saved = refusals[number];
    if (
      !current ||
      !saved ||
      saved.head !== current.head?.sha ||
      saved.owner !== ownerOf(current.body)
    )
      delete refusals[number];
  }
  const reviewHeads = (state.reviewHeads[repo] ??= {});
  const openNumbers = new Set(pulls.map((pull) => String(pull.number)));
  for (const number of Object.keys(reviewHeads))
    if (!openNumbers.has(number)) delete reviewHeads[number];
  const refreshReviewers = (['g5', 'g6'] as const).map((role) => ({
    role,
    name: project.reviewers.find(({ name }) => name.toLowerCase() === role)
      ?.name,
  }));
  const canRefresh =
    merges &&
    reviewsEnabled(paths) &&
    refreshReviewers.every(({ name }) => name);
  const refuse = (
    pull: Pull,
    head: string,
    reason: Refusal['reason'],
    {
      message,
      reviewers,
      branchUpdate,
    }: { message?: string; reviewers?: string[]; branchUpdate?: boolean } = {},
  ) => {
    const owner = ownerOf(pull.body);
    const desk = branchUpdate ? deps.notifyDesk : undefined;
    if (!owner && !desk) return;
    const previous = refusals[pull.number];
    const sameHead =
      previous?.owner === owner && previous.head === head
        ? previous
        : undefined;
    const key = refusalKey(reason, reviewers);
    const reported =
      sameHead?.reported ??
      (sameHead?.delivery === 'sent'
        ? [refusalKey(sameHead.reason, sameHead.reviewers)]
        : []);
    if (
      sameHead &&
      key === refusalKey(sameHead.reason, sameHead.reviewers) &&
      (sameHead.delivery === 'sent' ||
        (sameHead.delivery === 'deferred' && !sameHead.resolved && !desk))
    ) {
      delete sameHead.resolved;
      return;
    }
    const notice: Refusal = {
      owner,
      head,
      at: now.toISOString(),
      reason,
      reviewers,
      reported,
      // The merge pass owns this delivery while it looks up the builder
      // and the desk. Recycle may read the state during either call.
      delivery: desk ? 'desk-pending' : undefined,
    };
    refusals[pull.number] = notice;
    if (reported.includes(key)) {
      notice.resolved = true;
      return;
    }
    save();
    const prompt = message ?? refusalPrompt(project, pull.number, notice);
    const ownerResult = owner ? deps.notify?.(owner, prompt) : 'absent';
    let sent = ownerResult;
    if (ownerResult === 'absent' && desk) {
      sent = desk(`BLOCKED: Factory PR has no live owner session. ${prompt}`);
      if (!sent) {
        failed = true;
        say(`#${pull.number}: could not tell the desk, will retry`);
        return;
      }
    }
    if (sent === true || sent === 'absent') {
      notice.delivery = sent === true ? 'sent' : 'deferred';
      if (sent === true) reported.push(key);
      save();
    }
  };

  // Keep the receipt if a refusal clears and comes back on the same head.
  const resolveRefusal = (number: number) => {
    if (refusals[number]) refusals[number].resolved = true;
  };

  const notifyUpdated = (updated: BranchPending) => {
    if (!updated.owner) return;
    const sent = deps.notify?.(
      updated.owner,
      `https://github.com/${repo}/pull/${updated.number} branch updated to ${short(updated.head)} with ${project.base}. The factory is waiting for CI.`,
    );
    if (sent === true || sent === 'absent') delete updated.owner;
  };
  const pending = state.pending[repo];
  // Let the updated branch finish its first CI run before advancing another
  // PR. A red run, new head, withdrawal, or overdue run releases the pass.
  const waiting =
    pending && now.getTime() - Date.parse(pending.at) < UPDATED_CI_WAIT_MS
      ? pending
      : undefined;
  delete state.pending[repo];
  pulls.sort((a, b) => {
    if (a.created_at && b.created_at && a.created_at !== b.created_at)
      return a.created_at.localeCompare(b.created_at);
    return a.number - b.number;
  });

  if (pulls.length === 0 && !keeps)
    say(`no open pull requests on ${project.base}`);
  const said: Record<string, string> = {};
  const tell = (number: number, line: string) => {
    said[number] = line;
    if (!keeps || state.said[number] !== line) say(line);
  };
  const trees = new Map<string, { tree?: unknown; truncated?: unknown }>();
  const tree = (sha: string) => {
    let known = trees.get(sha);
    if (known === undefined) {
      known = api<{ tree?: unknown; truncated?: unknown }>(`git/trees/${sha}`);
      trees.set(sha, known);
    }
    return known;
  };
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
      // A commit GitHub does not have, or cannot compare with main, refuses
      // the carry; any other failure is unreadable.
      const status = (error as { status?: number }).status;
      if (status !== 404 && status !== 422) throw error;
      found = null;
    }
    comparisons.set(sha, found);
    return found;
  };

  // The objects of a file without a patch are read only for a head that a
  // carry or a branch update compares, never for one approved where it stands.
  const blobbed = new Map<string, Comparison>();
  const withObjects = (sha: string, change: Comparison): Comparison => {
    let known = blobbed.get(sha);
    if (known === undefined) {
      known = { ...change, files: withBlobs(tree, change, sha) };
      blobbed.set(sha, known);
    }
    return known;
  };

  let judged = 0;
  for (const pull of pulls) {
    const number = Number(pull.number);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    const head = String(pull.head?.sha ?? '');
    const at = `#${number} at ${short(head) || '?'}`;
    const problem = pullProblem(project, pull);
    if (problem) {
      resolveRefusal(number);
      tell(number, `${at}: not merged, ${problem}`);
      continue;
    }
    // After a merge the base has moved: the rest wait for their own merge of it.
    if (merged !== null) {
      tell(
        number,
        `${at}: not merged, ${project.base} moved (#${merged} merged)`,
      );
      continue;
    }
    if (advanced !== null) {
      tell(
        number,
        `${at}: not merged, waiting after #${advanced}'s branch update`,
      );
      continue;
    }
    if (
      merges &&
      waiting?.number === number &&
      waiting.head === head &&
      waiting.owner === ownerOf(pull.body)
    )
      notifyUpdated(waiting);
    if (judged >= PULLS_PER_PASS) {
      said[number] = state.said[number] ?? '';
      continue;
    }
    judged += 1;
    const updated = String(pull.updated_at ?? '');
    const kept = state.reviews[number];
    if (
      kept &&
      kept.updated === updated &&
      now.getTime() - Date.parse(kept.at) < REVIEWS_KEPT_MS
    ) {
      tell(number, `${at}: not merged, ${kept.reason}`);
      continue;
    }
    delete state.reviews[number];
    try {
      const pages = api<{ user?: { login?: string }; body?: string }[][]>(
        `issues/${number}/comments?per_page=100`,
        true,
      );
      if (!Array.isArray(pages)) throw new Unreadable('comments: not a list');
      const found = verdicts(
        project,
        number,
        pages.flat().map((comment) => ({
          login: comment.user?.login,
          body: String(comment.body ?? ''),
        })),
      );
      // The reviewers every change needs, before any other request.
      const verdict = project.reviewers
        .filter((reviewer) => !reviewer.needed)
        .map((reviewer) =>
          verdictProblem(reviewer, found.get(reviewer.name), head),
        )
        .find((reason) => reason !== null);
      if (verdict) {
        resolveRefusal(number);
        state.reviews[number] = {
          updated,
          at: now.toISOString(),
          reason: verdict,
        };
        tell(number, `${at}: not merged, ${verdict}`);
        continue;
      }
      let checks: string | null = null;
      let awaitingCi = false;
      for (const check of project.requiredChecks) {
        const runs = api<{ check_runs?: CheckRun[] }>(
          `commits/${head}/check-runs?check_name=${encodeURIComponent(check.name)}&filter=all&per_page=100`,
        ).check_runs;
        if (!Array.isArray(runs))
          throw new Unreadable('check runs: not a list');
        const latest = latestCheck(check, runs, head);
        checks = checkRunProblem(check, latest, head);
        if (checks) {
          awaitingCi = latest?.status !== 'completed';
          break;
        }
      }
      if (checks) {
        resolveRefusal(number);
        if (awaitingCi && waiting?.number === number && waiting.head === head) {
          state.pending[repo] = waiting;
          advanced = number;
        }
        tell(number, `${at}: not merged, ${checks}`);
        continue;
      }
      if (reviewHeads[number] === head) {
        const outstanding = refreshReviewers
          .map(({ role, name }) => ({
            role,
            verdict: name ? found.get(name) : undefined,
          }))
          .filter(({ verdict }) => verdict?.head !== head || !verdict.approves);
        if (outstanding.length) {
          resolveRefusal(number);
          if (
            waiting?.number === number &&
            waiting.head === head &&
            outstanding.every(({ verdict }) => verdict?.head !== head)
          ) {
            state.pending[repo] = waiting;
            advanced = number;
          }
          tell(
            number,
            `${at}: not merged, waiting for fresh ${outstanding.map(({ role }) => role.toUpperCase()).join(' and ')} approval`,
          );
          if (canRefresh) {
            const fresh = api<Pull>(`pulls/${number}`);
            if (
              fresh.number === number &&
              !pullProblem(project, fresh) &&
              fresh.head?.sha === head &&
              fresh.updated_at === pull.updated_at
            ) {
              try {
                const tier = outstanding.some(
                  ({ verdict }) => verdict?.head !== head,
                )
                  ? requestTier(
                      paths,
                      run,
                      repo,
                      number,
                      head,
                      (pull.labels ?? []).flatMap(({ name }) =>
                        name ? [name] : [],
                      ),
                    )
                  : undefined;
                for (const { role: reviewer, verdict } of outstanding) {
                  if (verdict?.head === head) continue;
                  enqueueReview(
                    paths,
                    {
                      repo,
                      number,
                      reviewer,
                      head,
                      proofPlan: false,
                      ...(tier ? { tier } : {}),
                    },
                    now,
                    false,
                  );
                }
              } catch {
                failed = true;
                say(`#${number}: could not queue fresh reviews, will retry`);
              }
            }
          }
          continue;
        }
      }
      const change = compare(head);
      if (!change) {
        tell(
          number,
          `${at}: not merged, GitHub would not compare it with ${project.base}`,
        );
        continue;
      }
      const baseRefusal = baseProblem(project, change, head);
      const refused: { reviewer: string; reason: string }[] = [];
      const approvedBy: { reviewer: string; head: string }[] = [];
      const reviewed = [{ head, change: change.files }];
      for (const reviewer of project.reviewers) {
        const needed = neededFor(reviewer, change.files);
        if (needed === null) continue;
        const given = found.get(reviewer.name);
        const verdict = verdictProblem(reviewer, given, head, needed);
        if (verdict) {
          refused.push({ reviewer: reviewer.name, reason: verdict });
          continue;
        }
        const approved = given!.head;
        const read = approved === head ? change : compare(approved);
        // Only a carry compares two heads, so only then are objects read.
        const earlier =
          approved === head || !read ? read : withObjects(approved, read);
        let refusal = carryProblem(
          reviewer.name,
          approved,
          head,
          approved === head ? change : withObjects(head, change),
          earlier,
        );
        if (
          refusal === null &&
          reviewer.requiresCleanMerge &&
          approved !== head
        ) {
          const reason = cleanMergeRefusal(
            run,
            repo,
            approved,
            head,
            change.base_commit?.sha,
            earlier?.base_commit?.sha,
            deps.scratch ?? process.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
          );
          if (reason)
            refusal = `${reviewer.name} has not approved ${short(head)}: its approval of ${short(approved)} does not carry, ${reason}`;
        }
        if (refusal === null)
          approvedBy.push({ reviewer: reviewer.name, head: approved });
        else refused.push({ reviewer: reviewer.name, reason: refusal });
        if (earlier && !reviewed.some((side) => side.head === approved))
          reviewed.push({ head: approved, change: earlier.files });
      }
      const carry = (atHead: string) =>
        approvedBy.flatMap(({ reviewer, head }) =>
          head === atHead ? [] : [`${reviewer} carried from ${short(head)}`],
        );
      const base = change.base_commit?.sha;
      const branch = pull.head?.ref;
      if (
        baseRefusal &&
        !refused.length &&
        change.status === 'diverged' &&
        Number.isSafeInteger(change.behind_by) &&
        change.behind_by! > 0 &&
        base &&
        SHA.test(base) &&
        branch &&
        branch !== project.base
      ) {
        if (!merges) {
          tell(
            number,
            `${at}: would check whether it can update its branch (${baseRefusal})`,
          );
          continue;
        }
        let current: Pull | undefined;
        // The pull endpoint can retain an old base SHA. The updater checks
        // the compare endpoint's base SHA directly against the Git ref.
        const readCurrent = () => {
          const fresh = api<Pull>(`pulls/${number}`);
          current =
            fresh.number === number &&
            !pullProblem(project, fresh) &&
            fresh.head?.sha === head &&
            fresh.head.ref === branch &&
            fresh.updated_at === pull.updated_at
              ? fresh
              : undefined;
          return current !== undefined;
        };
        const update = updateFactoryBranch({
          run,
          project,
          scratch: deps.scratch ?? process.env.FACTORY_SCRATCH,
          base,
          branch,
          head,
          // The head's own side is read with its objects only now.
          reviewed: reviewed.map((side) =>
            side.head === head
              ? { head, change: withObjects(head, change).files }
              : side,
          ),
          current: readCurrent,
          retryable: serverError,
          beforeReviewPush: canRefresh
            ? (next) => {
                reviewHeads[number] = next;
                save();
              }
            : undefined,
        });
        if (update.kind === 'updated') {
          delete refusals[number];
          advanced = number;
          const updated = {
            owner: ownerOf(current?.body) ?? undefined,
            number,
            head: update.head,
            at: now.toISOString(),
          };
          state.pending[repo] = updated;
          save();
          notifyUpdated(updated);
          const nextSteps = update.needsReview
            ? ['waiting for CI and fresh reviews']
            : [...carry(update.head), 'waiting for CI'];
          tell(
            number,
            `${at}: updated branch to ${short(update.head)}, ${nextSteps.join(', ')}`,
          );
        } else {
          if (update.attemptedPush) advanced = number;
          if (
            update.kind === 'conflict' ||
            update.kind === 'approval' ||
            update.kind === 'push'
          ) {
            if (readCurrent()) {
              const files = update.overlappingFiles ?? [];
              const overlap = files.length
                ? `Overlapping files include ${files.join(', ')}.`
                : 'No overlapping files could be listed.';
              refuse(current!, head, update.kind, {
                branchUpdate: true,
                message: `https://github.com/${repo}/pull/${number} at ${head} could not update its branch. Reason: ${update.detail}. ${overlap} ${refusalActions[update.kind]}`,
              });
            } else delete refusals[number];
          } else if (update.kind === 'stale') {
            delete refusals[number];
          }
          if (update.kind === 'unreadable' || update.kind === 'push')
            failed = true;
          tell(number, `${at}: not updated, ${update.detail}`);
        }
        continue;
      }
      if (baseRefusal || refused.length) {
        const problems = [
          ...(baseRefusal ? [baseRefusal] : []),
          ...refused.map(({ reason }) => reason),
        ];
        tell(number, `${at}: not merged, ${problems.join('; ')}`);
        if (merges && ownerOf(pull.body)) {
          const awaiting = (() => {
            try {
              const pending = pendingFinalReviews(
                readReviews(paths),
                repo,
                number,
                head,
              );
              return refused.filter(({ reviewer }) => {
                const verdict = found.get(reviewer);
                const role = reviewer.toLowerCase();
                return (
                  !(verdict?.head === head && verdict.word !== 'UNKNOWN') &&
                  !((role === 'g5' || role === 'g6') && pending.has(role))
                );
              });
            } catch {
              // An unreadable queue does not establish that a review is missing.
              return [];
            }
          })();
          if (!baseRefusal && awaiting.length === 0) {
            resolveRefusal(number);
            continue;
          }
          const fresh = api<Pull>(`pulls/${number}`);
          if (
            fresh.number === number &&
            !pullProblem(project, fresh) &&
            fresh.head?.sha === head &&
            fresh.updated_at === pull.updated_at &&
            ownerOf(fresh.body) === ownerOf(pull.body)
          ) {
            const reason =
              change.status === 'identical'
                ? 'identical'
                : !baseRefusal
                  ? 'missing-reviews'
                  : awaiting.length
                    ? 'behind-and-reviews'
                    : 'behind';
            refuse(fresh, head, reason, {
              reviewers: awaiting.map(({ reviewer }) => reviewer),
            });
          } else resolveRefusal(number);
        }
        continue;
      }
      resolveRefusal(number);
      const why = [
        `${approvedBy.map(({ reviewer }) => reviewer).join(' and ')} approved`,
        ...carry(head),
        `${project.requiredChecks.map((check) => check.name).join(', ')} green`,
        `contains ${project.base}`,
      ].join(', ');
      if (!merges) {
        tell(
          number,
          `${at}: would merge (${why})${deps.write ? '; factory-merge.on is not there' : ''}`,
        );
        continue;
      }
      // The list may be a minute old: the pull request is read once more.
      const reread = api<Pull>(`pulls/${number}`);
      const again =
        pullProblem(project, reread) ??
        (reread.head?.sha !== head ? 'its head moved' : null);
      if (again) {
        delete refusals[number];
        tell(number, `${at}: not merged, ${again}`);
        continue;
      }
      if (landingRules) {
        followups[number] = {};
        save();
      }
      const attempt = () =>
        run('gh', [
          'pr',
          'merge',
          String(number),
          '--repo',
          repo,
          `--${project.mergeMethod}`,
          '--match-head-commit',
          head,
        ]);
      let result = attempt();
      let tries = 1;
      let landedAnyway = false;
      let moved: string | null = null;
      while (result.code !== 0 && serverError(result) && tries < MERGE_TRIES) {
        (deps.wait ?? sleep)(MERGE_RETRY_WAIT_MS * tries);
        // The failed call may have merged it, or the head may have moved since.
        const fresh = api<Pull>(`pulls/${number}`);
        if (fresh.merged === true) {
          landedAnyway = true;
          break;
        }
        moved =
          pullProblem(project, fresh) ??
          (fresh.head?.sha !== head ? 'its head moved' : null);
        if (moved) break;
        result = attempt();
        tries += 1;
      }
      if (moved) {
        delete refusals[number];
        tell(number, `${at}: not merged, ${moved}`);
        continue;
      }
      if (result.code !== 0 && !landedAnyway) {
        failed = true;
        const why = firstLine(result.stderr);
        const ours = serverError(result);
        tell(
          number,
          `${at}: merge refused by GitHub${ours ? ` (an error on GitHub's side, ${tries} tries)` : ''}: ${why}`,
        );

        const owner = ownerOf(reread.body);
        const pullUrl = `https://github.com/${repo}/pull/${number}`;
        if (!ours) {
          refuse(reread, head, 'merge', {
            message: `${pullUrl} at ${short(head)} is approved and green, but GitHub refused the merge: ${why}. If that is your branch (a push since, a conflict), fix it; otherwise tell the lead. The factory tries again on its next pass and messages you when it lands.`,
          });
        } else {
          delete refusals[number];
          if (owner && state.told[number] !== head) {
            const sent = deps.notify?.(
              owner,
              `${pullUrl} at ${short(head)} is approved and green, but GitHub failed the merge on its side (${why}). The factory tries again on its next pass, every ${PASS_EVERY_MS / 60_000} minutes, and messages you when it lands. Nothing for you to do: do not watch the factory's logs or GitHub for it.`,
            );
            if (sent === true || sent === 'absent') state.told[number] = head;
          }
        }
        continue;
      }
      delete refusals[number];
      merged = number;
      tell(number, `${at}: merged (${why})`);
      if (landingRules) settle(String(number), followups[number]!, true);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      failed = true;
      tell(number, `${at}: not merged, could not read ${error.message}`);
    }
  }
  for (const number of Object.keys(state.reviews))
    if (!(number in said)) delete state.reviews[number];
  for (const number of Object.keys(state.told))
    if (!(number in said)) delete state.told[number];
  state.said = said;
  save();
  return { lines, failed, merged };
}

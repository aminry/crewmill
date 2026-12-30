import { readTurns, mergeTurns, type Turns } from './merge-turns.ts';
import type { FactoryState } from './fold.ts';
import { current } from './state.ts';
import { receiptBook, repositoryState } from './repository-name.ts';
import { repositoryAfterRename } from './legacy-installation.ts';
// `crewmill factory-merge [--write]`: a repository merges its own pull
// requests, so nobody has to ask the lead to. Today that is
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
// gates, whose changeDifference this calls. G6 also
// requires a reproducible merge with matching file modes.
// Anything that cannot be read or compared refuses.
//
// Only the reviewers' login counts as a reviewer. It merges with
// `--match-head-commit`, so a push after the reads fails the merge. One merge a
// pass. An approved, green pull request that already contains the current base
// merges even while another pull request's branch update is pending. Otherwise,
// up to N (project.branchUpdatesInFlight, default 2, capped by available CI
// slots) clean behind pull requests can update their branches in parallel to
// run CI before a later pass merges them. A merge GitHub fails with an error of
// its own (a 5xx, GraphQL's "Something went wrong", a timeout) is tried again
// in the same pass, after a wait and a fresh read that shows whether the failed
// call merged it after all; a refusal is told once per head to the session that
// owns the pull request, so it waits for the landing notice instead of watching
// for the retry.
//
// With a merge queue (`factory.mergeQueue`) switched on by its repository
// variable, condition 4 goes and the pass never merges or updates a branch: it
// posts the queue command on every admitted head instead, which the queue
// tests on top of the base and lands (factory-queue.ts). It then follows each
// admitted head (answered, dequeued, landed), takes out a queued pull request
// whose admission does not hold, reports a landing it did not admit, closes
// `Fixes:` issues for Mergify landings, and holds the queue while the freeze
// variable is set. With GitHub's merge queue (`landing.queue` engine
// `github`) the same holds, with the queue on while a ruleset's merge queue
// rule applies to the base, one read of the whole queue a pass, and every
// queued pull request that fails the rules above taken out by the job, since
// GitHub's queue ignores the hold label (docs/contributing/landing.md,
// "GitHub's merge queue"). README.md, "Landing this repository".
//
// Dry unless `--write` and `factory-merge.on` in the factory home; a writing
// pass runs at most every PASS_EVERY_MS and prints a pull request's line only
// when it changed. Requests: see docs/contributing/landing.md, "Passes, branch
// updates and retries".
import {
  installedGuard,
  projectNamesIn,
  type PublicTextGuard,
} from './public-text.ts';
import { entryAt, Unreadable } from './github-entry.ts';
import { factorySettingsOnly } from './review-settings.ts';
import { namesTeam, ownerOf, PROJECT } from './project.ts';
import { readOwnerMarkers, withoutOwnerLines } from './pr-owner-markers.ts';
import { FORK_LINK } from './fork-link.ts';
import { ownerRecovery } from './pr-owner-recovery.ts';
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { rateProblem } from './github-reads.ts';
import type { Paths } from './log.ts';
import { sharedScratchRoot, ensureScratchRoot } from './scratch.ts';
import {
  gateDispatchArgs,
  gateDispatchDue,
  gateRunProblem,
  guardProblem,
  latestGateRun,
} from './review-gates-guard.ts';
import {
  CONTRACT_RUNS_SWITCH,
  contractPlan,
  contractProblem,
  readContractState,
  type ContractTarget,
} from './contract-runs.ts';
import { contractTargets } from './contract-targets.ts';
import { fixedIssueLines } from '../train/fixed-issues.ts';
import { changeDifference, type ChangedFile } from './patch-comparison.ts';
import {
  handoffRefs,
  REVERT_WINDOW_MS,
  type FactoryLanding,
} from './task-runner.ts';
import { taskStore } from './task-store/index.ts';
import { CLAIM_TTL_MS } from './claims.ts';
import {
  FACTORY,
  G6_NAME,
  PRODUCT_REPO,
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
  UUID,
} from './review-request.ts';
import type { Runner } from './runner.ts';
import {
  isSetupTestBranch,
  onlySetupMarker,
} from './merge-queue/setup-test.ts';
import {
  foldInCount,
  foldInNotice,
  foldInReason,
  pendingFoldIns,
  releases,
} from './fold-in-hold.ts';
import {
  ACK_MS,
  AUDIT_PAGE,
  AUDIT_WINDOW_MS,
  MERGE_RETRY_WAIT_MS,
  MERGE_TRIES,
  configuredQueueEngineForProject,
  noneEngineForProject,
  serverError,
  type MergeQueueEngine,
  type PullRef,
  type QueueMode,
} from './merge-queue/index.ts';

export { MERGE_RETRY_WAIT_MS, MERGE_TRIES, serverError };

/** A writing pass runs at most this often. */
export const PASS_EVERY_MS = 5 * 60_000;
/** The most open pull requests judged in one pass, oldest first. */
export const PULLS_PER_PASS = 10;
/** A refusal for want of an approval is read again at least this often, even with nothing new. */
export const REVIEWS_KEPT_MS = 30 * 60_000;
/** Give an updated head a CI run before releasing its in-flight slot. */
export const UPDATED_CI_WAIT_MS = 30 * 60_000;
/** Default maximum number of branch updates kept in flight at once. */
export const DEFAULT_BRANCH_UPDATES_IN_FLIGHT = 2;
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
  settingsOnly = false,
): string | null {
  if (!reviewer.needed) return 'every change';
  if (settingsOnly && reviewer.name === G6_NAME) return null;
  if (files.length === 0 || files.length >= FILE_LIMIT)
    return reviewer.inDefault === false
      ? null
      : 'the list of files may be incomplete';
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
  user?: { login?: string } | null;
  created_at?: string;
  updated_at?: string;
  labels?: { name?: string }[];
  base?: {
    ref?: string;
    /** GitHub's visibility of the base repository; missing counts as private. */
    repo?: { private?: boolean } | null;
  } | null;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string } | null;
  } | null;
  /** Only a single pull request's read has these. */
  merged?: boolean;
  mergeable?: boolean | null;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  merged_by?: { login?: string } | null;
  title?: string;
  body?: string | null;
  /** A fork's body as read had owner-marker lines, which asRead dropped. */
  ownerLines?: boolean;
}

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

/**
 * Whether a pull request's head is not a branch of the repository: a fork's,
 * or one whose repository GitHub no longer has.
 */
export const fromFork = (project: Pick<Project, 'repo'>, pull: Pull) =>
  pull.head?.repo?.full_name !== project.repo;

/**
 * A fork's pull request as the merge job reads it: every line of its body
 * that mentions an owner marker dropped (withoutOwnerLines), since anyone
 * can write them there. Its notices go to the lead, and no session owns it.
 */
export function asRead<T>(project: Pick<Project, 'repo'>, value: T): T {
  const one = (pull: unknown) => {
    if (
      !pull ||
      typeof pull !== 'object' ||
      !('head' in pull) ||
      // GitHub always gives the head's repository, null once a fork is gone.
      (pull as Pull).head?.repo === undefined ||
      !fromFork(project, pull as Pull) ||
      typeof (pull as Pull).body !== 'string'
    )
      return pull;
    const body = withoutOwnerLines((pull as Pull).body!);
    return {
      ...(pull as Pull),
      body,
      // What was dropped is refused, not landed unread (pullProblem).
      ...(body !== (pull as Pull).body ? { ownerLines: true } : {}),
    };
  };
  return (Array.isArray(value) ? value.map(one) : one(value)) as T;
}

/**
 * Whether the merge job takes pull requests from forks of this repository:
 * only once the project switched them on (`factory.forks`, off by default,
 * since a fork's CI must first run on hosted runners with no secrets), only
 * in the factory's own repository, and only through the merge queue, which
 * tests the change on top of the base so the job never updates, checks out or
 * merges a fork's branch itself. Each fork also needs that repository public
 * (pullProblem): a private one runs every job on the factory's own slots,
 * with the projects' deploy keys.
 */
export const takesForks = (
  project: Pick<Project, 'repo' | 'forks'>,
  queueOn: boolean,
  factoryRepo: string = FACTORY.repo,
) =>
  project.forks === true &&
  queueOn &&
  project.repo.toLowerCase() === factoryRepo.toLowerCase();

/**
 * Why a fork's pull request needs this reviewer whatever it changes: every
 * gate of the policy's default set, and G6, with no path class lowering it.
 */
export const forkNeeds = (reviewer: Reviewer): string | null =>
  reviewer.inDefault !== false || reviewer.requiresCleanMerge
    ? "it is a fork's pull request"
    : null;

/** Why the pull request is no candidate at all, or null. Reads nothing. */
export function pullProblem(
  project: Project,
  pull: Pull,
  guard: PublicTextGuard = installedGuard(),
  forks = false,
): string | null {
  if (pull.state !== undefined && pull.state !== 'open')
    return 'it is not open';
  if (pull.base?.ref !== project.base) return `its base is not ${project.base}`;
  if (
    fromFork(project, pull) &&
    (!forks || typeof pull.head?.repo?.full_name !== 'string')
  )
    return 'its branch is not in this repository';
  if (fromFork(project, pull) && pull.base?.repo?.private !== false)
    return "it is a fork's, and the factory takes forks only in a public repository";
  if (!SHA.test(String(pull.head?.sha))) return 'its head cannot be read';
  if (pull.draft !== false) return 'it is a draft';
  if ((pull.labels ?? []).some((label) => label.name === project.holdLabel))
    return `it has the ${project.holdLabel} label`;
  // The lines asRead dropped would land in main's history unchecked.
  if (pull.ownerLines)
    return "its body has owner-marker lines, which a fork's may not";
  // The factory's repository is public, and a squash lands both in its
  // history; a project's own pull requests cite the project by design.
  if (
    guard.factoryRepo !== undefined &&
    project.repo.toLowerCase() === guard.factoryRepo &&
    projectNamesIn(`${pull.title ?? ''}\n${pull.body ?? ''}`, guard.terms)
      .length
  )
    return 'its title or body names a project';
  return null;
}

/** The most a fork's title and body may hold together, as GitHub caps a body. */
export const FORK_TEXT_LIMIT = 65_536;

/**
 * Why a fork's title or body may not land, or null. Which issues a fork closes
 * is GitHub's own answer (forkClosingProblem), and its commit messages never
 * reach the base (`.mergify.yml`'s fork rule squashes to `<title> (#<number>)`
 * alone). The title is that commit's subject, so it names no issue or pull
 * request at all: no `#` and a digit, no `GH-` and a digit (GitHub's other
 * spelling of a reference), no issue or pull request URL.
 */
export function forkTextProblem(pull: Pull): string | null {
  const title = pull.title ?? '';
  if (title.length + (pull.body ?? '').length > FORK_TEXT_LIMIT)
    return `its title and body are longer than ${FORK_TEXT_LIMIT} characters together`;
  if (/#\s*\d|\bgh-\d|\/(?:issues|pull)\/\d/i.test(title))
    return "its title names an issue or pull request (`#` and a digit, `GH-` and a digit, or an issue URL), which a fork's, the subject of its squash commit, may not";
  return null;
}

/**
 * The issues the lead linked a fork's pull request to, from its comments: the
 * factory login's whose whole first line is `fork-fixes N` (crewmill
 * fork-link). Every factory session holds that login, the same trust as a
 * verdict comment: only factory sessions post it, and only the lead through
 * `crewmill fork-link`.
 */
export function forkLinksIn(
  project: Pick<Project, 'reviewerLogin'>,
  comments: readonly ({
    body?: unknown;
    user?: { login?: string } | null;
  } | null)[],
): Set<number> {
  const linked = new Set<number>();
  for (const note of comments) {
    if (note?.user?.login !== project.reviewerLogin) continue;
    const first = String(note.body ?? '').split(/\r?\n/, 1)[0];
    const match = new RegExp(`^${FORK_LINK} ([1-9]\\d{0,6})$`).exec(
      first ?? '',
    );
    if (match) linked.add(Number(match[1]));
  }
  return linked;
}

/** An issue GitHub will close when a pull request lands, as `owner/name#N`. */
export interface ClosingIssue {
  repo: string;
  number: number;
}

/**
 * Why a fork may not land for the issues GitHub will close with it, or null:
 * `closingIssues` is GitHub's `closingIssuesReferences` at its head (null when
 * GitHub would not say), and `linked` the issues of `issueRepo` the lead
 * linked it to (`crewmill fork-link`). Every issue it closes must be linked.
 */
export function forkClosingProblem(
  closingIssues: readonly ClosingIssue[] | null,
  linked: ReadonlySet<number>,
  issueRepo: string,
): string | null {
  if (!closingIssues)
    return 'GitHub would not say which issues it closes at this head';
  const unlinked = closingIssues.filter(
    ({ repo, number }) =>
      repo.toLowerCase() !== issueRepo.toLowerCase() || !linked.has(number),
  );
  return unlinked.length
    ? `it would close ${unlinked.map(({ repo, number }) => `${repo}#${number}`).join(', ')}, which the lead has not linked it to with \`crewmill fork-link\``
    : null;
}

/**
 * The issues GitHub will close when a pull request lands, at `head`, or null
 * when GitHub would not say: another head, an unreadable answer, or more than
 * one page of them.
 */
export function readClosingIssues(
  run: Runner,
  repo: string,
  number: number,
  head: string | null,
): ClosingIssue[] | null {
  const closed = taskStore(run, { repo }).closedBy({ repo, number, head });
  return closed
    ? closed.map(({ repo: at, id }) => ({ repo: at, number: Number(id) }))
    : null;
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

/** Ask the factory's clean-merge verifier to reproduce the merge on the pinned base. */
export function cleanMergeRefusal(
  run: Runner,
  repository: string,
  approved: string,
  head: string,
  base: string | undefined,
  earlierBase: string | undefined,
  scratch: string,
  carryPaths: readonly string[] = [],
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
      join(import.meta.dirname, 'review-clean-merge-run.ts'),
      repository,
      approved,
      head,
      base,
      checked.root,
      ...carryPaths,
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
  postedAt?: string;
  head: string;
  word: string;
  approves: boolean;
  /** How many of its findings are `[fold-in]` items, when any (fold-in-hold.ts). */
  foldIns?: number;
  /** Set when a release of its head came after it (fold-in-hold.ts). */
  foldInsDeferred?: true;
}

/**
 * Each reviewer's latest verdict on pull request `number`, from the comments of
 * the reviewers' login (oldest first); only a comment that starts with the
 * reviewer's header is a verdict, so a header quoted further down is none.
 */
export function verdicts(
  project: Project,
  number: number,
  comments: readonly { login?: string; body: string; postedAt?: string }[],
): Map<string, Verdict> {
  const found = new Map<string, Verdict>();
  for (const { login, body, postedAt } of comments) {
    if (login !== project.reviewerLogin) continue;
    // A release defers only the fold-ins of the verdicts posted before it.
    let released = false;
    for (const [name, verdict] of found)
      if (verdict.foldIns && releases(body, verdict.head)) {
        found.set(name, { ...verdict, foldInsDeferred: true });
        released = true;
      }
    if (released) continue;
    for (const reviewer of project.reviewers) {
      const match = reviewer.header.exec(body);
      const sha = match?.groups?.sha;
      if (!match || !sha) continue;
      const named = match.groups?.number;
      if (named !== undefined && Number(named) !== number) continue;
      const foldIns = foldInCount(body);
      const listed = {
        ...(foldIns ? { foldIns } : {}),
        ...(postedAt ? { postedAt } : {}),
      };
      if (!reviewer.verdict) {
        const negative = match.groups?.negative;
        found.set(reviewer.name, {
          head: sha,
          word: negative?.toUpperCase() ?? 'APPROVE',
          approves: negative === undefined,
          ...listed,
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
        ...listed,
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

/** What `judgeGates` reads beyond the pull request's own change. */
export interface GateReads {
  /** The change of an approved earlier head; null when GitHub will not compare it. */
  compare: (sha: string) => Comparison | null;
  /** The change with the objects of its files without a patch (withBlobs). */
  withObjects: (sha: string, change: Comparison) => Comparison;
  /** Why the clean-merge proof of `approved` on the head fails, or null. */
  cleanMerge: (
    approved: string,
    base: string | undefined,
    earlierBase: string | undefined,
    carryPaths?: readonly string[],
  ) => string | null;
}

/** Each needed gate's judgement of one head. */
export interface GateJudgement {
  /** The gates that do not approve the head, with why. */
  refused: { reviewer: string; reason: string }[];
  /** The gates that approve it, and the head each approval was given on. */
  approvedBy: { reviewer: string; head: string }[];
  /** The head and every earlier head an approval was read from, with its change. */
  reviewed: { head: string; change: ChangedFile[] }[];
}

/**
 * Whether the gates the review policy needs for `change` approve `head`: each
 * needed reviewer's latest verdict approves it, or approves an earlier head
 * whose own change is the head's (carryProblem), with the clean-merge proof
 * where the reviewer requires it. A fork's approval counts on its exact head
 * alone. The merge job and the review-gates check (review-gates-check.ts)
 * both judge with this, so the two cannot disagree on a head.
 */
export function judgeGates(
  project: Pick<Project, 'reviewers' | 'carryPaths'>,
  {
    head,
    change,
    fork,
    found,
    settingsOnly,
  }: {
    settingsOnly?: boolean;
    head: string;
    change: Comparison;
    fork: boolean;
    found: ReadonlyMap<string, Verdict>;
  },
  reads: GateReads,
): GateJudgement {
  const refused: GateJudgement['refused'] = [];
  const approvedBy: GateJudgement['approvedBy'] = [];
  const reviewed: GateJudgement['reviewed'] = [{ head, change: change.files }];
  for (const reviewer of project.reviewers) {
    const needed = fork
      ? forkNeeds(reviewer)
      : neededFor(reviewer, change.files, settingsOnly);
    if (needed === null) continue;
    const given = found.get(reviewer.name);
    const verdict = verdictProblem(reviewer, given, head, needed);
    if (verdict) {
      refused.push({ reviewer: reviewer.name, reason: verdict });
      continue;
    }
    // A fork's approval counts on its exact head alone: a carry would read
    // and merge the fork's objects.
    if (fork && given!.head !== head) {
      refused.push({
        reviewer: reviewer.name,
        reason: `a fork's approval counts only on its exact head, not ${short(given!.head)}`,
      });
      continue;
    }
    const approved = given!.head;
    const read = approved === head ? change : reads.compare(approved);
    // Only a carry compares two heads, so only then are objects read.
    const earlier =
      approved === head || !read ? read : reads.withObjects(approved, read);
    let refusal = carryProblem(
      reviewer.name,
      approved,
      head,
      approved === head ? change : reads.withObjects(head, change),
      earlier,
    );
    // Even G5 must prove the complete tree difference for a path exception.
    // The ordinary clean-merge proof still applies to an unchanged patch.
    const listed =
      refusal !== null && project.carryPaths?.length
        ? project.carryPaths
        : undefined;
    if (
      approved !== head &&
      (listed || (refusal === null && reviewer.requiresCleanMerge))
    ) {
      const reason = reads.cleanMerge(
        approved,
        change.base_commit?.sha,
        earlier?.base_commit?.sha,
        listed,
      );
      if (!reason) refusal = null;
      else
        refusal = `${reviewer.name} has not approved ${short(head)}: its approval of ${short(approved)} does not carry, ${reason}`;
    }
    if (refusal === null)
      approvedBy.push({ reviewer: reviewer.name, head: approved });
    else refused.push({ reviewer: reviewer.name, reason: refusal });
    if (earlier && !reviewed.some((side) => side.head === approved))
      reviewed.push({ head: approved, change: earlier.files });
  }
  return { refused, approvedBy, reviewed };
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

/** A head the pass admitted to the merge queue (factory.mergeQueue). */
interface Queued {
  head: string;
  /** When it was admitted. */
  at: string;
  /** The queue command's comment, once GitHub has given its id. */
  comment?: number;
  /** The queue has answered the command. */
  acked?: boolean;
  /** The command went unanswered: the next admission of this head posts it once more. */
  retryDue?: boolean;
  /** The one retry of an unanswered command was posted. */
  retried?: boolean;
  /** The desk was told of the unanswered command. */
  reported?: boolean;
  /** Queued by somebody else, and found admissible. */
  adopted?: boolean;
  /** It left the queue at this head, which is then not admitted again. */
  dequeued?: { at: string; reason: string };
  /** The pull request's `updated_at` when its admission last held. */
  checked?: string;
}

interface BranchPending {
  owner?: string;
  delivered?: boolean;
  number: number;
  head: string;
  at: string;
}

interface PendingQueueNotice {
  key: string;
  message: string;
  owner?: string | null;
  ownerlessKey?: string;
  ownerlessMessage?: string;
  at: string;
}

interface State {
  turns?: Turns;
  /** When the last writing pass ran. */
  last?: string;
  /** Each open pull request's last line. */
  said: Record<string, string>;
  /** The repository `said` speaks of, for `crewmill status` (readFactoryMerge). */
  repo?: string;
  /** Refusals for want of an approval, kept while nothing on the pull request changes. */
  reviews: Record<string, Remembered>;
  /** Work left after merge, by repository and factory pull request number. */
  followups: Record<string, Record<string, Followup>>;
  /** The head and exact recipient of each refused merge notice. */
  told: Record<string, { head: string; owner: string }>;
  /** Actionable refusals for the current head, scoped to repository and PR. */
  refusals: Record<string, Record<string, Refusal>>;
  /** Branches updated by each repository's passes whose CI is still pending. */
  pending: Record<string, Record<string, BranchPending>>;
  /** Branch updates that need fresh approval, by repository and PR. */
  reviewHeads: Record<string, Record<string, string>>;
  /** The last list's open pull requests with no session owner marker (unownedPulls). */
  unowned: Record<string, string>;
  /** Heads admitted to the merge queue, by repository and PR. */
  queue: Record<string, Record<string, Queued>>;
  /** How often each open PR left the queue, by repository and PR. */
  dequeues: Record<string, Record<string, number>>;
  /** Admitted heads that landed, kept for the bypass audit, by repository and PR. */
  landedQueue: Record<string, Record<string, { head: string; at: string }>>;
  /** Pull requests a freeze put the hold label on, by repository. */
  held: Record<string, number[]>;
  /** Queue notices, commands, and closed-PR scans already delivered, by repository and key. */
  alerts: Record<string, Record<string, string>>;
  /** Undelivered unadmit/withdrawn notices retried even after Mergify removes `queued`. */
  pendingNotices: Record<string, Record<string, PendingQueueNotice>>;
  /** Rollout floor for closed-PR audit when upgrading from a state file without `alerts`/`landedQueue`. */
  auditSince: Record<string, string>;
  /** The last head each pull request's review-gates check was asked for, by repository and PR. */
  gateDispatches: Record<string, Record<string, { head: string; at: string }>>;
  /** The queue state the review-gates checks were last refreshed for, by repository. */
  gateRefresh: Record<string, string>;
}

function isBranchPending(value: unknown): value is BranchPending {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.number === 'number' &&
    Number.isSafeInteger(entry.number) &&
    entry.number > 0 &&
    typeof entry.head === 'string' &&
    SHA.test(entry.head) &&
    typeof entry.at === 'string' &&
    Number.isFinite(Date.parse(entry.at)) &&
    (entry.owner === undefined || typeof entry.owner === 'string') &&
    (entry.delivered === undefined || typeof entry.delivered === 'boolean')
  );
}

function readPending(
  raw: unknown,
  names: MergeNames,
): Record<string, Record<string, BranchPending>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const normalized: Record<string, Record<string, BranchPending>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isBranchPending(value)) {
      normalized[key] = { [String(value.number)]: value };
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const entries: Record<string, BranchPending> = {};
      for (const entry of Object.values(value as Record<string, unknown>)) {
        if (isBranchPending(entry)) entries[String(entry.number)] = entry;
      }
      if (Object.keys(entries).length) normalized[key] = entries;
    }
  }
  return transferredWork(normalized, names);
}

function readTold(raw: unknown): State['told'] {
  const told: State['told'] = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return told;
  for (const [number, value] of Object.entries(raw)) {
    // An old head-only receipt cannot identify who received the notice.
    // Discard it so the current exact owner receives one scoped receipt.
    if (!/^[1-9]\d*$/.test(number) || !value || typeof value !== 'object')
      continue;
    const entry = value as Record<string, unknown>;
    if (
      typeof entry.head === 'string' &&
      SHA.test(entry.head) &&
      typeof entry.owner === 'string' &&
      UUID.test(entry.owner)
    )
      told[number] = { head: entry.head, owner: entry.owner };
  }
  return told;
}

type CiSlotReading =
  | { kind: 'hosted' }
  | { kind: 'slots'; count: number }
  | { kind: 'fallback'; reason: string };

/**
 * Count online self-hosted CI slots matching `FACTORY_CI_RUNNER`, or return
 * `hosted` when the repository runs on GitHub-hosted runners (variable unset
 * or empty). Fails safe to 1 on unreadable runner state or when no repository
 * runner matches the label (for example, organization-level runners), and
 * returns 0 only when matching repository runners exist and are all offline.
 */
function onlineCiSlots(run: Runner, repo: string): CiSlotReading {
  const variable = run('gh', [
    'api',
    `repos/${repo}/actions/variables/FACTORY_CI_RUNNER`,
  ]);
  if (variable.code !== 0) {
    if (/\bHTTP 404\b/.test(variable.stderr)) return { kind: 'hosted' };
    return { kind: 'fallback', reason: 'could not read FACTORY_CI_RUNNER' };
  }
  let label: string;
  try {
    const parsed = JSON.parse(variable.stdout) as { value?: unknown };
    if (typeof parsed?.value !== 'string')
      return { kind: 'fallback', reason: 'could not read FACTORY_CI_RUNNER' };
    label = parsed.value.trim().toLowerCase();
  } catch {
    return { kind: 'fallback', reason: 'could not read FACTORY_CI_RUNNER' };
  }
  if (!label) return { kind: 'hosted' };
  const matched = new Set<number>();
  const online = new Set<number>();
  for (let page = 1; page <= 10; page += 1) {
    const result = run('gh', [
      'api',
      `repos/${repo}/actions/runners?per_page=100&page=${page}`,
    ]);
    if (result.code !== 0)
      return {
        kind: 'fallback',
        reason: 'could not read repository CI runners',
      };
    let parsed: { total_count?: unknown; runners?: unknown };
    try {
      parsed = JSON.parse(result.stdout) as {
        total_count?: unknown;
        runners?: unknown;
      };
    } catch {
      return {
        kind: 'fallback',
        reason: 'could not read repository CI runners',
      };
    }
    if (
      !Array.isArray(parsed?.runners) ||
      typeof parsed.total_count !== 'number' ||
      !Number.isSafeInteger(parsed.total_count) ||
      parsed.total_count < 0 ||
      (parsed.runners.length === 0 && parsed.total_count > 0)
    )
      return {
        kind: 'fallback',
        reason: 'could not read repository CI runners',
      };
    for (const runner of parsed.runners as {
      id?: unknown;
      status?: unknown;
      labels?: unknown;
    }[]) {
      if (
        typeof runner?.id === 'number' &&
        Number.isSafeInteger(runner.id) &&
        runner.id > 0 &&
        Array.isArray(runner.labels) &&
        runner.labels.some(
          (entry: { name?: unknown } | null | undefined) =>
            typeof entry?.name === 'string' &&
            entry.name.toLowerCase() === label,
        )
      ) {
        matched.add(runner.id);
        if (runner.status === 'online') online.add(runner.id);
      }
    }
    if (page * 100 >= parsed.total_count) break;
  }
  if (matched.size === 0)
    return {
      kind: 'fallback',
      reason: 'no repository runner matches FACTORY_CI_RUNNER',
    };
  return { kind: 'slots', count: online.size };
}

const scopedRecords = [
  'followups',
  'refusals',
  'pending',
  'reviewHeads',
  'queue',
  'dequeues',
  'landedQueue',
  'held',
  'alerts',
  'pendingNotices',
  'auditSince',
  'gateDispatches',
  'gateRefresh',
] as const;

interface MergeNames {
  repo: string;
  matches: (key: string) => boolean;
  writes: Map<object, () => unknown>;
}

function transferredRecords<T>(
  from: Record<string, T>,
  names: MergeNames,
): Record<string, T> {
  const { repo } = names;
  const result = { ...from };
  const key =
    Object.hasOwn(from, repo) && names.matches(repo)
      ? repo
      : Object.keys(from).find(names.matches);
  delete result[repo];
  if (key) result[repo] = from[key]!;
  if (key && key !== repo) {
    names.writes.set(result, () => {
      const stored = { ...result };
      delete stored[repo];
      if (Object.hasOwn(result, repo)) stored[key] = result[repo]!;
      else delete stored[key];
      return stored;
    });
  }
  return result;
}

/** A merge pass sees one repository. Preserve the original storage key for
 * each PR on save. The configured name wins only if it is unambiguous. */
function transferredWork<T>(
  from: Record<string, Record<string, T>>,
  names: MergeNames,
) {
  const { repo } = names;
  const keys = Object.keys(from).filter(names.matches);
  const view: Record<string, T> = Object.create(null);
  const owners = new Map<string, string>();
  for (const key of keys) {
    for (const [number, record] of Object.entries(from[key] ?? {})) {
      if (key !== repo && owners.get(number) === repo) continue;
      owners.set(number, key);
      view[number] = record;
    }
  }
  const result: Record<string, Record<string, T>> = { ...from };
  delete result[repo];
  if (keys.length) result[repo] = view;
  if (keys.some((key) => key !== repo)) {
    names.writes.set(result, () => {
      const stored = { ...result };
      delete stored[repo];
      for (const key of keys) stored[key] = Object.create(null);
      for (const [number, entry] of Object.entries(result[repo] ?? {})) {
        const key =
          owners.get(number) ?? (names.matches(repo) ? repo : keys[0]!);
        (stored[key] ??= {})[number] = entry;
      }
      return stored;
    });
  }
  return result;
}

export function admittedDrop(paths: Paths, number: number, head: string) {
  const entry = readState(paths, PRODUCT_REPO).queue[PRODUCT_REPO]?.[number];
  if (entry?.head !== head || entry.adopted || !entry.dequeued) return;
  return { ...entry.dequeued, admittedAt: entry.at };
}

function readState(
  paths: Paths,
  repo = FACTORY.repo,
  writes: MergeNames['writes'] = new Map(),
  book = receiptBook(paths.root, repositoryState(paths), 'factory-merge', repo),
): State {
  const { source: file, resolve } = book;
  const names: MergeNames = {
    repo,
    writes,
    matches: (key) =>
      repo === PRODUCT_REPO || repo === FACTORY.repo
        ? resolve(key) === repo
        : repositoryAfterRename(repo, key) === repo,
  };
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
    if (book.seed) {
      // Copy only names the old file can identify. In particular, a reused
      // configured key is never copied into the new ID's namespace.
      for (const key of scopedRecords) {
        const entries = read[key];
        if (entries && typeof entries === 'object')
          for (const name of Object.keys(entries))
            if (!book.resolve(name)) delete entries[name];
      }
    }
    if (
      (book.seed && typeof read.repo !== 'string') ||
      (typeof read.repo === 'string' && !names.matches(read.repo))
    ) {
      delete read.turns;
      delete read.said;
      delete read.reviews;
      delete read.told;
      delete read.unowned;
      delete read.last;
    }
    return {
      ...(typeof read.last === 'string' ? { last: read.last } : {}),
      turns: readTurns(read.turns),
      said: read.said && typeof read.said === 'object' ? read.said : {},
      ...(typeof read.repo === 'string' && names.matches(read.repo)
        ? { repo: read.repo }
        : {}),
      reviews:
        read.reviews && typeof read.reviews === 'object' ? read.reviews : {},
      followups:
        read.followups && typeof read.followups === 'object'
          ? transferredWork(read.followups, names)
          : {},
      told: readTold(read.told),
      refusals:
        read.refusals && typeof read.refusals === 'object'
          ? transferredWork(read.refusals, names)
          : {},
      pending: readPending(read.pending, names),
      reviewHeads:
        read.reviewHeads && typeof read.reviewHeads === 'object'
          ? transferredWork(read.reviewHeads, names)
          : {},
      unowned:
        read.unowned && typeof read.unowned === 'object' ? read.unowned : {},
      queue: records(read.queue, names),
      dequeues: records(read.dequeues, names),
      landedQueue: records(read.landedQueue, names),
      held: readHeld(read.held, names),
      alerts: records(read.alerts, names),
      pendingNotices: records(read.pendingNotices, names),
      auditSince:
        read.auditSince && typeof read.auditSince === 'object'
          ? transferredRecords(read.auditSince, names)
          : typeof read.last === 'string' &&
              read.alerts === undefined &&
              read.landedQueue === undefined
            ? { [repo]: read.last }
            : {},
      gateDispatches: records(read.gateDispatches, names),
      gateRefresh:
        read.gateRefresh && typeof read.gateRefresh === 'object'
          ? transferredRecords(read.gateRefresh, names)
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
      unowned: {},
      queue: {},
      dequeues: {},
      landedQueue: {},
      held: {},
      alerts: {},
      pendingNotices: {},
      auditSince: {},
      gateDispatches: {},
      gateRefresh: {},
    };
  }
}

function records<T>(
  raw: Record<string, Record<string, T>> | undefined,
  names: MergeNames,
): Record<string, Record<string, T>> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? transferredWork(raw, names)
    : {};
}

function readHeld(
  raw: Record<string, number[]> | undefined,
  names: MergeNames,
): Record<string, number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const normalized: Record<string, number[]> = {};
  for (const [key, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    normalized[key] = [
      ...new Set(
        list.filter(
          (one): one is number =>
            typeof one === 'number' && Number.isSafeInteger(one) && one > 0,
        ),
      ),
    ];
  }
  return transferredRecords(normalized, names);
}

/**
 * The open pull requests from the repository's own branches whose body has no
 * session owner marker, by number: their branch. `crewmill status` lists those
 * on a builder branch for adoption. A fork's pull request
 * cannot establish ownership, and a malformed marker is not a missing one
 * (adoption refuses it), so neither is listed, nor is another project's.
 */
export function unownedPulls(
  repo: string,
  pulls: readonly Pull[],
): Record<string, string> {
  const unowned: Record<string, string> = {};
  for (const pull of pulls) {
    const branch = pull.head?.ref;
    if (
      !Number.isSafeInteger(pull.number) ||
      pull.number <= 0 ||
      pull.head?.repo?.full_name !== repo ||
      typeof branch !== 'string' ||
      (pull.body != null && typeof pull.body !== 'string')
    )
      continue;
    const { owner, project, malformed } = readOwnerMarkers(pull.body ?? '');
    // Another project's pull request is not this project's to adopt (issue 342).
    if (
      owner === undefined &&
      !malformed &&
      (project === undefined || namesTeam(project, PROJECT.team))
    )
      unowned[pull.number] = branch;
  }
  return unowned;
}

/** The most recent verified factory landing of this exact owner session. */
export function factoryLandingFor(
  paths: Paths,
  owner: string,
  state?: FactoryState,
): FactoryLanding | undefined {
  const followups = readState(
    paths,
    FACTORY.repo,
    new Map(),
    state && receiptBook(paths.root, state, 'factory-merge', FACTORY.repo),
  ).followups;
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
  state?: FactoryState,
): string[] {
  const refusals = readState(
    paths,
    FACTORY.repo,
    new Map(),
    state && receiptBook(paths.root, state, 'factory-merge', FACTORY.repo),
  ).refusals;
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
  /** Claim authorization uses the wall clock even when this pass takes time. */
  clock?: () => Date;
  /** Merges only with this and `factory-merge.on`; else it says what it would do. */
  write: boolean;
  /** The repository and its rules (project.ts); this repository by default. */
  project?: Project;
  /** Tells the exact live builder session, or reports why it was not sent. */
  notify?: (owner: string, message: string) => boolean | 'absent';
  /** Receives branch update refusals with no live builder. */
  notifyDesk?: (message: string) => boolean;
  recover?: import('./pr-recovery.ts').RecoverPull;
  /** Waits between tries of a merge GitHub failed on its side; blocks by default. */
  wait?: (ms: number) => void;
  scratch?: string;
  /** The factory's own repository, which alone takes forks (FACTORY by default). */
  factoryRepo?: string;
  /** The projects the contract runs cover (contract-targets.ts); the installation's by default. */
  contractTargets?: () => ContractTarget[];
  /** Override the merge-queue engine (defaults to the project's configured engine). */
  engine?: MergeQueueEngine;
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
  const say = (line: string) => lines.push(`factory-merge: ${line}`);

  const writes: MergeNames['writes'] = new Map();
  const observed = current(paths);
  if (
    repo === PRODUCT_REPO &&
    observed.boundary &&
    observed.boundary.slug.toLowerCase() !== repo.toLowerCase()
  ) {
    say('waiting for collect to verify ' + repo);
    return { lines, failed: true, merged };
  }
  const book = receiptBook(paths.root, observed, 'factory-merge', repo);
  const stateFile = book.file;
  const state = readState(paths, repo, writes, book);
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
    writeFileSync(
      temp,
      JSON.stringify(state, (_key, value) => writes.get(value)?.() ?? value),
      { mode: 0o600 },
    );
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
    let parsed: T;
    try {
      parsed = JSON.parse(result.stdout) as T;
    } catch {
      throw new Unreadable(`${path.split('?')[0]}: not JSON`);
    }
    // A fork's body never names an owner here (asRead).
    return readRepo === repo && /^pulls(?:\?|\/\d+$)/.test(path)
      ? asRead(project, parsed)
      : parsed;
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
  // The issues the lead linked a fork's pull request to (forkLinksIn).
  const forkLinks = (number: string): Set<number> => {
    const pages = api<
      ({ body?: unknown; user?: { login?: string } | null } | null)[][]
    >(`issues/${number}/comments?per_page=100`, true);
    if (!Array.isArray(pages) || !pages.every(Array.isArray))
      throw new Unreadable('pull request comments');
    return forkLinksIn(project, pages.flat());
  };
  // At admission an unreadable link is none: a fork that closes any issue
  // then waits, and one that closes none needs no link.
  const forkLinksOrNone = (number: string): Set<number> => {
    try {
      return forkLinks(number);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      return new Set();
    }
  };
  // The backstop after a fork landed: GitHub closed what its references say,
  // and admission let only linked ones through, so any other closed one is
  // reopened. Throws Unreadable to be tried again.
  const reopenUnlinked = (number: string, linked: Set<number>): string[] => {
    const closing = readClosingIssues(run, repo, Number(number), null);
    if (!closing) throw new Unreadable('the issues it closed');
    const issueRepo = landingRules?.issueRepo ?? repo;
    const reopened: string[] = [];
    for (const { repo: at, number: issue } of closing) {
      if (at.toLowerCase() === issueRepo.toLowerCase() && linked.has(issue))
        continue;
      const targetStore = taskStore(run, { repo: at });
      const read = targetStore.inspect(String(issue));
      if (read.kind === 'error' || read.kind === 'not_found')
        throw new Unreadable('issue state');
      if (read.kind !== 'closed') continue;
      try {
        targetStore.update(String(issue), { state: 'open' });
      } catch {
        throw new Unreadable('could not reopen');
      }
      reopened.push(`${at}#${issue}`);
    }
    return reopened;
  };
  const settle = (
    number: string,
    job: Followup,
    justMerged = false,
    prefetched?: Pull,
  ) => {
    if (!landingRules) return;
    if (!job.landing) {
      try {
        const pull =
          prefetched ??
          api<{
            merged?: boolean;
            merged_at?: string | null;
            merge_commit_sha?: string | null;
            body?: string | null;
            head?: Pull['head'];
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
        // A fork names no owner and no handoff, and its `Fixes:` lines close
        // only an issue the lead linked it to (forkLinks).
        const fork = fromFork(project, pull as Pull);
        const body = fork
          ? withoutOwnerLines(pull.body ?? '')
          : (pull.body ?? '');
        const owner = fork ? null : ownerOf(body);
        const fixes = fixedIssueLines(body, landingRules.fixLine);
        const linked = fork ? forkLinks(number) : undefined;
        const reopened = linked ? reopenUnlinked(number, linked) : [];
        for (const issue of reopened)
          say(`#${number}: reopened ${issue}, which the lead had not linked`);
        if (reopened.length)
          deps.notifyDesk?.(
            `https://github.com/${repo}/pull/${number} landed from a fork and GitHub closed ${reopened.join(', ')}, which nobody linked with crewmill fork-link, so the factory reopened it. Check how it passed admission.`,
          );
        const issues = linked
          ? fixes.filter((issue) => linked.has(issue))
          : fixes;
        const unlinked = fixes.filter((issue) => !issues.includes(issue));
        for (const issue of unlinked)
          say(
            `#${number}: left issue ${issue} open, the lead has not linked this fork to it`,
          );
        // Read once, when the landing is recorded: a link posted later is not
        // read, so the lead hears of what stays open.
        if (unlinked.length)
          deps.notifyDesk?.(
            `https://github.com/${repo}/pull/${number} landed from a fork naming ${unlinked.map((issue) => `issue ${issue}`).join(', ')} on a Fixes: line that nobody linked with crewmill fork-link, so the factory left it open. Close it by hand if the landing fixed it.`,
          );
        job.landing = {
          sha,
          at,
          owner,
          issues,
          handoffIssues: fork ? [] : handoffRefs(body, landingRules.issueRepo),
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
      const targetStore = taskStore(run, { repo: target });
      const id = String(issue);
      const body = `Fixed by ${pullUrl}, merged as ${landing.sha}.`;
      try {
        const read = targetStore.inspect(id);
        if (read.kind === 'pull_request') {
          say(`#${number}: ${target}#${issue} is a pull request`);
          return false;
        }
        if (read.kind === 'closed') return false;
        if (read.kind !== 'open') throw new Unreadable('issue state');
        let notes;
        try {
          notes = targetStore.comments(id, { all: true });
        } catch {
          throw new Unreadable('issue comments');
        }
        if (
          !notes.some(
            (note) =>
              note.body === body && note.authorLogin === project.reviewerLogin,
          )
        ) {
          try {
            targetStore.comment(id, body);
          } catch {
            throw new Unreadable('could not comment');
          }
        }
        try {
          targetStore.close(id, 'completed');
        } catch {
          throw new Unreadable('could not close');
        }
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

  // With a merge queue switched on, the pass admits through the queue engine
  // instead of the `none` engine's direct merge. An unreadable switch stops both.
  const noneEngine =
    deps.engine?.kind === 'none'
      ? deps.engine
      : noneEngineForProject(project, run);
  const queueEngine =
    deps.engine !== undefined
      ? deps.engine.kind === 'none'
        ? undefined
        : deps.engine
      : configuredQueueEngineForProject(project, run);
  const mode: QueueMode = queueEngine ? queueEngine.mode() : { kind: 'off' };
  if (mode.kind === 'unreadable') {
    say(`${mode.reason}: nothing is merged or queued this pass`);
    save();
    return { lines, failed: true, merged };
  }
  const activeEngine =
    mode.kind === 'on' && queueEngine ? queueEngine : noneEngine;
  const queueOn = activeEngine.kind !== 'none';
  const notices = (queueEngine ?? activeEngine).notices;
  // Only a queue that lands a fork as its title alone takes forks.
  const forks = takesForks(
    project,
    queueOn && activeEngine.takesForks,
    deps.factoryRepo,
  );
  const freezeState =
    mode.kind === 'on' ? mode.freeze : ({ kind: 'off' } as const);
  const frozen = freezeState.kind !== 'off';
  if (freezeState.kind === 'unreadable') {
    failed = true;
    say(`${freezeState.reason}: treating the merge queue as frozen this pass`);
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
  const open = new Map(pulls.map((pull) => [String(pull.number), pull]));
  // An engine whose pull request fields do not show the queue (`github`) is
  // read once, after the list, so the list is never newer than the queue.
  const queueRead = queueEngine?.readQueue?.();
  if (queueRead && !queueRead.ok) {
    say(`${queueRead.error}: nothing is merged or queued this pass`);
    save();
    return { lines, failed: true, merged };
  }
  const queueEntries = queueRead?.entries;
  const pullUrl = (number: number | string) =>
    `https://github.com/${repo}/pull/${number}`;
  const labelled = (pull: Pull, name: string) =>
    (pull.labels ?? []).some((label) => label.name === name);
  const pullRefOf = (pull: Pull): PullRef => ({
    repo,
    number: Number(pull.number),
    head: pull.head?.sha,
    base: pull.base?.ref ?? project.base,
    labels: (pull.labels ?? []).flatMap((label) =>
      typeof label.name === 'string' ? [label.name] : [],
    ),
    state: pull.state,
    merged: pull.merged,
    mergedBy: pull.merged_by?.login ?? null,
    mergeCommitSha: pull.merge_commit_sha ?? null,
    mergedAt: pull.merged_at ?? null,
    ...(queueEntries
      ? { queueEntry: queueEntries.get(Number(pull.number)) ?? null }
      : {}),
  });
  const isQueuedByEngine = (pull: Pull): boolean => {
    if (!queueEngine) return false;
    const status = queueEngine.status(pullRefOf(pull));
    return status.kind === 'queued' || status.kind === 'checking';
  };
  /**
   * Whether a pull request is the merge-queue setup step's test
   * (merge-queue/setup-test.ts): the queue tests and lands it, and the job
   * neither holds, dequeues nor audits it. Only a same-repository pull request
   * from a test branch costs a read of its files, once a head; a string is why
   * that read failed.
   */
  const setupTests = new Map<string, boolean>();
  const setupTest = (pull: Pull): boolean | string => {
    if (
      !queueEngine ||
      pull.head?.repo?.full_name !== project.repo ||
      !isSetupTestBranch(pull.head?.ref) ||
      !pull.head?.sha
    )
      return false;
    const key = `${pull.number}:${pull.head.sha}`;
    const known = setupTests.get(key);
    if (known !== undefined) return known;
    try {
      const pages = api<unknown>(
        `pulls/${pull.number}/files?per_page=100`,
        true,
      );
      const test = onlySetupMarker(Array.isArray(pages) ? pages.flat() : null);
      setupTests.set(key, test);
      return test;
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      return error.message;
    }
  };
  const queue = (state.queue[repo] ??= {});
  const dequeues = (state.dequeues[repo] ??= {});
  const landedQueue = (state.landedQueue[repo] ??= {});
  const held = (state.held[repo] ??= []);
  const alerts = (state.alerts[repo] ??= {});
  const pendingNotices = (state.pendingNotices[repo] ??= {});
  const auditFloor = Date.parse(state.auditSince[repo] ?? '');
  for (const [key, notice] of Object.entries(pendingNotices)) {
    if (!(now.getTime() - Date.parse(notice.at) < 2 * AUDIT_WINDOW_MS)) {
      say(`dropped expired queue notice ${key}`);
      delete pendingNotices[key];
    }
  }
  const queuedForRepair = (pull: Pull) => {
    if (!queueEngine) return false;
    if (isQueuedByEngine(pull)) return true;
    const entry = queue[pull.number];
    return Boolean(
      queueOn &&
      entry &&
      entry.head === pull.head?.sha &&
      !entry.dequeued &&
      !entry.retryDue,
    );
  };
  const recover = merges
    ? ownerRecovery(paths, run, deps.clock ?? (() => new Date()), say)
    : undefined;
  const repairPullOwner = (pull: Pull, expected = pull.number) => {
    if (!recover || queuedForRepair(pull)) return true;
    if (
      pull.number !== expected ||
      pull.head?.repo?.full_name !== repo ||
      !pull.head.ref ||
      !pull.head.sha ||
      typeof pull.body !== 'string'
    )
      return true;
    const recovered = recover(repo, {
      number: pull.number,
      body: pull.body,
      branch: pull.head.ref,
      head: pull.head.sha,
    });
    if (recovered.kind === 'defer') return false;
    if (recovered.kind === 'repaired') {
      pull.body = recovered.pull.body;
      pull.updated_at = recovered.pull.updated_at ?? pull.updated_at;
    }
    return true;
  };
  const deferred = new Set(
    pulls.filter((pull) => !repairPullOwner(pull)).map(({ number }) => number),
  );
  state.unowned = unownedPulls(repo, pulls);
  for (const [key, at] of Object.entries(alerts))
    if (!(now.getTime() - Date.parse(at) < 2 * AUDIT_WINDOW_MS))
      delete alerts[key];
  for (const [number, landing] of Object.entries(landedQueue))
    if (!(now.getTime() - Date.parse(landing.at) < 2 * AUDIT_WINDOW_MS))
      delete landedQueue[number];
  for (const number of Object.keys(dequeues))
    if (!open.has(number)) delete dequeues[number];
  /** Sends `message` once for `key`, to the owner when named, else to the desk. */
  const once = (
    key: string,
    message: string,
    owner?: string | null,
  ): boolean | 'absent' => {
    if (alerts[key]) return true;
    const sent = owner
      ? (deps.notify?.(owner, message) ?? false)
      : owner === null
        ? 'absent'
        : (deps.notifyDesk?.(message) ?? false);
    if (sent === true || sent === 'absent') {
      alerts[key] = now.toISOString();
      save();
    } else {
      failed = true;
      say(`could not deliver ${key.split(':')[0]} notice, will retry`);
    }
    return sent;
  };
  /**
   * Delivers `message` to `owner`, falling back to `ownerlessMessage` on the
   * desk when `owner` has no live session. Marks `ownerKey` delivered only once
   * either the owner or the desk actually receives it, so a desk failure on an
   * absent owner retries cleanly on the next pass.
   */
  const deliverToOwnerOrDesk = (
    ownerKey: string,
    ownerlessKey: string,
    message: string,
    ownerlessMessage: string,
    owner: string | null,
  ): boolean => {
    if (alerts[ownerKey] || alerts[ownerlessKey]) return true;
    // A withdrawal is our own dequeue request. Its notice can precede the
    // engine releasing the pull request, so a gone-owner recovery may wait
    // and retry through the existing pending-notice record.
    const withdrawn = /^withdrawn:([1-9]\d*):([0-9a-f]{40})$/.exec(ownerKey);
    if (withdrawn && deps.recover) {
      const recovered = deps.recover({
        repo,
        number: Number(withdrawn[1]),
        head: withdrawn[2]!,
        notice: { kind: 'dequeue' },
        factoryAdmission: true,
      });
      if (recovered !== null) {
        if (recovered) {
          alerts[ownerKey] = now.toISOString();
          save();
          return true;
        }
        const stillQueued = pulls.some(
          (pull) =>
            String(pull.number) === withdrawn[1] &&
            pull.head?.sha === withdrawn[2] &&
            isQueuedByEngine(pull),
        );
        if (!stillQueued) failed = true;
        say(
          stillQueued
            ? `waiting for the queue to release ownerless pull request #${withdrawn[1]}`
            : `could not record withdrawn ownerless pull request #${withdrawn[1]}, will retry`,
        );
        return false;
      }
    }
    const sent = owner ? (deps.notify?.(owner, message) ?? false) : 'absent';
    if (sent === true) {
      alerts[ownerKey] = now.toISOString();
      save();
      return true;
    }
    if (sent === 'absent') {
      if (once(ownerlessKey, ownerlessMessage) === true) {
        alerts[ownerKey] = now.toISOString();
        save();
        return true;
      }
      return false;
    }
    failed = true;
    say(`could not deliver ${ownerKey.split(':')[0]} notice, will retry`);
    return false;
  };
  const deliverDequeue = (number: string, entry: Queued, pull: Pull) => {
    const message = notices.dequeued(
      pullUrl(number),
      entry.head,
      project.base,
      entry.dequeued!.reason,
    );
    const key = `${number}:${entry.head}:${dequeues[number] ?? 0}`;
    if (
      !alerts[`dequeued:${key}`] &&
      !alerts[`ownerless:${key}`] &&
      !repairPullOwner(pull, Number(number))
    )
      return;
    if (
      !alerts[`dequeued:${key}`] &&
      !alerts[`ownerless:${key}`] &&
      deps.recover
    ) {
      const recovered = deps.recover({
        repo,
        number: Number(number),
        head: entry.head,
        notice: { kind: 'dequeue' },
        ...(entry.adopted ? {} : { factoryAdmission: true }),
      });
      if (recovered !== null) {
        if (recovered) {
          alerts[`dequeued:${key}`] = now.toISOString();
          save();
        } else {
          if (!isQueuedByEngine(pull)) failed = true;
          say(
            `could not record dequeued ownerless pull request #${number}, will retry`,
          );
        }
        return;
      }
    }
    deliverToOwnerOrDesk(
      `dequeued:${key}`,
      `ownerless:${key}`,
      message,
      notices.ownerless(message),
      ownerOf(pull.body),
    );
    if ((dequeues[number] ?? 0) >= 2)
      once(`repeated:${key}`, notices.repeated(message));
  };
  /** Pull requests whose freeze hold this pass lifted: still held for the queue. */
  const lifted = new Set<string>();
  /** Pull requests whose head moved since admission yet the engine still holds queued. */
  const movedInQueue = new Map<string, string>();
  /** Tracked landings whose desk alert failed this pass and will retry from `queue`. */
  const pendingLandingAlert = new Set<string>();
  if (merges && queueEngine) {
    // Retry any undelivered unadmit/withdrawn notices even after the engine releases the pull request.
    for (const [key, notice] of Object.entries(pendingNotices)) {
      const done =
        notice.owner !== undefined &&
        notice.ownerlessKey &&
        notice.ownerlessMessage
          ? deliverToOwnerOrDesk(
              notice.key,
              notice.ownerlessKey,
              notice.message,
              notice.ownerlessMessage,
              notice.owner,
            )
          : once(notice.key, notice.message) === true;
      if (done) {
        delete pendingNotices[key];
        save();
      }
    }
    // A freeze holds everything queued or admitted; its end lifts only those holds.
    if (freezeState.kind === 'on') {
      for (const pull of pulls) {
        const entry = queue[pull.number];
        if (
          labelled(pull, project.holdLabel) ||
          !(
            isQueuedByEngine(pull) ||
            (entry?.head === pull.head?.sha && !entry.dequeued)
          )
        )
          continue;
        // The setup step's test stays in the queue. One whose files cannot be
        // read gets the hold label, which GitHub's queue ignores; the judging
        // pass below leaves it queued and judges it once its files read.
        if (setupTest(pull) === true) {
          say(`#${pull.number}: the merge queue setup test, left in the queue`);
          continue;
        }
        const added = !held.includes(pull.number);
        if (added) {
          held.push(pull.number);
          save();
        }
        const hold = run('gh', [
          'api',
          '--method',
          'POST',
          `repos/${repo}/issues/${pull.number}/labels`,
          '-f',
          `labels[]=${project.holdLabel}`,
        ]);
        if (hold.code !== 0) {
          if (added && !serverError(hold)) {
            held.splice(held.indexOf(pull.number), 1);
            save();
          }
          failed = true;
          say(`#${pull.number}: could not hold it for the freeze, will retry`);
          continue;
        }
        pull.labels = [...(pull.labels ?? []), { name: project.holdLabel }];
        say(`#${pull.number}: held for the queue freeze`);
      }
    } else if (freezeState.kind === 'off' && held.length > 0) {
      const rollbackFreeze = queueOn
        ? ({ kind: 'off' } as const)
        : queueEngine.freezeState();
      if (rollbackFreeze.kind === 'unreadable') {
        failed = true;
        say(
          `${rollbackFreeze.reason}: keeping the queue freeze holds this pass`,
        );
      } else if (rollbackFreeze.kind === 'off') {
        for (const number of [...held]) {
          const pull = open.get(String(number));
          if (pull && labelled(pull, project.holdLabel)) {
            const lift = run('gh', [
              'api',
              '--method',
              'DELETE',
              `repos/${repo}/issues/${number}/labels/${encodeURIComponent(project.holdLabel)}`,
            ]);
            if (lift.code !== 0 && !/\bHTTP 404\b/.test(lift.stderr)) {
              failed = true;
              say(`#${number}: could not lift the freeze's hold, will retry`);
              continue;
            }
            pull.labels = (pull.labels ?? []).filter(
              (label) => label.name !== project.holdLabel,
            );
            lifted.add(String(number));
            say(`#${number}: lifted the queue freeze's hold`);
          }
          held.splice(held.indexOf(number), 1);
          save();
        }
      }
    }

    // What became of each admitted head: landed, pushed over, answered, dequeued.
    for (const [number, entry] of Object.entries(queue)) {
      const url = pullUrl(number);
      try {
        const pull = open.get(number);
        if (!pull) {
          const read = api<Pull>(`pulls/${number}`);
          const closedStatus = queueEngine.status(pullRefOf(read), {
            inspect: read.merged === true,
          });
          // A landing the engine could not read stays the job's admission
          // and is read again next pass, never taken for somebody else's.
          if (closedStatus.kind === 'unreadable') {
            failed = true;
            say(
              `#${number}: could not read its landing: ${closedStatus.error}`,
            );
            continue;
          }
          if (closedStatus.kind === 'landed') {
            const byOther =
              (entry.dequeued && !closedStatus.byEngine) ||
              (read.merged_by?.login !== undefined && !closedStatus.byEngine);
            if (byOther) {
              const landedAt = Date.parse(String(read.merged_at ?? ''));
              const cutoff = Math.max(
                mode.kind === 'on' ? mode.since : 0,
                Number.isFinite(auditFloor) ? auditFloor : 0,
              );
              const needsBypass =
                mode.kind === 'on' &&
                (!Number.isFinite(landedAt) || landedAt >= cutoff);
              if (
                !needsBypass ||
                once(
                  `bypass:${number}`,
                  notices.bypass(
                    url,
                    read.merge_commit_sha,
                    project.base,
                    read.merged_by?.login,
                  ),
                ) === true
              ) {
                delete queue[number];
                save();
              } else {
                pendingLandingAlert.add(number);
              }
              continue;
            }
            const landedHead = String(read.head?.sha ?? '');
            if (landedHead && landedHead !== entry.head) {
              if (
                once(
                  `moved:${number}`,
                  notices.headMoved(url, entry.head, landedHead),
                ) === true
              ) {
                delete queue[number];
                landedQueue[number] = {
                  head: landedHead,
                  at: now.toISOString(),
                };
                save();
              } else {
                pendingLandingAlert.add(number);
              }
              continue;
            }
            delete queue[number];
            landedQueue[number] = {
              head: landedHead || entry.head,
              at: now.toISOString(),
            };
            if (landingRules) followups[number] ??= {};
            save();
            if (landingRules) settle(number, followups[number]!, false, read);
            say(`#${number}: landed through the merge queue`);
          } else if (read.state === 'closed') {
            delete queue[number];
            save();
          }
          continue;
        }
        // A push takes a pull request out of the queue: its new head starts afresh.
        // If the engine still holds the new head queued (e.g. a push between reread
        // and admission), record it so the admission audit takes it out.
        if (pull.head?.sha !== entry.head) {
          if (queueOn && isQueuedByEngine(pull))
            movedInQueue.set(number, entry.head);
          delete queue[number];
          save();
          continue;
        }
        if (entry.dequeued && isQueuedByEngine(pull)) {
          // The lead queued the head again (a flake): judged as anyone's queue entry.
          queue[number] = {
            head: entry.head,
            at: now.toISOString(),
            acked: true,
            adopted: true,
          };
          save();
          continue;
        }
        if (entry.dequeued) {
          deliverDequeue(number, entry, pull);
          continue;
        }
        // Switched off, a head the queue does not hold is the merge job's again;
        // one it holds stays tracked for its landing.
        if (!queueOn) {
          if (!isQueuedByEngine(pull)) {
            delete queue[number];
            save();
          }
          continue;
        }
        // A freeze's hold (current or just lifted), or the lead's hold on a
        // queued head, took it out: admitted afresh once lifted.
        if (
          lifted.has(number) ||
          held.includes(pull.number) ||
          (entry.acked && labelled(pull, project.holdLabel))
        ) {
          // A queue that ignores the hold label still holds it: the pass
          // below takes it out as the job's own admission.
          if (!queueEngine.enforcesPullRules && isQueuedByEngine(pull))
            continue;
          delete queue[number];
          save();
          continue;
        }
        const since = Date.parse(entry.at);
        const live = queueEngine.status(pullRefOf(pull), {
          inspect: true,
          since,
          afterCommentId: entry.comment,
          acked: entry.acked,
        });
        if (live.kind === 'unreadable') {
          if (live.acked && !entry.acked) {
            entry.acked = true;
            delete entry.retryDue;
            save();
          }
          failed = true;
          say(`#${number}: could not read its queue entry: ${live.error}`);
          continue;
        }
        if (live.kind === 'queued' || live.kind === 'checking') {
          const confirmed = live.kind === 'checking' || live.acked === true;
          if (confirmed && !entry.acked) {
            entry.acked = true;
            delete entry.retryDue;
            save();
          }
          if (entry.acked && !entry.adopted)
            once(
              `queued:${number}:${entry.head}`,
              notices.queued(url, entry.head, project.base),
              ownerOf(pull.body),
            );
          if (entry.acked) continue;
        } else if (live.kind === 'left') {
          entry.acked = true;
          delete entry.retryDue;
          entry.dequeued = {
            at: now.toISOString(),
            reason: live.reason ?? 'no reason given',
          };
          dequeues[number] = (dequeues[number] ?? 0) + 1;
          save();
          say(`#${number}: left the merge queue (${entry.dequeued.reason})`);
          deliverDequeue(number, entry, pull);
          continue;
        } else if (live.kind === 'landed') {
          // Landed since the list: the next pass reads it closed and settles it.
          if (!entry.acked) {
            entry.acked = true;
            delete entry.retryDue;
            save();
          }
          continue;
        } else if (live.kind === 'absent') {
          if (live.acked && !entry.acked) {
            entry.acked = true;
            delete entry.retryDue;
            save();
          }
          if (entry.acked) continue;
        }
        if (now.getTime() - since < ACK_MS) continue;
        // The retry is an admission like the first: the pass below posts it
        // only if the head still passes every rule.
        if (!entry.retried && !entry.retryDue) {
          entry.retryDue = true;
          save();
        }
        if (entry.reported) continue;
        if (deps.notifyDesk?.(notices.unanswered(url, entry.comment))) {
          entry.reported = true;
          save();
        } else {
          failed = true;
          say(`#${number}: could not tell the desk of the unanswered command`);
        }
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        failed = true;
        say(`#${number}: could not read its queue entry: ${error.message}`);
      }
    }
  }
  /**
   * A pull request in the queue whose admission does not hold on its head:
   * the pass takes it out. One it admitted tells its owner; one somebody else
   * queued (or whose head moved since admission) is an incident.
   */
  const unadmit = (
    pull: Pull,
    number: number,
    head: string,
    at: string,
    why: string,
    movedFrom?: string,
  ) => {
    tell(number, `${at}: in the merge queue, but ${why}: dequeue`);
    if (!merges || !queueEngine) return;
    const key = `${number}:${head}`;
    // Until the engine has taken it out, a later pass still sees it queued.
    const ours =
      !movedFrom &&
      (alerts[`taken:${key}`] !== undefined ||
        (queue[number]?.head === head && !queue[number]!.adopted));
    if (!alerts[`dequeue:${key}`]) {
      const dequeued = queueEngine.dequeue(
        { repo, number, head, base: project.base },
        why,
      );
      if (!dequeued.ok) {
        failed = true;
        say(`#${number}: ${notices.dequeueFailure()}, will retry`);
        return;
      }
      alerts[`dequeue:${key}`] = now.toISOString();
      if (ours) alerts[`taken:${key}`] = now.toISOString();
      delete queue[number];
      save();
    }
    if (!ours) {
      const noticeKey = movedFrom ? `movedInQueue:${key}` : `unadmitted:${key}`;
      const noticeMessage = movedFrom
        ? notices.movedInQueue(pullUrl(number), movedFrom, head)
        : notices.unadmitted(pullUrl(number), head, why);
      if (once(noticeKey, noticeMessage) !== true) {
        pendingNotices[noticeKey] = {
          key: noticeKey,
          message: noticeMessage,
          at: now.toISOString(),
        };
        save();
      }
      return;
    }
    const ownerKey = `withdrawn:${key}`;
    const ownerlessKey = `ownerless:withdrawn:${key}`;
    const message = notices.withdrawn(pullUrl(number), head, why);
    const ownerlessMessage = notices.ownerless(message);
    const owner = ownerOf(pull.body);
    if (
      !deliverToOwnerOrDesk(
        ownerKey,
        ownerlessKey,
        message,
        ownerlessMessage,
        owner,
      )
    ) {
      pendingNotices[ownerKey] = {
        key: ownerKey,
        message,
        owner,
        ownerlessKey,
        ownerlessMessage,
        at: now.toISOString(),
      };
      save();
    }
  };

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
  const refreshReviewers = (['g5', 'g6'] as const).flatMap((role) => {
    const reviewer = project.reviewers.find(
      ({ name }) => name.toLowerCase() === role,
    );
    return reviewer ? [{ role, reviewer }] : [];
  });
  const canRefresh =
    merges && reviewsEnabled(paths) && refreshReviewers.length > 0;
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
    if (!updated.owner || updated.delivered) return;
    const sent = deps.notify?.(
      updated.owner,
      `https://github.com/${repo}/pull/${updated.number} branch updated to ${short(updated.head)} with ${project.base}. The factory is waiting for CI.`,
    );
    if (sent === true || sent === 'absent') updated.delivered = true;
  };
  const pending = (state.pending[repo] ??= {});
  for (const [key, entry] of Object.entries(pending)) {
    const current = pulls.find((pull) => String(pull.number) === key);
    if (
      !current ||
      pullProblem(project, current, undefined, forks) !== null ||
      current.head?.sha !== entry.head ||
      !(now.getTime() - Date.parse(entry.at) < UPDATED_CI_WAIT_MS)
    )
      delete pending[key];
  }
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
  /** Fails the pass and says why, even when an earlier pass said the same. */
  const failTell = (number: number, line: string) => {
    failed = true;
    said[number] = line;
    say(line);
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

  interface UpdateCandidate {
    pull: Pull;
    number: number;
    head: string;
    at: string;
    base: string;
    branch: string;
    change: Comparison;
    reviewed: { head: string; change: ChangedFile[] }[];
    carry: (atHead: string) => string[];
  }
  const updateCandidates: UpdateCandidate[] = [];

  // The review-gates check (review-gates-guard.ts): while the queue is on, a
  // head is queued only once the check of the factory's app passed on it, and
  // only while the settings that keep the app's key from every branch hold.
  // Only Mergify's queue rules require the check (project-file.ts).
  const gate = queueEngine?.kind === 'mergify' ? project.gateCheck : undefined;
  const gateDispatches = (state.gateDispatches[repo] ??= {});
  const gateRun = (head: string) => {
    const runs = api<{ check_runs?: CheckRun[] }>(
      `commits/${head}/check-runs?check_name=${encodeURIComponent(gate!.name)}&app_id=${gate!.app.id}&filter=all&per_page=100`,
    ).check_runs;
    if (!Array.isArray(runs)) throw new Unreadable('check runs: not a list');
    return latestGateRun(gate!, runs, head);
  };
  /**
   * Asks the publisher to judge `number` again; whether GitHub took it. A
   * freeze's or a switch-off's `refresh` does not count toward the head's 15
   * minutes: nothing reads them while the queue is not open, and the first
   * open pass asks again at once for each check the refresh turned to failing,
   * so the freeze's end re-admits its heads without waiting.
   */
  const dispatchGate = (
    number: number,
    head: string,
    refresh = false,
  ): boolean => {
    const asked = run(
      'gh',
      gateDispatchArgs(repo, project.base, gate!, number),
    );
    if (asked.code !== 0) {
      failed = true;
      say(
        `#${number}: could not ask ${gate!.workflow} to judge it, will retry`,
      );
      return false;
    }
    if (refresh) delete gateDispatches[number];
    else gateDispatches[number] = { head, at: now.toISOString() };
    save();
    return true;
  };
  let gateGuard: string | null = null;
  if (gate && queueOn) {
    try {
      gateGuard = guardProblem(
        (path) => api(path),
        project.base,
        gate,
        project.requiredChecks[0]!,
      );
    } catch (error) {
      failed = true;
      gateGuard = `the review-gates settings could not be read (${(error as Error).message})`;
    }
    if (gateGuard) {
      say(`${gateGuard}: nothing is queued this pass`);
      if (merges && !/could not be read/.test(gateGuard))
        once(
          `gate-guard:${gateGuard}`,
          `INCIDENT ${repo}: ${gateGuard}, so a branch's workflow could reach the review-gates app's key. The factory queues nothing until it is put back. Put the setting back, then rotate the app's key (a new key on the app's settings page, the ${gate.environment} environment's secret replaced, the old key deleted).`,
        );
    } else
      for (const key of Object.keys(alerts))
        if (key.startsWith('gate-guard:')) delete alerts[key];
  }
  // Setting a variable starts no run, so a check that passed before a freeze,
  // or before the queue was switched off, is judged again once.
  if (gate && freezeState.kind !== 'unreadable') {
    const queueState = !queueOn ? 'off' : frozen ? 'frozen' : 'open';
    const refreshed = state.gateRefresh[repo];
    if (queueState === 'open') {
      if (refreshed !== 'open' && keeps) {
        state.gateRefresh[repo] = 'open';
        save();
      }
    } else if (refreshed !== queueState && merges) {
      let all = true;
      for (const pull of pulls) {
        const number = Number(pull.number);
        const head = String(pull.head?.sha ?? '');
        if (!Number.isSafeInteger(number) || !SHA.test(head)) continue;
        const prefix = queueEngine!.branchPrefix;
        if (prefix && String(pull.head?.ref ?? '').startsWith(prefix)) continue;
        try {
          if (gateRun(head)?.conclusion !== 'success') continue;
        } catch {
          all = false;
          continue;
        }
        if (dispatchGate(number, head, true))
          say(
            `#${number}: asked ${gate.workflow} to judge it again, the queue is ${queueState}`,
          );
        else all = false;
      }
      if (all) {
        state.gateRefresh[repo] = queueState;
        save();
      } else failed = true;
    }
  }

  /**
   * A head the job refuses on its gates, fold-ins or fork rules whose app
   * check still passed: the run that should have turned it red published
   * nothing (its judge failed, main moved before it published, or a review
   * policy change needs a gate the check never judged). The publisher is asked
   * again for it, at most every 15 minutes a head. A frozen or switched-off
   * queue is the refresh's above.
   */
  const staleGate = (number: number, head: string) => {
    if (!gate || !queueOn || frozen || gateGuard || !merges) return;
    // Read the check only when a dispatch is due.
    if (!gateDispatchDue(gateDispatches[number], head, now)) return;
    try {
      if (gateRunProblem(gate, gateRun(head), head) !== null) return;
    } catch (error) {
      failed = true;
      say(
        `#${number}: could not read ${gate.name} (${(error as Error).message}), will retry`,
      );
      return;
    }
    if (dispatchGate(number, head))
      say(
        `#${number}: ${gate.name} passed on ${short(head)}, which is refused: asked ${gate.workflow} to judge it again`,
      );
  };

  const queueDraft = (pull: Pull) =>
    queueEngine?.isDraft({
      branch: pull.head?.ref,
      author: pull.user?.login,
      title: pull.title,
    });
  const turnMinutes = project.turnMinutes;
  const turns =
    merges &&
    typeof turnMinutes === 'number' &&
    Number.isSafeInteger(turnMinutes) &&
    turnMinutes > 0 &&
    turnMinutes <= (8.64e15 - now.getTime()) / 60000
      ? mergeTurns(
          (state.turns ??= { candidates: {}, waiting: {} }),
          pulls,
          now.getTime(),
          turnMinutes,
          compare,
          (pull) =>
            !fromFork(project, pull) &&
            !queueDraft(pull) &&
            !pullProblem(project, pull, undefined, forks) &&
            !setupTest(pull),
        )
      : undefined;
  if (merges && !turns) delete state.turns;
  const waitForTurn = (pull: Pull, at: string) => {
    const { number } = pull;
    const wait = turns?.wait(number);
    if (!wait) return false;
    const reason = `waiting for #${wait.holder}'s turn until ${new Date(wait.until).toISOString()} on ${wait.files.join(', ')}`;
    tell(number, `${at}: ${reason}`);
    const owner = ownerOf(pull.body);
    once(
      `turn:${number}:${wait.holder}:${wait.until}:${owner ?? 'desk'}`,
      `${pullUrl(number)} is ${reason}. The merge job retries automatically.`,
      owner ?? undefined,
    );
    return true;
  };
  const resolutionOnly = (previous: string, head: string, base: string) => {
    if (![previous, head, base].every((id) => SHA.test(id))) return false;
    const scratch = ensureScratchRoot(
      sharedScratchRoot(deps.scratch ?? process.env.FACTORY_SCRATCH),
      {
        uid: process.getuid!(),
        home: homedir(),
        repo: resolve(import.meta.dirname, '../..'),
      },
    );
    if ('refused' in scratch) return false;
    const proof = run(
      process.execPath,
      [
        '--experimental-strip-types',
        join(import.meta.dirname, 'turn-resolution.ts'),
        repo,
        scratch.root,
        previous,
        head,
        base,
      ],
      { timeoutMs: 95000 },
    );
    return (
      proof.code === 0 &&
      !proof.signal &&
      proof.stdout === 'resolution verified\n'
    );
  };
  const readVerdicts = (number: number) => {
    const pages = api<
      { user?: { login?: string }; body?: string; created_at?: string }[][]
    >(`issues/${number}/comments?per_page=100`, true);
    if (!Array.isArray(pages)) throw new Unreadable('comments: not a list');
    const comments = pages.flat().map((comment) => ({
      login: comment.user?.login,
      postedAt: comment.created_at,
      body: String(comment.body ?? ''),
    }));
    return verdicts(project, number, comments);
  };
  let judged = 0;
  for (const pull of turns?.order ?? pulls) {
    const number = Number(pull.number);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    const head = String(pull.head?.sha ?? '');
    const at = `#${number} at ${short(head) || '?'}`;
    // The queue's own draft pull requests are its business (bot author required).
    if (queueDraft(pull)) continue;
    // The setup step's test is the queue's to land, never admitted or taken out.
    const test = setupTest(pull);
    if (typeof test === 'string') {
      failTell(number, `${at}: not judged, could not read ${test}`);
      continue;
    }
    if (test) {
      resolveRefusal(number);
      tell(number, `${at}: the merge queue setup test, left to the queue`);
      continue;
    }
    const problem = pullProblem(project, pull, undefined, forks);
    if (problem) {
      turns?.forget(number);
      if (
        queueEngine &&
        queueOn &&
        isQueuedByEngine(pull) &&
        (!queueEngine.enforcesPullRules ||
          pull.head?.repo?.full_name !== project.repo)
      ) {
        unadmit(pull, number, head, at, problem);
        continue;
      }
      resolveRefusal(number);
      tell(number, `${at}: not merged, ${problem}`);
      continue;
    }
    const movedFrom = movedInQueue.get(String(number));
    if (movedFrom) {
      unadmit(
        pull,
        number,
        head,
        at,
        `head moved from ${short(movedFrom)} to ${short(head)} since admission`,
        movedFrom,
      );
      continue;
    }
    const entry = queue[number]?.head === head ? queue[number] : undefined;
    // Dequeue stops readmission, but it must not mask a review withdrawal.
    if (
      turns &&
      state.turns?.candidates[number] &&
      (entry?.dequeued ||
        (queueEngine && queueOn && entry?.acked && !isQueuedByEngine(pull)))
    ) {
      try {
        const latest = readVerdicts(number);
        if (
          [...latest.values()].some(
            (v) =>
              !v.approves ||
              (v.head === head && v.foldIns && !v.foldInsDeferred),
          )
        )
          turns.forget(number);
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        failed = true;
        say(`#${number}: could not check turn approval, will retry`);
      }
    }
    if (entry?.dequeued) {
      resolveRefusal(number);
      tell(
        number,
        `${at}: not queued, it left the merge queue (${entry.dequeued.reason}); waiting for a new head`,
      );
      continue;
    }
    if (queueEngine && queueOn && entry?.acked && !isQueuedByEngine(pull)) {
      resolveRefusal(number);
      tell(
        number,
        `${at}: not queued, it left the merge queue; waiting for a new head`,
      );
      continue;
    }
    // In the queue (the job's or somebody else's): the pass only checks that
    // its admission still holds. With the switch off, only the queue's status counts.
    const inQueue =
      queueEngine !== undefined &&
      (isQueuedByEngine(pull) ||
        (queueOn && entry !== undefined && !entry.dequeued && !entry.retryDue));
    if (!inQueue && deferred.has(number)) {
      tell(number, `${at}: not merged, owner marker repair deferred`);
      continue;
    }
    if (inQueue && (!queueOn || freezeState.kind === 'on')) {
      resolveRefusal(number);
      tell(
        number,
        `${at}: not merged, it is in the merge queue${freezeState.kind === 'on' ? ', which is frozen' : ''}`,
      );
      continue;
    }
    if (
      inQueue &&
      entry?.checked !== undefined &&
      entry.checked !== '' &&
      entry.checked === pull.updated_at
    ) {
      resolveRefusal(number);
      tell(
        number,
        isQueuedByEngine(pull)
          ? `${at}: in the merge queue`
          : `${at}: waiting for the merge queue to answer`,
      );
      continue;
    }
    if (!inQueue && frozen) {
      resolveRefusal(number);
      tell(number, `${at}: not queued, the merge queue is frozen`);
      continue;
    }
    // After a merge the base has moved: the rest wait for their own merge of it.
    if (!inQueue && merged !== null) {
      tell(
        number,
        `${at}: not merged, ${project.base} moved (#${merged} merged)`,
      );
      continue;
    }
    const waiting = pending[number];
    const listedOwner = ownerOf(pull.body) ?? undefined;
    if (
      !inQueue &&
      merges &&
      waiting?.head === head &&
      listedOwner &&
      (!waiting.delivered || waiting.owner !== listedOwner)
    ) {
      try {
        const latest = api<Pull>(`pulls/${number}`);
        if (
          latest.number !== number ||
          pullProblem(project, latest, undefined, forks) ||
          latest.head?.sha !== head ||
          latest.head.ref !== pull.head?.ref
        ) {
          tell(
            number,
            `${at}: not merged, pull request changed before branch-update notice`,
          );
          continue;
        }
        if (!repairPullOwner(latest, number)) {
          tell(number, `${at}: not merged, owner marker repair deferred`);
          continue;
        }
        const markers = readOwnerMarkers(latest.body ?? '');
        if (!markers.malformed && markers.owner) {
          if (waiting.owner !== markers.owner) {
            waiting.owner = markers.owner;
            waiting.delivered = false;
          }
          notifyUpdated(waiting);
        }
        pull.body = latest.body;
        pull.updated_at = latest.updated_at;
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        failTell(number, `${at}: not merged, could not read ${error.message}`);
        continue;
      }
    }
    if (!inQueue) {
      if (
        judged >= PULLS_PER_PASS &&
        !(turns && state.turns?.candidates[number]?.until)
      ) {
        said[number] = state.said[number] ?? '';
        continue;
      }
      judged += 1;
    }
    const updated = String(pull.updated_at ?? '');
    const kept = state.reviews[number];
    if (
      !inQueue &&
      kept &&
      kept.updated === updated &&
      now.getTime() - Date.parse(kept.at) < REVIEWS_KEPT_MS
    ) {
      delete pending[number];
      tell(number, `${at}: not merged, ${kept.reason}`);
      continue;
    }
    delete state.reviews[number];
    try {
      const readChecks = () => {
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
        // The installation's own contract runs, while switched on (contract-runs.ts).
        if (!checks && existsSync(join(paths.root, CONTRACT_RUNS_SWITCH))) {
          const targets = (
            deps.contractTargets ?? (() => contractTargets(run, project.repo))
          )();
          const contract = contractProblem(
            readContractState(paths.root),
            head,
            contractPlan(pull.body ?? '', targets),
          );
          if (contract) {
            checks = contract.problem;
            awaitingCi = contract.awaiting;
          }
        }
        return { checks, awaitingCi };
      };
      const found = readVerdicts(number);
      // The reviewers every change needs, before any other request.
      const verdict = project.reviewers
        .filter((reviewer) => !reviewer.needed)
        .map((reviewer) =>
          verdictProblem(reviewer, found.get(reviewer.name), head),
        )
        .find((reason) => reason !== null);
      if (verdict) {
        turns?.forget(number);
        delete pending[number];
        resolveRefusal(number);
        state.reviews[number] = {
          updated,
          at: now.toISOString(),
          reason: verdict,
        };
        if (inQueue) unadmit(pull, number, head, at, verdict);
        else tell(number, `${at}: not merged, ${verdict}`);
        staleGate(number, head);
        continue;
      }
      const tracking = turns && state.turns?.candidates[number];
      const checksPassed = () => {
        const { checks, awaitingCi } = readChecks();
        if (!checks) return true;
        resolveRefusal(number);
        if (!awaitingCi) delete pending[number];
        tell(number, `${at}: not merged, ${checks}`);
        return false;
      };
      // Revalidate a holder's reviews even while its resolution is in CI.
      if (!inQueue && !tracking && !checksPassed()) continue;
      if (!tracking || inQueue) delete pending[number];
      const change = compare(head);
      if (!change) {
        const reason = `GitHub would not compare it with ${project.base}`;
        if (inQueue) unadmit(pull, number, head, at, reason);
        else tell(number, `${at}: not merged, ${reason}`);
        continue;
      }
      const fork = fromFork(project, pull);
      const settingsOnly =
        !fork && factorySettingsOnly(project.repo, FACTORY, api, head, change);
      // GitHub's own answer to which issues it closes, at this head, against
      // the lead's links; a fork's own commit messages never land.
      const closes = fork
        ? (forkTextProblem(pull) ??
          forkClosingProblem(
            readClosingIssues(run, project.repo, number, head),
            forkLinksOrNone(String(number)),
            landingRules?.issueRepo ?? project.repo,
          ))
        : null;
      if (closes) {
        turns?.forget(number);
        if (inQueue) unadmit(pull, number, head, at, closes);
        else tell(number, `${at}: not merged, ${closes}`);
        staleGate(number, head);
        continue;
      }
      const needs = (reviewer: Reviewer) =>
        fork
          ? forkNeeds(reviewer)
          : neededFor(reviewer, change.files, settingsOnly);
      const preserveResolution = () =>
        tracking?.base &&
        tracking.head !== head &&
        resolutionOnly(tracking.head, head, tracking.base);
      if (reviewHeads[number] === head) {
        const requiredRefresh = refreshReviewers.filter(
          ({ reviewer }) => needs(reviewer) !== null,
        );
        const outstanding = requiredRefresh
          .map(({ role, reviewer }) => ({
            role,
            verdict: found.get(reviewer.name),
          }))
          .filter(({ verdict }) => verdict?.head !== head || !verdict.approves);
        if (!requiredRefresh.length) {
          delete reviewHeads[number];
          save();
        } else if (outstanding.length) {
          if (
            tracking &&
            (outstanding.some(({ verdict }) => verdict && !verdict.approves) ||
              !preserveResolution())
          )
            turns?.forget(number);
          resolveRefusal(number);
          const waitingFor = `waiting for fresh ${outstanding.map(({ role }) => role.toUpperCase()).join(' and ')} approval`;
          if (inQueue) {
            unadmit(pull, number, head, at, waitingFor);
            continue;
          }
          tell(number, `${at}: not merged, ${waitingFor}`);
          if (canRefresh) {
            const fresh = api<Pull>(`pulls/${number}`);
            if (
              fresh.number === number &&
              !pullProblem(project, fresh, undefined, forks) &&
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
      // The queue tests a head on the current base itself, so only an empty
      // change keeps it out (a head the base already has, moved on or not); a
      // conflict is read before admission.
      const baseRefusal = !activeEngine.requiresCurrentBase
        ? change.status === 'ahead' || change.status === 'diverged'
          ? null
          : `${short(head)} changes nothing`
        : baseProblem(project, change, head);
      const { refused, approvedBy, reviewed } = judgeGates(
        project,
        { head, change, fork, found, settingsOnly },
        {
          compare,
          withObjects,
          cleanMerge: (approved, base, earlierBase, carryPaths) =>
            cleanMergeRefusal(
              run,
              repo,
              approved,
              head,
              base,
              earlierBase,
              sharedScratchRoot(deps.scratch ?? process.env.FACTORY_SCRATCH),
              carryPaths,
            ),
        },
      );
      if (turns) {
        if (refused.length) {
          // Carry can fail precisely because the builder resolved a conflict.
          // Keep scheduling evidence only. All admission gates still apply.
          const withdrawn = refused.some(
            ({ reviewer }) => !found.get(reviewer)?.approves,
          );
          if (tracking && (withdrawn || !preserveResolution()))
            turns.forget(number);
        } else {
          const approvals = approvedBy.map(
            ({ reviewer }) =>
              Date.parse(found.get(reviewer)?.postedAt ?? '') || now.getTime(),
          );
          turns.approve(
            number,
            head,
            Math.max(...approvals, 0) || now.getTime(),
          );
        }
      }
      const carry = (atHead: string) =>
        approvedBy.flatMap(({ reviewer, head }) =>
          head === atHead ? [] : [`${reviewer} carried from ${short(head)}`],
        );
      // An approval that lists fold-in items holds its exact head out of the
      // queue, and out of a branch update that would stand in for the push,
      // until a newer head or the lead's release (fold-in-hold.ts).
      const foldIns = inQueue
        ? []
        : pendingFoldIns(
            [...found].map(([reviewer, verdict]) => ({
              reviewer,
              head: verdict.head,
              word: verdict.approves ? 'APPROVE' : verdict.word,
              ...(verdict.foldIns ? { foldIns: verdict.foldIns } : {}),
              ...(verdict.foldInsDeferred
                ? { foldInsDeferred: true as const }
                : {}),
            })),
            head,
          );
      if (foldIns.length) turns?.forget(number);
      if (!refused.length && foldIns.length) {
        resolveRefusal(number);
        tell(number, `${at}: not merged, ${foldInReason(foldIns)}`);
        if (merges)
          once(
            `fold-ins:${number}:${head}`,
            foldInNotice(number, head, foldIns),
            ownerOf(pull.body) ?? null,
          );
        staleGate(number, head);
        continue;
      }
      if (tracking && !inQueue) {
        if (!checksPassed()) continue;
        delete pending[number];
      }
      const base = change.base_commit?.sha;
      const branch = pull.head?.ref;
      if (
        baseRefusal &&
        !refused.length &&
        activeEngine.updateBranch &&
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
        updateCandidates.push({
          pull,
          number,
          head,
          at,
          base,
          branch,
          change,
          reviewed,
          carry,
        });
        continue;
      }
      if (refused.length) staleGate(number, head);
      if (inQueue && refused.length) {
        unadmit(
          pull,
          number,
          head,
          at,
          refused.map(({ reason }) => reason).join('; '),
        );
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
          if (!repairPullOwner(fresh, number)) {
            tell(number, `${at}: not merged, owner marker repair deferred`);
            continue;
          }
          if (
            fresh.number === number &&
            !pullProblem(project, fresh, undefined, forks) &&
            fresh.head?.sha === head &&
            fresh.updated_at === pull.updated_at &&
            ownerOf(fresh.body) === ownerOf(pull.body)
          ) {
            const reason =
              change.status === 'identical' || (queueOn && baseRefusal !== null)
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
        approvedBy.length
          ? `${approvedBy.map(({ reviewer }) => reviewer).join(' and ')} approved`
          : 'no review required',
        ...carry(head),
        `${project.requiredChecks.map((check) => check.name).join(', ')} green`,
        ...(existsSync(join(paths.root, CONTRACT_RUNS_SWITCH))
          ? ['contract runs passed']
          : []),
        ...(queueOn ? [] : [`contains ${project.base}`]),
      ].join(', ');
      if (inQueue) {
        const { checks } = readChecks();
        if (checks) {
          tell(
            number,
            isQueuedByEngine(pull)
              ? `${at}: in the merge queue, ${checks}`
              : `${at}: waiting for the merge queue to answer`,
          );
          continue;
        }
        // Still admissible: one it did not queue (a lead's command) is adopted.
        if (merges) {
          queue[number] = entry ?? {
            head,
            at: now.toISOString(),
            acked: true,
            adopted: true,
          };
          queue[number].checked = String(pull.updated_at ?? '');
          save();
        }
        tell(
          number,
          isQueuedByEngine(pull)
            ? `${at}: in the merge queue (${why})`
            : `${at}: waiting for the merge queue to answer`,
        );
        continue;
      }
      if (!merges) {
        tell(
          number,
          `${at}: would ${queueOn ? 'queue' : 'merge'} (${why})${deps.write ? '; factory-merge.on is not there' : ''}`,
        );
        continue;
      }
      // The list may be a minute old: the pull request is read once more.
      let reread = api<Pull>(`pulls/${number}`);
      const ineligible = pullProblem(project, reread, undefined, forks);
      const again =
        ineligible ?? (reread.head?.sha !== head ? 'its head moved' : null);
      if (again) {
        if (ineligible) turns?.forget(number);
        delete refusals[number];
        tell(number, `${at}: not merged, ${again}`);
        continue;
      }
      if (!repairPullOwner(reread, number)) {
        tell(number, `${at}: not merged, owner marker repair deferred`);
        continue;
      }
      // An existing queue admission has already continued above.
      if (waitForTurn(reread, at)) continue;
      // A direct merge would move the base before deferred updates can
      // confirm a second conflict. Give that proof one pass on this base.
      if (!queueOn && turns && merged === null) {
        const first = turns.pendingConflict(
          number,
          updateCandidates.map((c) => c.number),
        );
        if (first) {
          tell(number, `${at}: checking #${first} for a second conflict first`);
          continue;
        }
      }
      if (queueOn) {
        if (reread.mergeable === false) {
          tell(
            number,
            `${at}: not queued, merging ${project.base} would conflict`,
          );
          turns?.conflict(number, head, base);
          refuse(reread, head, 'conflict', { branchUpdate: true });
          continue;
        }
        if (reread.mergeable !== true) {
          tell(
            number,
            `${at}: not queued, GitHub has not yet worked out whether it merges cleanly`,
          );
          continue;
        }
        if (gate) {
          if (gateGuard) {
            tell(number, `${at}: not queued, ${gateGuard}`);
            continue;
          }
          const gateProblem = gateRunProblem(gate, gateRun(head), head);
          if (gateProblem) {
            const asked =
              gateDispatchDue(gateDispatches[number], head, now) &&
              dispatchGate(number, head);
            tell(
              number,
              `${at}: not queued, ${gateProblem}${asked ? `; asked ${gate.workflow} to judge it` : ''}`,
            );
            continue;
          }
        }
        // Kept before the admission call, so a lost answer cannot admit twice.
        const prior = entry?.retryDue ? entry : undefined;
        queue[number] = {
          head,
          at: now.toISOString(),
          ...(prior && { retried: true, reported: prior.reported }),
        };
        // A head taken out before and admitted again is followed afresh.
        for (const kind of [
          'dequeue',
          'taken',
          'withdrawn',
          'ownerless:withdrawn',
          'unadmitted',
          'movedInQueue',
        ])
          delete alerts[`${kind}:${number}:${head}`];
        for (const kind of ['withdrawn', 'unadmitted', 'movedInQueue'])
          delete pendingNotices[`${kind}:${number}:${head}`];
        save();
        const admitted = activeEngine.admit(pullRefOf(reread), head);
        if (admitted.kind !== 'queued') {
          if (admitted.kind === 'failed' && prior) queue[number] = prior;
          else delete queue[number];
          save();
          if (admitted.kind === 'moved') {
            delete refusals[number];
            tell(number, `${at}: not queued, ${admitted.reason}`);
          } else if (admitted.kind === 'landed') {
            delete refusals[number];
            merged = number;
            alerts[`closed:${number}`] = now.toISOString();
            tell(number, `${at}: merged (${why})`);
            if (landingRules) {
              followups[number] ??= {};
              save();
              settle(String(number), followups[number]!, true);
            }
          } else {
            failTell(
              number,
              `${at}: not queued, GitHub did not confirm the queue command: ${admitted.error}`,
            );
          }
          continue;
        }
        if (admitted.commentId !== undefined)
          queue[number].comment = admitted.commentId;
        delete refusals[number];
        save();
        tell(number, `${at}: ${prior ? 'queued again' : 'queued'} (${why})`);
        continue;
      }
      if (landingRules) {
        followups[number] = {};
        save();
      }
      const admitted = activeEngine.admit(pullRefOf(reread), head, {
        wait: deps.wait,
        recheck: () => {
          // The failed call may have merged it, or the head may have moved since.
          const fresh = api<Pull>(`pulls/${number}`);
          if (fresh.merged === true) return { kind: 'landed' };
          const problem =
            pullProblem(project, fresh, undefined, forks) ??
            (fresh.head?.sha !== head ? 'its head moved' : null);
          if (problem) return { kind: 'moved', reason: problem };
          if (!repairPullOwner(fresh, number))
            return { kind: 'moved', reason: 'owner marker repair deferred' };
          reread = fresh;
          return { kind: 'continue' };
        },
      });
      if (admitted.kind === 'moved') {
        delete refusals[number];
        tell(number, `${at}: not merged, ${admitted.reason}`);
        continue;
      }
      if (admitted.kind === 'queued') {
        failTell(
          number,
          `${at}: not merged, engine returned queued while direct-merging`,
        );
        continue;
      }
      if (admitted.kind === 'failed') {
        const why = admitted.error;
        const ours = admitted.serverError === true;
        const tries = admitted.tries ?? 1;
        failTell(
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
          if (
            owner &&
            (state.told[number]?.head !== head ||
              state.told[number]?.owner !== owner)
          ) {
            const sent = deps.notify?.(
              owner,
              `${pullUrl} at ${short(head)} is approved and green, but GitHub failed the merge on its side (${why}). The factory tries again on its next pass, every ${PASS_EVERY_MS / 60_000} minutes, and messages you when it lands. Nothing for you to do: do not watch the factory's logs or GitHub for it.`,
            );
            if (sent === true || sent === 'absent')
              state.told[number] = { head, owner };
          }
        }
        continue;
      }
      delete refusals[number];
      merged = number;
      alerts[`closed:${number}`] = now.toISOString();
      tell(number, `${at}: merged (${why})`);
      if (landingRules) settle(String(number), followups[number]!, true);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      failTell(number, `${at}: not merged, could not read ${error.message}`);
    }
  }
  if (merged !== null) {
    for (const candidate of updateCandidates)
      tell(
        candidate.number,
        `${candidate.at}: not merged, ${project.base} moved (#${merged} merged)`,
      );
  } else if (updateCandidates.length > 0) {
    const configuredMax =
      typeof project.branchUpdatesInFlight === 'number' &&
      Number.isSafeInteger(project.branchUpdatesInFlight) &&
      project.branchUpdatesInFlight >= 1
        ? project.branchUpdatesInFlight
        : DEFAULT_BRANCH_UPDATES_IN_FLIGHT;
    const staticSlotCap =
      typeof project.ciSlots === 'number' &&
      Number.isSafeInteger(project.ciSlots) &&
      project.ciSlots >= 1
        ? project.ciSlots
        : null;
    let maxInFlight =
      staticSlotCap !== null
        ? Math.min(configuredMax, staticSlotCap)
        : configuredMax;
    const uncertainInFlight: number[] = [];
    const inFlightNumbers = () =>
      [
        ...new Set([
          ...Object.values(pending).map((entry) => entry.number),
          ...uncertainInFlight,
        ]),
      ].sort((a, b) => a - b);
    if (inFlightNumbers().length < maxInFlight) {
      const reading = onlineCiSlots(run, repo);
      if (reading.kind === 'slots') {
        maxInFlight = Math.min(maxInFlight, reading.count);
      } else if (reading.kind === 'fallback') {
        say(`${reading.reason}; capping branch updates in flight to 1`);
        maxInFlight = Math.min(maxInFlight, 1);
      }
    }
    for (const candidate of updateCandidates) {
      const { pull, number, head, at, base, branch, change, reviewed, carry } =
        candidate;
      if (waitForTurn(pull, at)) continue;
      const active = inFlightNumbers();
      if (active.length >= maxInFlight) {
        if (maxInFlight === 0) {
          tell(number, `${at}: not updated, waiting for an online CI slot`);
        } else {
          const waitingText =
            active.length === 1
              ? `waiting after #${active[0]}'s branch update`
              : `waiting after branch updates (${active.map((id) => `#${id}`).join(', ')})`;
          tell(number, `${at}: not merged, ${waitingText}`);
        }
        continue;
      }
      try {
        let current: Pull | undefined;
        // The pull endpoint can retain an old base SHA. The updater checks
        // the compare endpoint's base SHA directly against the Git ref.
        const readCurrent = () => {
          const fresh = api<Pull>(`pulls/${number}`);
          current =
            fresh.number === number &&
            !pullProblem(project, fresh, undefined, forks) &&
            fresh.head?.sha === head &&
            fresh.head.ref === branch &&
            repairPullOwner(fresh, number) &&
            fresh.updated_at === pull.updated_at
              ? fresh
              : undefined;
          return current !== undefined;
        };
        const updateBranch = activeEngine.updateBranch;
        if (!updateBranch) continue;
        const update = updateBranch({
          scratch: sharedScratchRoot(
            deps.scratch ?? process.env.FACTORY_SCRATCH,
          ),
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
          const updated: BranchPending = {
            owner: ownerOf(current?.body) ?? undefined,
            number,
            head: update.head,
            at: now.toISOString(),
          };
          pending[number] = updated;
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
          if (update.kind === 'unreadable' && update.attemptedPush)
            uncertainInFlight.push(number);
          if (
            update.kind === 'conflict' ||
            update.kind === 'approval' ||
            update.kind === 'push'
          ) {
            if (readCurrent()) {
              if (update.kind === 'conflict')
                turns?.conflict(number, head, base);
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
            failTell(number, `${at}: not updated, ${update.detail}`);
          else tell(number, `${at}: not updated, ${update.detail}`);
        }
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        failTell(number, `${at}: not merged, could not read ${error.message}`);
      }
    }
  }
  // Audit recent landings and settle any queue landing the pass did not
  // track while open (e.g. lead-queued PRs or in-place merges before adoption):
  // - While the queue is on, a landing of a head the pass did not admit is an
  //   INCIDENT for the lead.
  // - Any landing merged by the queue engine gets the same follow-up (closing
  //   `Fixes:` issues and telling the owner) whether the switch is on or off.
  if (merges && queueEngine && (mode.kind === 'on' || landingRules)) {
    try {
      const closed = api<Pull[]>(
        `pulls?state=closed&base=${encodeURIComponent(project.base)}&sort=updated&direction=desc&per_page=${AUDIT_PAGE}`,
      );
      if (!Array.isArray(closed)) throw new Unreadable('pulls: not a list');
      for (const pull of closed) {
        const landedAt = Date.parse(String(pull.merged_at ?? ''));
        if (
          !Number.isFinite(landedAt) ||
          now.getTime() - landedAt > AUDIT_WINDOW_MS ||
          (Number.isFinite(auditFloor) && landedAt < auditFloor)
        )
          continue;
        const number = String(pull.number);
        if (alerts[`closed:${number}`] || pendingLandingAlert.has(number))
          continue;
        // The setup step's test lands only a file nothing reads: no audit.
        const test = setupTest(pull);
        if (typeof test === 'string') {
          failed = true;
          say(`#${number}: could not audit the closed pull request: ${test}`);
          continue;
        }
        if (test) {
          alerts[`closed:${number}`] = now.toISOString();
          save();
          continue;
        }
        const admitted = landedQueue[number]?.head ?? queue[number]?.head;
        const bypassNeeded =
          mode.kind === 'on' &&
          landedAt >= mode.since &&
          (admitted === undefined || admitted !== pull.head?.sha);
        const alreadySettled =
          landedQueue[number] !== undefined ||
          followups[number] !== undefined ||
          String(merged) === number;
        if (!bypassNeeded && (alreadySettled || !landingRules)) {
          alerts[`closed:${number}`] = now.toISOString();
          save();
          continue;
        }
        try {
          const listStatus = queueEngine.status(
            { ...pullRefOf(pull), merged: true },
            { inspect: true },
          );
          // GitHub's closed-pulls list omits `merged_by`; read the single PR once.
          const read =
            pull.merged_by === undefined ||
            (!alreadySettled &&
              landingRules &&
              listStatus.kind === 'landed' &&
              listStatus.byEngine)
              ? api<Pull>(`pulls/${number}`)
              : pull;
          if (bypassNeeded) {
            once(
              `bypass:${number}`,
              notices.bypass(
                pullUrl(number),
                read.merge_commit_sha ?? pull.merge_commit_sha,
                project.base,
                read.merged_by?.login,
              ),
            );
          }
          // Every pull request here has a merge time: it landed.
          const readStatus = queueEngine.status(
            { ...pullRefOf(read), merged: true },
            { inspect: true },
          );
          // Left unaudited, so the next pass reads it again.
          if (readStatus.kind === 'unreadable') {
            failed = true;
            say(`#${number}: could not read its landing: ${readStatus.error}`);
            continue;
          }
          if (
            !alreadySettled &&
            landingRules &&
            readStatus.kind === 'landed' &&
            readStatus.byEngine
          ) {
            followups[number] ??= {};
            save();
            settle(number, followups[number]!, false, read);
            say(`#${number}: landed through the merge queue`);
          }
          if (!bypassNeeded || alerts[`bypass:${number}`]) {
            alerts[`closed:${number}`] = now.toISOString();
            save();
          }
        } catch (error) {
          if (!(error instanceof Unreadable)) throw error;
          failed = true;
          say(
            `#${number}: could not audit the closed pull request: ${error.message}`,
          );
        }
      }
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      failed = true;
      say(`could not read the closed pull requests: ${error.message}`);
    }
  }
  for (const number of Object.keys(state.reviews))
    if (!(number in said)) delete state.reviews[number];
  for (const number of Object.keys(state.told))
    if (!(number in said)) delete state.told[number];
  if (merged !== null) turns?.forget(merged);
  state.said = said;
  state.repo ??= repo;
  if (merged !== null) delete state.unowned[merged];
  save();
  return { lines, failed, merged };
}

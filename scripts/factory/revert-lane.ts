// The fast lane for a main-red revert (owner, 2026-12-23, process review
// recommendation 1): a pull request that is an exact `git revert` of one
// landed pull request, and that carries the main-red or train-priority label,
// is never workflow-refreshed. Who added the label is not checked (every
// session shares one GitHub login), so the exact inverse is the real test.
// Auto-queue asks for any pull request with those labels first
// (auto-queue.ts `urgentFirst`), revert or not.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIN_RED_LABEL } from './main-health.ts';
import { MAIN_REVERT_SUBJECT } from './main-revert-git.ts';
import { priorityLabelled } from './priority-labels.ts';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

const SHA = /^[0-9a-f]{40}$/;
/**
 * The reverted commit, as `git revert` names it in the body, or as the
 * factory's own main-red revert names it in its subject (main-revert-git.ts).
 */
const REVERTS = new RegExp(
  `^(?:This reverts commit ([0-9a-f]{40})\\.?|${MAIN_REVERT_SUBJECT} ([0-9a-f]{40}))$`,
  'gm',
);
/** GitHub returns at most this many files in one page; more is no fast lane. */
const MAX_FILES = 100;
const FILE = 'revert-lane.json';

export interface ChangedFile {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
}

/** The lane's labels: main-red (the lead's or main health's) or train-priority. */
export const laneLabelled = (labels: readonly { name: string }[]) =>
  labels.some(
    ({ name }) =>
      name === MAIN_RED_LABEL || name === PRODUCT.labels.trainPriority,
  );

/**
 * A pull request's queue urgency from its labels: release-critical 2,
 * main-red, train-priority or the queue priority label 1, else 0. Review
 * starts (review-dispatch.ts `pullUrgency`) rank the same way, without
 * main-red.
 */
export const labelUrgency = (labels: readonly { name: string }[]) =>
  labels.some(({ name }) => name === PRODUCT.labels.releaseCritical)
    ? 2
    : laneLabelled(labels) || priorityLabelled(labels.map(({ name }) => name))
      ? 1
      : 0;

/** One run of changed lines: what it removes and what it adds. */
interface Run {
  removed: string[];
  added: string[];
}

/** Marks a line that has no newline at the end of the file. */
const NO_EOL = '\u0000no newline';

/**
 * A patch's runs of changed lines in order, without context or hunk line
 * numbers, since a revert on a moved base can carry other context and other
 * hunk bounds. `git diff` lists a run's removed lines before its added ones,
 * and a "\ No newline at end of file" line belongs to the line before it.
 * Undefined for a line no unified diff has.
 */
function changeRuns(patch: string): Run[] | undefined {
  const runs: Run[] = [];
  let run: Run | undefined;
  let last: string[] | undefined;
  for (const line of patch.split('\n')) {
    if (line.startsWith('\\')) {
      if (last?.length) last[last.length - 1] += NO_EOL;
      continue;
    }
    if (line.startsWith('-') || line.startsWith('+')) {
      run ??= { removed: [], added: [] };
      last = line.startsWith('-') ? run.removed : run.added;
      if (line.startsWith('-') && run.added.length) return undefined;
      last.push(line.slice(1));
      continue;
    }
    if (!line.startsWith(' ') && !line.startsWith('@@') && line !== '')
      return undefined;
    if (run) runs.push(run);
    run = undefined;
    last = undefined;
  }
  if (run) runs.push(run);
  return runs;
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((line, index) => line === b[index]);

/** Whether `revert` undoes each run of `landed`, in the same order. */
function invertsRuns(landed: string, revert: string): boolean {
  const ours = changeRuns(landed);
  const theirs = changeRuns(revert);
  return (
    ours !== undefined &&
    theirs !== undefined &&
    ours.length > 0 &&
    ours.length === theirs.length &&
    ours.every(
      (run, index) =>
        same(run.added, theirs[index]!.removed) &&
        same(run.removed, theirs[index]!.added),
    )
  );
}

const INVERSE_STATUS: Record<string, string> = {
  added: 'removed',
  removed: 'added',
  modified: 'modified',
  changed: 'changed',
};

/**
 * Whether `revert` undoes exactly `landed`: the same files, each with the
 * inverse change. A rename, a file with no patch (binary or too large) or a
 * listing of `MAX_FILES` or more is not decided, so it is no exact revert.
 */
export function exactInverse(
  landed: readonly ChangedFile[],
  revert: readonly ChangedFile[],
): boolean {
  if (
    !landed.length ||
    landed.length !== revert.length ||
    landed.length >= MAX_FILES
  )
    return false;
  const byName = new Map(revert.map((file) => [file.filename, file]));
  if (byName.size !== revert.length) return false;
  return landed.every((file) => {
    const other = byName.get(file.filename);
    if (
      !other ||
      file.previous_filename !== undefined ||
      other.previous_filename !== undefined ||
      typeof file.patch !== 'string' ||
      typeof other.patch !== 'string' ||
      INVERSE_STATUS[file.status] === undefined ||
      other.status !== INVERSE_STATUS[file.status]
    )
      return false;
    return invertsRuns(file.patch, other.patch);
  });
}

interface Cached {
  head: string;
  /**
   * The landed pull request it reverts exactly, null when it is none, or
   * `unread` when a read failed (logged once, asked again).
   */
  reverts: number | null | 'unread';
  /** When it was decided, in ms; an entry older than `KEEP_MS` is dropped. */
  at: number;
}

/** How long a decision is kept: a closed pull request's entry goes then. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function validCached(entry: unknown): entry is Cached {
  if (typeof entry !== 'object' || entry === null) return false;
  const { head, reverts, at } = entry as Cached;
  return (
    SHA.test(String(head)) &&
    Number.isSafeInteger(at) &&
    (reverts === null ||
      reverts === 'unread' ||
      (Number.isSafeInteger(reverts) && reverts > 0))
  );
}

function readCache(root: string): Record<string, Cached> {
  const path = join(root, FILE);
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return {};
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(([, entry]) =>
        validCached(entry),
      ),
    ) as Record<string, Cached>;
  } catch {
    return {};
  }
}

/** A read GitHub may answer later: not a 404 or 422 for a missing object. */
class PassingError extends Error {}

/**
 * The landed pull request this head reverts exactly, or null. Four reads:
 * the pull request's commits name one reverted commit (`git revert`'s "This
 * reverts commit <sha>." or the factory's own revert subject), that commit is
 * the squash of one merged pull request into the base with one parent, and
 * the pull request's files are the exact inverse of that commit's.
 * A read that may pass later is undefined, with its reason passed to `why`;
 * a missing object (404 or 422) or an answer of the wrong shape is null,
 * since asking again would get the same.
 */
export function exactRevertOf(
  run: Runner,
  number: number,
  head: string,
  why?: (reason: string) => void,
): number | null | undefined {
  const api = (path: string): unknown => {
    const result = run('gh', ['api', `repos/${PRODUCT.repo}/${path}`]);
    if (result.code === 0) return JSON.parse(result.stdout);
    const reason =
      `${path}: ${result.stderr.trim().split('\n')[0] ?? ''}`.slice(0, 200);
    if (/\bHTTP 4(?:04|22)\b/.test(result.stderr)) throw new Error(reason);
    throw new PassingError(reason);
  };
  try {
    const commits = api(`pulls/${number}/commits?per_page=100`) as {
      sha: string;
      commit: { message: string };
    }[];
    if (!Array.isArray(commits) || !commits.length || commits.length >= 100)
      return null;
    if (commits.at(-1)?.sha !== head) return null;
    const reverted = new Set<string>();
    for (const { commit } of commits)
      for (const match of String(commit.message).matchAll(REVERTS))
        reverted.add((match[1] ?? match[2])!);
    if (reverted.size !== 1) return null;
    const [sha] = reverted as Set<string>;
    const pulls = api(`commits/${sha}/pulls`) as {
      number: number;
      merged_at: string | null;
      merge_commit_sha: string | null;
      base: { ref: string };
    }[];
    if (!Array.isArray(pulls)) return null;
    const landing = pulls.filter(
      (pull) =>
        pull.merged_at !== null &&
        pull.merge_commit_sha === sha &&
        pull.base.ref === PRODUCT.base,
    );
    if (landing.length !== 1 || !Number.isSafeInteger(landing[0]!.number))
      return null;
    const landed = api(`commits/${sha}`) as {
      files?: ChangedFile[];
      parents?: unknown[];
    };
    if (!Array.isArray(landed.parents) || landed.parents.length !== 1)
      return null;
    const files = api(`pulls/${number}/files?per_page=${MAX_FILES}`);
    return Array.isArray(landed.files) &&
      Array.isArray(files) &&
      exactInverse(landed.files, files as ChangedFile[])
      ? landing[0]!.number
      : null;
  } catch (error) {
    if (!(error instanceof PassingError)) return null;
    why?.(error.message);
    return undefined;
  }
}

/**
 * Whether the pull request at this head is in the fast lane: labelled
 * main-red or train-priority and an exact revert. The revert is read once per
 * head and kept in `revert-lane.json`; a pull request without the labels
 * costs no read. Undefined while a read fails in a way that may pass (logged
 * once per head): the caller grants no lane privilege, and the workflow
 * refresh leaves the pull request for the next tick, so a GitHub error does
 * not restart a revert's Draft checks.
 */
export function inRevertLane(
  root: string,
  run: Runner,
  pull: { number: number; head: string; labels: readonly { name: string }[] },
  out?: (line: string) => void,
  now = Date.now(),
): boolean | undefined {
  if (!laneLabelled(pull.labels) || !SHA.test(pull.head)) return false;
  const cache = readCache(root);
  const known = cache[pull.number];
  if (known?.head === pull.head && known.reverts !== 'unread')
    return known.reverts !== null;
  let reason = '';
  const reverts = exactRevertOf(run, pull.number, pull.head, (why) => {
    reason = why;
  });
  const logged = known?.head === pull.head && known.reverts === 'unread';
  if (reverts === undefined && logged) return undefined;
  for (const [number, entry] of Object.entries(cache))
    if (now - entry.at > KEEP_MS) delete cache[number];
  cache[pull.number] = {
    head: pull.head,
    reverts: reverts === undefined ? 'unread' : reverts,
    at: now,
  };
  writePrivate(join(root, FILE), `${JSON.stringify(cache)}\n`);
  const at = `revert-lane: #${pull.number} at ${pull.head.slice(0, 8)}`;
  out?.(
    reverts === undefined
      ? `${at} could not be read (${reason}): not refreshed, asked again each tick`
      : reverts === null
        ? `${at} is labelled for the lane but is not an exact revert of one landed pull request`
        : `${at} is an exact revert of #${reverts}: fast lane`,
  );
  return reverts === undefined ? undefined : reverts !== null;
}

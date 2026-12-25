// Budget rulings a project's Pre-queue job settles by its own standing rules
// (issue 505, item 4): a figure at or below the approved one, churn of 100
// bytes or less with no source change, a visual cap equal to the merged base
// plus the pull request's own additions. The job passes and prints one notice
// annotation per ruling, `budget-ruling` as its title and
// `<rule> <budget> <figure> <limit>` as its message; this pass copies each
// such line to the issue the pull request fixes (or to the pull request) once,
// so the ruling is on record and no builder waits on a DECISION for it.
import { readFileSync } from 'node:fs';
import { draftWorkflow, sameWorkflow, type Api } from './pr-check-notices.ts';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';
import { issuesClosedBy } from '../train/fixed-issues.ts';
import { TaskStoreWriteError, taskStore } from './task-store/index.ts';

/** One ruling line: a known rule and three bounded plain tokens. */
export const RULING =
  /^(?:at-or-below-approved|churn-only|visual-cap-base-plus-own)(?: [A-Za-z0-9:._/+%-]{1,80}){3}$/;
const TITLE = 'budget-ruling';
const JOB = 'Pre-queue checks';
/** At most this many heads are read in a pass. */
export const RULING_READS = 5;
/** A head whose Pre-queue job has not finished is read again after this long. */
export const RULING_RECHECK_MS = 10 * 60_000;
const MAX_RULINGS = 20;
const SHA = /^[0-9a-f]{40}$/;
const NUMBER = /^[1-9]\d{0,9}$/;

interface Entry {
  /** The head last read, and whether its Pre-queue job had finished. */
  head: string;
  done?: boolean;
  checkedAt?: number;
  /** The ruling lines already copied for this pull request, on any head. */
  posted?: string[];
}

export interface RulingDeps {
  run: Runner;
  /** pr-check-notices.json: the heads whose Draft checks were reported green. */
  deliveries: string;
  /** budget-rulings.json, this pass's own record. */
  stateFile: string;
  now: Date;
  out: (line: string) => void;
}

function readJson(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function api<T>(run: Runner, args: string[]): T | null {
  const reply = run('gh', ['api', ...args], { timeoutMs: 15_000 });
  if (reply.code !== 0) return null;
  try {
    return JSON.parse(reply.stdout) as T;
  } catch {
    return null;
  }
}

/** The same read, throwing when GitHub does not answer (for `sameWorkflow`). */
const strict =
  (run: Runner, repo: string): Api =>
  <T>(path: string): T => {
    const value = api<T>(run, [`repos/${repo}/${path}`]);
    if (value === null) throw new Error(`could not read ${path}`);
    return value;
  };

/** Copy the new ruling lines of green heads; false when a read or write failed. */
export function budgetRulings(deps: RulingDeps): boolean {
  const repo = PRODUCT.repo;
  const open = new Set<string>();
  const green = new Map<string, string>();
  for (const [key, value] of Object.entries(readJson(deps.deliveries))) {
    const number = key.startsWith(`${repo}#`) ? key.slice(repo.length + 1) : '';
    if (!NUMBER.test(number)) continue;
    // pr-check-notices.json keeps every open pull request it reports on.
    open.add(number);
    const { head, result } = (value ?? {}) as Record<string, unknown>;
    if (typeof head === 'string' && SHA.test(head) && result === 'green')
      green.set(number, head);
  }
  const before = readJson(deps.stateFile) as Record<string, Entry>;
  const record: Record<string, Entry> = {};
  // A pull request keeps its posted lines while it is open, whatever its
  // head's result now: red between greens is the usual builder loop.
  for (const number of open) {
    const old = before[number];
    if (!old || typeof old !== 'object') continue;
    const posted = Array.isArray(old.posted)
      ? old.posted.filter(
          (line) => typeof line === 'string' && RULING.test(line),
        )
      : [];
    if (typeof old.head !== 'string' || !SHA.test(old.head)) continue;
    record[number] = {
      head: old.head,
      ...(old.done === true ? { done: true } : {}),
      ...(typeof old.checkedAt === 'number'
        ? { checkedAt: old.checkedAt }
        : {}),
      ...(posted.length ? { posted } : {}),
    };
  }
  const save = () => {
    if (JSON.stringify(record) !== JSON.stringify(before))
      writePrivate(deps.stateFile, JSON.stringify(record) + '\n');
  };
  let reads = 0;
  let ok = true;
  for (const [number, head] of green) {
    const old = record[number];
    const posted = old?.posted ?? [];
    if (old?.head === head) {
      if (old.done) continue;
      if (
        typeof old.checkedAt === 'number' &&
        deps.now.getTime() - old.checkedAt < RULING_RECHECK_MS
      )
        continue;
    }
    if (reads >= RULING_READS) continue;
    reads++;
    const entry: Entry = { head, ...(posted.length ? { posted } : {}) };
    record[number] = entry;
    // Every way out short of done waits RULING_RECHECK_MS before a new read.
    const later = (problem?: string) => {
      entry.checkedAt = deps.now.getTime();
      if (problem) {
        ok = false;
        deps.out(`budget-rulings: ${repo}#${number}: ${problem}`);
      }
    };
    const read = rulingsOf(deps.run, repo, Number(number), head);
    if (typeof read === 'string') {
      later(read === 'wait' ? undefined : read);
      continue;
    }
    const fresh = read.lines.filter((line) => !posted.includes(line));
    if (!fresh.length) {
      entry.done = true;
      continue;
    }
    // Recorded before it is sent: a pass killed after the post never posts
    // the same lines twice (at most once; a lost ruling costs a DECISION).
    entry.posted = [...posted, ...fresh].slice(-MAX_RULINGS);
    entry.done = true;
    save();
    const body = [
      `Budget ruling from ${JOB} on #${number} at ${head.slice(0, 7)}, by the project's standing rules (no decision needed):`,
      '',
      ...fresh.map((line) => `- \`${line}\``),
    ].join('\n');
    let postedOk: boolean;
    if (read.isIssue) {
      try {
        taskStore(deps.run, { repo }).comment(String(read.target), body);
        postedOk = true;
      } catch (error) {
        if (!(error instanceof TaskStoreWriteError)) throw error;
        postedOk = false;
      }
    } else {
      const comment = api<{ id?: unknown }>(deps.run, [
        '--method',
        'POST',
        `repos/${repo}/issues/${read.target}/comments`,
        '-f',
        `body=${body}`,
      ]);
      postedOk = Boolean(comment && typeof comment.id === 'number');
    }
    if (!postedOk) {
      if (posted.length) entry.posted = posted;
      else delete entry.posted;
      delete entry.done;
      later('could not post the ruling');
      save();
      continue;
    }
    deps.out(
      `budget-rulings: ${repo}#${number}: copied ${fresh.length} ruling(s) to #${read.target}`,
    );
  }
  save();
  return ok;
}

interface Run {
  id?: unknown;
  run_attempt?: unknown;
  event?: unknown;
  status?: unknown;
  head_sha?: unknown;
  path?: unknown;
}
interface RunJob {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
}
const validId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * The ruling lines of this head and where they go. They count only from the
 * `Pre-queue checks` job of the project's own Draft workflow run on this
 * head, for a ready pull request that kept the base's workflow file, since
 * the factory posts them under the owner's login. 'wait' while no such job
 * has passed yet (a failed or cancelled one may be rerun), or for a draft; a
 * problem text when GitHub did not answer.
 */
function rulingsOf(
  run: Runner,
  repo: string,
  number: number,
  head: string,
): { lines: string[]; target: number; isIssue: boolean } | string {
  const query = new URLSearchParams({
    event: 'pull_request',
    head_sha: head,
    per_page: '10',
  });
  const listed = api<{ workflow_runs?: Run[] }>(run, [
    `repos/${repo}/actions/workflows/${draftWorkflow}/runs?${query}`,
  ]);
  if (!listed || !Array.isArray(listed.workflow_runs))
    return `could not read the ${draftWorkflow} runs`;
  const runs = listed.workflow_runs.filter(
    (one) =>
      validId(one.id) &&
      validId(one.run_attempt) &&
      one.event === 'pull_request' &&
      one.head_sha === head &&
      one.path === `.github/workflows/${draftWorkflow}` &&
      one.status === 'completed',
  );
  const passed: number[] = [];
  for (const one of runs.slice(0, 2)) {
    const jobs = api<{ jobs?: RunJob[] }>(run, [
      `repos/${repo}/actions/runs/${one.id}/attempts/${one.run_attempt}/jobs?per_page=100`,
    ]);
    if (!jobs || !Array.isArray(jobs.jobs)) return 'could not read the jobs';
    for (const job of jobs.jobs)
      if (
        job.name === JOB &&
        job.status === 'completed' &&
        job.conclusion === 'success' &&
        validId(job.id)
      )
        passed.push(job.id);
  }
  if (!passed.length) return 'wait';
  const pull = api<{
    draft?: unknown;
    body?: unknown;
    head?: { sha?: unknown };
    base?: { sha?: unknown };
  }>(run, [`repos/${repo}/pulls/${number}`]);
  if (!pull) return 'could not read the pull request';
  if (pull.draft !== false || pull.head?.sha !== head) return 'wait';
  const base = typeof pull.base?.sha === 'string' ? pull.base.sha : '';
  if (
    !SHA.test(base) ||
    !sameWorkflow(strict(run, repo), draftWorkflow, head, base)
  )
    return 'wait';
  const lines: string[] = [];
  for (const job of passed.slice(0, 2))
    for (let page = 1; page <= 3; page++) {
      const notes = api<
        { annotation_level?: unknown; title?: unknown; message?: unknown }[]
      >(run, [
        `repos/${repo}/check-runs/${job}/annotations?per_page=100&page=${page}`,
      ]);
      if (!Array.isArray(notes)) return 'could not read the annotations';
      for (const note of notes) {
        const message =
          typeof note.message === 'string' ? note.message.trim() : '';
        if (
          note.annotation_level === 'notice' &&
          note.title === TITLE &&
          RULING.test(message) &&
          !lines.includes(message)
        )
          lines.push(message);
      }
      if (notes.length < 100) break;
    }
  const body = typeof pull.body === 'string' ? pull.body : '';
  return {
    lines: lines.slice(0, MAX_RULINGS),
    ...targetOf(run, repo, number, body),
  };
}

/**
 * Where the ruling goes: the one open issue the pull request says it fixes or
 * refers to, else the pull request itself.
 */
function targetOf(
  run: Runner,
  repo: string,
  number: number,
  body: string,
): { target: number; isIssue: boolean } {
  const refs = [
    ...body.matchAll(/^Refs: issue ([1-9]\d{0,6})\.?[ \t]*\r?$/gm),
  ].map((match) => Number(match[1]));
  const issues = [...new Set([...issuesClosedBy(body, repo), ...refs])];
  if (issues.length !== 1) return { target: number, isIssue: false };
  const issue = taskStore(run, { repo }).inspect(String(issues[0]));
  return issue.kind === 'open'
    ? { target: issues[0]!, isIssue: true }
    : { target: number, isIssue: false };
}

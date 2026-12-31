import { digest, signature, type Diagnostic } from './check-signature.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { writePrivate } from './seat-state.ts';

// Treat every landing as a possible change to a transitive check input.
// Only complete one-page listings can prove two patches independent.
const day = 86400000;
const sha = /^[a-f0-9]{40}$/;
interface Sample {
  pr: number;
  owner: string;
  head: string;
  base: string;
  job: number;
  at: number;
  files: string[];
  commits: string[];
  minutes: number;
}
interface Fault {
  repo: string;
  check: string;
  key: string;
  samples: Sample[];
  opened?: number;
  mutedUntil?: number;
  told?: boolean;
}
interface Book {
  passes?: Record<string, Record<string, number>>;
  faults: Record<string, Fault>;
}
const file = (root: string) => join(root, 'shared-checks.json');
function read(root: string): Book {
  return existsSync(file(root))
    ? JSON.parse(readFileSync(file(root), 'utf8'))
    : { faults: {} };
}
function change<T>(root: string, fn: (book: Book) => T) {
  return withLock(file(root) + '.lock', () => {
    const book = read(root);
    const result = fn(book);
    writePrivate(file(root), JSON.stringify(book));
    return result;
  });
}
// Both GitHub pages below must be complete: truncated input cannot prove
// disjoint patches. Include the old side of each rename in this intersection.
function unrelated(a: Sample, b: Sample) {
  return (
    a.pr !== b.pr &&
    a.head !== b.head &&
    a.owner !== b.owner &&
    !a.files.some((path) => b.files.includes(path)) &&
    !a.commits.some((commit) => b.commits.includes(commit))
  );
}
// Expire during ingestion too. A new job can arrive before the next
// maintenance pass has collected yesterday's incident.
function current(f: Fault, now: number) {
  return f.mutedUntil !== undefined
    ? f.mutedUntil > now
    : f.samples.some((s) => s.at > now - day);
}
export function dismissFault(root: string, id: string, now: number) {
  return change(root, (book) => {
    const fault = book.faults[id];
    if (!fault?.opened || fault.mutedUntil || !current(fault, now))
      return false;
    fault.mutedUntil = now + day;
    fault.samples = [];
    return true;
  });
}

export type ReadGitHub = <T>(path: string) => T;
interface FailedJob {
  id?: number;
  name: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: { name: string; conclusion: string | null }[];
}
// One job, one page per endpoint. Never store or forward raw annotations,
// paths or logs. Do the cheap evidence reads before requesting patch data.
export function observeFailure(
  root: string,
  api: ReadGitHub,
  input: {
    repo: string;
    pr: number;
    head: string;
    owner: string;
    log?: (id: number) => string[];
    branch: string;
    runStart?: string;
    job: FailedJob;
    now: number;
  },
) {
  const { repo, pr, head, owner, branch, job, now } = input;
  const step =
    job.steps?.find((s) => s.conclusion === 'failure')?.name ??
    job.steps?.find(
      (s) => s.conclusion === 'cancelled' || s.conclusion === null,
    )?.name;
  const at = Date.parse(job.started_at ?? '');
  const started = Date.parse(input.runStart ?? '');
  if (
    !step ||
    !job.id ||
    job.id < 1 ||
    !Number.isSafeInteger(job.id) ||
    !branch ||
    !(started > now - day && started <= at) ||
    !(at > now - day && at <= now)
  )
    return;
  const notes = api<(Diagnostic & { annotation_level: string })[]>(
    'check-runs/' + job.id + '/annotations?per_page=100',
  );
  const key = signature(
    step,
    notes.filter((n) => n.annotation_level === 'failure'),
  );
  // A package manager can annotate only its wrapper. Prefer the
  // named cause in the bounded log over an unclassified annotation.
  const fromLog =
    !key || key.startsWith('error-')
      ? signature(step, input.log?.(job.id) ?? [])
      : undefined;
  const evidence =
    fromLog && !fromLog.startsWith('error-') ? fromLog : (key ?? fromLog);
  if (!evidence) return;
  // The PR payload can keep an old base after a landing. Use the same
  // default-branch history at run start for the watcher and the replay.
  const [tip] = api<{ sha: string; commit: { committer: { date: string } } }[]>(
    'commits?sha=' +
      encodeURIComponent(branch) +
      '&until=' +
      new Date(started).toISOString() +
      '&per_page=1',
  );
  if (
    !tip ||
    !sha.test(tip.sha) ||
    !(Date.parse(tip.commit.committer.date) <= started)
  )
    return;
  const base = tip.sha;
  const files = api<{ filename: string; previous_filename?: string }[]>(
    'pulls/' + pr + '/files?per_page=100',
  );
  const commits = api<{ sha: string }[]>(
    'pulls/' + pr + '/commits?per_page=100',
  );
  if (
    !files.length ||
    files.length >= 100 ||
    !commits.length ||
    commits.length >= 100 ||
    commits.at(-1)?.sha !== head
  )
    return;
  const sample: Sample = {
    pr,
    owner,
    head,
    base,
    job: job.id,
    at,
    files: files
      .flatMap((f) => [
        f.filename,
        ...(f.previous_filename ? [f.previous_filename] : []),
      ])
      .map(digest),
    commits: commits.map((c) => c.sha),
    minutes:
      Math.max(0, (Date.parse(job.completed_at ?? '') - at) / 60000) || 0,
  };
  // Treat every base landing as an input change. Workflows can read
  // transitive inputs outside the directories that name the failed job.
  const id = digest(JSON.stringify([repo, base, job.name, evidence]));
  change(root, (book) => {
    // Once proved, a diagnosis spans landings until a full quiet day.
    // An unmatched sample still requires another patch at its own base.
    const previous = book.faults[id];
    if (previous && !current(previous, now)) delete book.faults[id];
    const ongoing = Object.values(book.faults).find(
      (f) =>
        f.repo === repo &&
        f.check === job.name &&
        f.key === evidence &&
        f.opened &&
        current(f, now),
    );
    const fault =
      ongoing ??
      (book.faults[id] ??= {
        repo,
        check: job.name,
        key: evidence,
        samples: [],
      });
    if (fault.mutedUntil) return;
    if (fault.samples.some((s) => s.job === sample.job)) return;
    fault.samples = fault.samples.filter((s) => s.at > now - day).slice(-99);
    if (!fault.opened && fault.samples.some((s) => unrelated(s, sample)))
      fault.opened = now;
    fault.samples.push(sample);
  });
}

export interface SharedPass {
  root: string;
  repo: string;
  now: number;
  successes?: { id: number; name: string; at: number }[];
  lead: (text: string) => boolean;
}
export function maintainFaults(pass: SharedPass) {
  const { root, repo, now, lead } = pass;
  // Count only successes already visible to the watcher. Job IDs
  // deduplicate retries of a delivery without a second GitHub query.
  const successes = pass.successes ?? [];
  if (successes.length)
    change(root, (b) => {
      const seen = ((b.passes ??= {})[repo] ??= {});
      for (const job of successes)
        seen[digest(job.name) + ':' + job.id] = job.at;
      for (const [key, at] of Object.entries(seen))
        if (at <= now - day) delete seen[key];
    });
  const book = read(root);
  for (const [id, f] of Object.entries(book.faults)) {
    if (f.repo !== repo) continue;
    if (!current(f, now)) {
      change(root, (b) => {
        const latest = b.faults[id];
        if (latest && !current(latest, now)) delete b.faults[id];
      });
      continue;
    }
    if (!f.opened || f.mutedUntil || f.told) continue;
    const first = Math.min(...f.samples.map((s) => s.at));
    const prefix = digest(f.check) + ':';
    const passed = Object.entries(book.passes?.[repo] ?? {}).filter(
      ([key, at]) => key.startsWith(prefix) && at >= first,
    ).length;
    const prs = [...new Set(f.samples.map((s) => 'pr:' + s.pr))].join(', ');
    const minutes = Math.ceil(
      f.samples.reduce((total, s) => total + s.minutes, 0),
    );
    const summary =
      'Shared failure ' +
      id +
      ' in ' +
      repo +
      ' ' +
      JSON.stringify(f.check) +
      ' ' +
      f.key;
    if (
      lead(
        summary +
          ' on ' +
          prs +
          ' (' +
          minutes +
          (minutes === 1 ? ' job minute). ' : ' job minutes). ') +
          (pass.successes === undefined
            ? ''
            : passed +
              (passed === 1 ? ' observed pass' : ' observed passes') +
              ' since the first failure. ') +
          'Dismiss with crewmill-task shared-check ' +
          id +
          ' dismiss.',
      )
    )
      change(root, (b) => {
        b.faults[id]!.told = true;
      });
  }
}

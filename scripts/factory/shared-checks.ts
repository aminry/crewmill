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
  fix?: number;
  dismissed?: boolean;
  landed?: number;
  updated?: string[];
  unreadable?: number;
  lastRead?: number;
  told?: boolean;
  builders?: string[];
}
// Small independent replay guards survive sample and proof collection.
// The key deliberately excludes the base, since in-flight jobs can span
// several base revisions before their evidence reaches the watch.
interface Closure {
  until: number;
  through?: number;
}
const faultKey = (repo: string, check: string, key: string) =>
  digest(JSON.stringify([repo, check, key]));
function close(book: Book, f: Fault, now: number, through?: number) {
  (book.closed ??= {})[faultKey(f.repo, f.check, f.key)] = {
    until: now + day,
    through,
  };
}
interface Book {
  passes?: Record<string, Record<string, number>>;
  closed?: Record<string, Closure>;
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
function active(f: Fault) {
  return !!f.opened && !f.dismissed && !f.landed;
}
export function decideFault(
  root: string,
  id: string,
  fix: number | null,
  now: number,
) {
  return change(root, (book) => {
    const fault = book.faults[id];
    if (
      !fault ||
      !active(fault) ||
      (fix !== null && (!Number.isSafeInteger(fix) || fix < 1))
    )
      return false;
    delete fault.unreadable;
    if (fix === null) {
      close(book, fault, now);
      fault.dismissed = true;
      fault.samples = [];
      delete fault.builders;
    } else fault.fix = fix;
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
    const key = faultKey(repo, job.name, evidence);
    const closed = book.closed?.[key];
    if (
      closed &&
      closed.until > now &&
      (closed.through === undefined || started <= closed.through)
    )
      return;
    // A new base starts a new comparison, but cannot revoke an open
    // incident's fix marker or redeliver its alert.
    const ongoing = Object.values(book.faults).find(
      (f) =>
        f.repo === repo &&
        f.check === job.name &&
        f.key === evidence &&
        active(f),
    );
    const fault =
      ongoing ??
      (book.faults[id] ??= {
        repo,
        check: job.name,
        key: evidence,
        samples: [],
      });
    if (fault.landed || fault.dismissed) return;
    if (fault.samples.some((s) => s.job === sample.job)) return;
    fault.samples = fault.samples.filter((s) => s.at > now - day).slice(-99);
    if (!fault.opened && fault.samples.some((s) => unrelated(s, sample)))
      fault.opened = now;
    fault.samples.push(sample);
  });
}

export interface SharedPass {
  branch: string;
  root: string;
  repo: string;
  api: ReadGitHub;
  now: number;
  owners?: ReadonlyMap<number, string>;
  successes?: { id: number; name: string; at: number }[];
  lead: (text: string) => boolean;
  tell: (owner: string, text: string) => boolean;
}
export function maintainFaults(pass: SharedPass) {
  const { root, repo, now, lead, tell, api } = pass;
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
  const closed = Object.entries(book.closed ?? {}).filter(
    ([, c]) => c.until <= now,
  );
  if (closed.length)
    change(root, (b) => {
      for (const [id] of closed)
        if (b.closed?.[id] && b.closed[id].until <= now) delete b.closed[id];
    });
  const all = Object.entries(book.faults);
  const marked = all.filter(([, f]) => f.repo === repo && f.fix && active(f));
  // Rotate using actual attempts. A two-minute interval must work even
  // with four fixes, one of which returns 404 indefinitely.
  const due = new Set(
    marked
      .sort(([, a], [, b]) => (a.lastRead ?? 0) - (b.lastRead ?? 0))
      .slice(0, 3)
      .map(([id]) => id),
  );
  if (marked.length > 3)
    change(root, (book) => {
      for (const id of due) book.faults[id]!.lastRead = now;
    });
  for (const [id, f] of all) {
    if (f.repo !== repo) continue;
    if (f.landed) {
      const owners = new Map<string, Set<number>>();
      for (const { pr } of f.samples) {
        const owner = pass.owners?.get(pr);
        if (!owner || pr === f.fix) continue;
        const pulls = owners.get(owner) ?? new Set<number>();
        pulls.add(pr);
        owners.set(owner, pulls);
      }
      for (const [owner, pulls] of owners) {
        if (f.updated?.includes(owner)) continue;
        if (
          tell(
            owner,
            'Shared failure ' +
              id +
              ' in ' +
              repo +
              ' was fixed by pr:' +
              f.fix +
              '. Merge ' +
              pass.branch +
              ' into ' +
              [...pulls].map((pr) => 'pr:' + pr).join(', ') +
              '.',
          )
        ) {
          change(root, (b) => {
            (b.faults[id]!.updated ??= []).push(owner);
          });
        }
      }
      if (
        [...owners.keys()].every((owner) => f.updated?.includes(owner)) ||
        now - f.landed >= day
      )
        change(root, (b) => {
          delete b.faults[id];
        });
      continue;
    }
    if (!f.opened || f.dismissed) {
      if (f.samples.every((s) => s.at <= now - day))
        change(root, (b) => {
          delete b.faults[id];
        });
      continue;
    }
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
      !f.told &&
      lead(
        summary +
          ' on ' +
          prs +
          ' (' +
          minutes +
          (minutes === 1 ? ' job minute). ' : ' job minutes). ') +
          passed +
          (passed === 1 ? ' observed pass' : ' observed passes') +
          ' since the first failure. Mark the fix with crewmill-task shared-check ' +
          id +
          ' pr:N or dismiss with crewmill-task shared-check ' +
          id +
          ' dismiss.',
      )
    )
      change(root, (b) => {
        b.faults[id]!.told = true;
      });
    for (const owner of new Set(f.samples.map((s) => s.owner))) {
      if (
        !f.builders?.includes(owner) &&
        tell(
          owner,
          summary +
            ' affects ' +
            prs +
            '. You need not investigate this failure in your patch.',
        )
      )
        change(root, (b) => {
          (b.faults[id]!.builders ??= []).push(owner);
        });
    }
    if (f.fix && due.has(id)) {
      let fix;
      try {
        fix = api<{
          state?: string;
          merged: boolean;
          merged_at?: string;
          merge_commit_sha: string;
          base: { ref: string };
        }>('pulls/' + f.fix);
      } catch {
        if (
          f.unreadable !== f.fix &&
          lead(
            summary +
              ' cannot read pr:' +
              f.fix +
              '. Verify its number, mark a different fix or dismiss the fault.',
          )
        )
          change(root, (b) => {
            const saved = b.faults[id]!;
            if (saved.fix === f.fix) saved.unreadable = f.fix;
          });
        continue;
      }
      const reason =
        !fix.merged && fix.state === 'closed'
          ? 'closed without merging'
          : fix.merged && fix.base?.ref !== pass.branch
            ? 'landed on another branch'
            : undefined;
      if (reason) {
        if (
          lead(
            summary +
              ' fix ' +
              reason +
              '. Choose a fix for the default branch or dismiss the fault.',
          )
        )
          change(root, (b) => {
            const current = b.faults[id]!;
            if (current.fix === f.fix) delete current.fix;
          });
        continue;
      }
      if (
        fix.merged &&
        fix.base?.ref === pass.branch &&
        sha.test(fix.merge_commit_sha)
      )
        change(root, (b) => {
          const current = b.faults[id]!;
          if (current.fix === f.fix) {
            const mergedOn = Date.parse(fix.merged_at ?? '');
            close(
              b,
              current,
              now,
              Number.isFinite(mergedOn) && mergedOn <= now ? mergedOn : now,
            );
            current.landed = now;
          }
        });
    }
  }
}

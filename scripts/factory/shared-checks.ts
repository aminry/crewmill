// The notice pass owns detection and release. The task command consults the
// same private file while recording the owner's request under the log lock.
import { digest, signature } from './check-signature.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { writePrivate } from './seat-state.ts';
import type { CheckRequestSettings } from './project-types.ts';

// Treat every landing as a possible change to a transitive check input.
// Only complete one-page listings can prove two patches independent.
const day = 86400000;
const holdMs = 2 * 3600000;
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
  expired?: boolean;
  landed?: string;
  landedAt?: number;
  unreadable?: number;
  lastRead?: number;
  told?: boolean;
  warned?: boolean;
  builders?: string[];
}
interface Book {
  cursor?: number;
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
function active(f: Fault, now: number) {
  return (
    !!f.opened &&
    !f.dismissed &&
    !f.landed &&
    !f.expired &&
    (!!f.fix || now < f.opened + holdMs)
  );
}
export function heldFor(
  root: string,
  repo: string,
  pr: number,
  settings: CheckRequestSettings,
  now: number,
) {
  if (!settings.holdSharedFailures) return [];
  return Object.entries(read(root).faults)
    .filter(
      ([, f]) =>
        f.repo === repo &&
        active(f, now) &&
        f.fix !== pr &&
        settings.checks.includes(f.check),
    )
    .map(([id]) => id);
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
      !active(fault, now) ||
      (fix !== null && (!Number.isSafeInteger(fix) || fix < 1))
    )
      return false;
    delete fault.unreadable;
    if (fix === null) fault.dismissed = true;
    else fault.fix = fix;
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
  const started = Date.parse(input.runStart ?? job.started_at ?? '');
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
  const notes = api<{ annotation_level: string; message: string }[]>(
    'check-runs/' + job.id + '/annotations?per_page=100',
  );
  const key = signature(
    step,
    notes.filter((n) => n.annotation_level === 'failure').map((n) => n.message),
  );
  const evidence = key ?? signature(step, input.log?.(job.id) ?? []);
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
    // A new base starts a new comparison, but cannot revoke an open
    // incident's fix exemption or redeliver its alert.
    const ongoing = Object.values(book.faults).find(
      (f) =>
        f.repo === repo &&
        f.check === job.name &&
        f.key === evidence &&
        active(f, now),
    );
    const fault =
      ongoing ??
      (book.faults[id] ??= {
        repo,
        check: job.name,
        key: evidence,
        samples: [],
      });
    if (fault.landed || fault.dismissed || fault.expired) return;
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
  settings: CheckRequestSettings | null;
  lead: (text: string) => boolean;
  tell: (owner: string, text: string) => boolean;
}
export function maintainFaults(pass: SharedPass) {
  const { root, repo, now, settings, lead, tell, api } = pass;
  const all = Object.entries(read(root).faults);
  const marked = all.filter(
    ([, f]) => f.repo === repo && f.fix && active(f, now),
  );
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
    // Keep landed SHAs for requests delayed by another marked fault.
    if (f.landed) continue;
    if (!f.opened || f.dismissed || f.expired) {
      if (f.samples.every((s) => s.at <= now - day) && (!f.expired || f.warned))
        change(root, (b) => {
          delete b.faults[id];
        });
      continue;
    }
    const held =
      settings?.holdSharedFailures && settings.checks.includes(f.check);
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
          (held
            ? 'Mark the fix with crewmill-task shared-check ' +
              id +
              ' pr:N or dismiss with crewmill-task shared-check ' +
              id +
              ' dismiss.'
            : 'Requests are unaffected.'),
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
    if (!f.fix && !active(f, now)) {
      const warned =
        !held ||
        lead(summary + ' expired after two hours. Held requests can start.');
      change(root, (b) => {
        const current = b.faults[id]!;
        if (!current.fix && warned) {
          current.expired = true;
          current.warned = true;
        }
      });
    } else if (f.fix && due.has(id)) {
      let fix;
      try {
        fix = api<{
          state?: string;
          merged: boolean;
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
              '. Verify its number, mark a different fix or dismiss the hold.',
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
              '. Choose a fix for the default branch or dismiss the hold.',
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
            current.landed = fix.merge_commit_sha;
            current.landedAt = now;
            current.samples = [];
            delete current.builders;
          }
        });
    }
  }
}
// A later fault can open and land while an earlier fix still holds a PR.
// Keep its compact proof until the last intersecting intent has drained.
export interface HeldRequest {
  ids: string[];
  since: number;
  head: string;
  owner: string;
  by: string;
  retryAt?: unknown;
}
export function releasePlan(
  root: string,
  repo: string,
  requests: { pr: number; held: HeldRequest }[],
  settings: CheckRequestSettings,
  now: number,
) {
  const { faults, cursor } = read(root);
  const referenced = new Set<string>();
  const queue = requests
    .map(({ pr, held }) => {
      const fixes = new Set<string>();
      let blocked = false;
      for (const [id, f] of Object.entries(faults)) {
        if (f.repo !== repo || f.fix === pr) continue;
        if (
          f.landed &&
          (held.ids.includes(id) ||
            ((f.landedAt ?? 0) >= held.since &&
              settings.checks.includes(f.check)))
        ) {
          referenced.add(id);
          fixes.add(f.landed);
        }
        if (
          settings.holdSharedFailures &&
          settings.checks.includes(f.check) &&
          active(f, now)
        )
          blocked = true;
      }
      return { pr, held, blocked, fixes: [...fixes] };
    })
    .filter((p) => !p.blocked)
    .sort((a, b) => a.pr - b.pr);
  const unused = Object.entries(faults).filter(
    ([id, f]) => f.repo === repo && f.landed && !referenced.has(id),
  );
  // Advance after the actual candidate, independent of the watch interval.
  // A missing owner or an inaccessible head cannot starve the next PR.
  const chosen = queue.find((p) => p.pr > (cursor ?? 0)) ?? queue[0];
  if (unused.length || queue.length > 1)
    change(root, (book) => {
      for (const [id, f] of unused)
        if (book.faults[id]?.landed === f.landed) delete book.faults[id];
      if (chosen) book.cursor = chosen.pr;
    });
  return chosen;
}

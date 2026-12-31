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
  told?: boolean;
  warned?: boolean;
  builders?: string[];
}
interface Book {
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
    base: string;
    job: FailedJob;
    now: number;
  },
) {
  const { repo, pr, head, owner, base, job, now } = input;
  const step =
    job.steps?.find((s) => s.conclusion === 'failure')?.name ??
    job.steps?.find(
      (s) => s.conclusion === 'cancelled' || s.conclusion === null,
    )?.name;
  const at = Date.parse(job.started_at ?? '');
  if (
    !step ||
    !job.id ||
    job.id < 1 ||
    !Number.isSafeInteger(job.id) ||
    !sha.test(base) ||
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
  const tip = api<{ sha: string; commit: { committer: { date: string } } }>(
    'commits/' + base,
  );
  if (tip.sha !== base || !(Date.parse(tip.commit.committer.date) <= at))
    return;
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
    const fault = (book.faults[id] ??= {
      repo,
      check: job.name,
      key: evidence,
      samples: [],
    });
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
  const offset = Math.floor(now / 60000) % Math.max(1, marked.length);
  const due = new Set(
    [...marked.slice(offset), ...marked.slice(0, offset)]
      .slice(0, 3)
      .map(([id]) => id),
  );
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
      const fix = api<{
        state?: string;
        merged: boolean;
        merge_commit_sha: string;
        base: { ref: string };
      }>('pulls/' + f.fix);
      if (!fix.merged && fix.state === 'closed') {
        if (
          lead(
            'Shared failure ' +
              id +
              ' fix closed without merging. Choose another fix or dismiss it.',
          )
        )
          change(root, (b) => {
            const saved = b.faults[id]!;
            if (saved.fix === f.fix) delete saved.fix;
          });
        continue;
      }
      if (fix.merged && fix.base?.ref !== pass.branch) {
        if (
          lead(
            'Shared failure ' +
              id +
              ' fix landed on another branch. Choose a fix for the default branch.',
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
          if (current.fix === f.fix) current.landed = fix.merge_commit_sha;
        });
    }
  }
}
export function landedFixes(root: string, ids: string[]) {
  const { faults } = read(root);
  return [...new Set(ids.flatMap((id) => faults[id]?.landed ?? []))];
}

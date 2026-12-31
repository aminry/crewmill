import { readFileSync, lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseReviewRow, UUID, type ReviewRequest } from './review-request.ts';
import { readArchiveSlice, reviewArchiveFiles } from './review-archive.ts';
import { FACTORY } from './project.ts';
import { repositoryAfterRename } from './legacy-installation.ts';
import type { CommitProof } from './sweep-checkout.ts';

const retired = (one: ReviewRequest) =>
  Number.isFinite(Date.parse(one.archivedAt ?? '')) &&
  ['finished', 'stale', 'failed'].includes(one.status);
const pullKey = (one: ReviewRequest) =>
  one.repo.toLowerCase() + ':' + one.number;

/** Each project owns its history. An invalid row cannot supply a proof, or
 * cancel the evidence from an unrelated archive. A live row wins over an
 * older archived copy while the review desk is compacting its log. */
export function finishedReview(row: ReviewRequest, host?: string) {
  const verdict = row.verdict;
  return (
    row.host === host &&
    row.status === 'finished' &&
    !row.ended &&
    retired(row) &&
    !!verdict &&
    ['APPROVE', 'CHANGES', 'WITHDRAWN'].includes(verdict.word) &&
    Number.isSafeInteger(verdict.id) &&
    (verdict.id ?? 0) > 0
  );
}

// Index the raw rows as the normal reader visits them. A new queue write
// must not send us through every project's history again. Preserve duplicates
// and invalid rows with a recognizable ID, including other projects' claims.
function rowsById(rows: readonly unknown[]) {
  const index = new Map<string, string>();
  for (const row of rows) {
    const id = (row as Partial<ReviewRequest> | null)?.id;
    if (typeof id === 'string' && UUID.test(id))
      index.set(id, (index.get(id) ?? '') + JSON.stringify(row) + '\n');
  }
  return index;
}

function liveRows(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile()) throw Error('invalid live table');
  const rows: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(rows)) throw Error('invalid live reviews');
  return rows as unknown[];
}

// A stable fault is isolated by the original per-store reader. A newly
// unreadable file or home can hide a duplicate owner and fails closed.
function versions(homes: ReadonlySet<string>) {
  const files = new Map<string, string | null>();
  for (const home of homes) {
    const live = join(home, 'review-sessions.json');
    let archives: string[];
    try {
      archives = reviewArchiveFiles(home);
    } catch {
      files.set(home, null);
      archives = [];
    }
    for (const file of [live, ...archives]) {
      try {
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!stat) continue;
        files.set(
          file,
          stat.isFile()
            ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(
                ':',
              )
            : null,
        );
      } catch {
        files.set(file, null);
      }
    }
  }
  return files;
}

// Two full hourly batches of churn per file, independent of backlog size.
// A changed row can only revoke evidence during this pass, never grant it.
export class ReviewChanges {
  private files: ReturnType<typeof versions>;
  private readonly rows = new Map<string, Map<string, string>>();
  private readonly reads = new Map<string, number>();
  private readonly changed = new Set<string>();
  private readonly pulls = new Set<string>();
  private readonly homes: ReadonlySet<string>;
  constructor(homes: ReadonlySet<string>) {
    this.homes = homes;
    this.files = versions(homes);
  }
  record(file: string, values: readonly unknown[]) {
    this.rows.set(file, rowsById(values));
  }
  changedPull(row: ReviewRequest) {
    return this.pulls.has(pullKey(row));
  }
  private revoke(id: string, lines: string | undefined) {
    this.changed.add('review-' + id);
    for (const line of lines?.trimEnd().split('\n') ?? []) {
      const row = parseReviewRow(JSON.parse(line));
      const repo = row && repositoryAfterRename(FACTORY.repo, row.repo);
      if (row && repo) this.pulls.add(pullKey({ ...row, repo }));
    }
  }
  current(name: string) {
    if (this.changed.has(name)) return false;
    const now = versions(this.homes);
    let refreshed = false;
    for (const file of new Set([...this.files.keys(), ...now.keys()])) {
      const before = this.files.get(file);
      const after = now.get(file);
      if (before === after) continue;
      if (before === null || after === null) return undefined;
      const reads = this.reads.get(file) ?? 0;
      if (reads >= 128) return undefined;
      refreshed = true;
      this.reads.set(file, reads + 1);
      try {
        const old = this.rows.get(file);
        if (before !== undefined && !old) return undefined;
        const rows =
          after === undefined
            ? []
            : basename(file) === 'review-sessions.json'
              ? liveRows(file)
              : readArchiveSlice(file).values;
        const next = rowsById(rows);
        for (const [id, lines] of old ?? [])
          if (next.get(id) !== lines) this.revoke(id, lines);
        for (const [id, lines] of next)
          if (old?.get(id) !== lines) this.revoke(id, lines);
        this.rows.set(file, next);
      } catch {
        return undefined;
      }
    }
    // Do not publish a mixed view if another writer raced the refresh.
    if (refreshed) {
      const final = versions(this.homes);
      if (
        final.size !== now.size ||
        [...now].some(([file, version]) => final.get(file) !== version)
      )
        return false;
    }
    this.files = now;
    return !this.changed.has(name);
  }
}

export function sweepReviews(
  homes: ReadonlySet<string>,
  projects: ReadonlySet<string>,
  out: (s: string) => void,
  changes?: ReviewChanges,
) {
  const byFolder = new Map<
    string,
    { home: string; row: ReviewRequest } | null
  >();
  const latest = new Map<string, ReviewRequest>();
  let index = 0;
  let outside = 0;
  for (const home of homes) {
    const source = 'review store ' + ++index;
    const local = new Map<string, ReviewRequest | null>();
    const live = new Set<string>();
    const accept = (value: unknown, where: string, current: boolean) => {
      const parsed = parseReviewRow(value);
      const repo = parsed && repositoryAfterRename(FACTORY.repo, parsed.repo);
      const item =
        parsed && repo && projects.has(repo.toLowerCase())
          ? { ...parsed, repo }
          : undefined;
      const raw = (value as Partial<ReviewRequest> | null)?.id;
      const id = typeof raw === 'string' && UUID.test(raw) ? raw : undefined;
      if (!current && id && live.has(id)) {
        // Compaction can duplicate a row. A lost agent in either copy
        // precludes disposal even when the live row has a verdict.
        const prior = local.get(id);
        if (
          item?.ended === 'agent-lost' ||
          (prior &&
            item &&
            (prior.host !== item.host ||
              prior.verdict?.id !== item.verdict?.id ||
              prior.verdict?.word !== item.verdict?.word ||
              !!prior.cost !== !!item.cost))
        )
          local.set(id, null);
        return;
      }
      if (!item) {
        if (
          value &&
          typeof value === 'object' &&
          'repo' in value &&
          typeof value.repo === 'string' &&
          !projects.has(value.repo.toLowerCase())
        )
          outside++;
        else
          out(
            'unreadable ' +
              where +
              (id ? ' request ' + id : '') +
              ' (invalid row)',
          );
        if (id) local.set(id, null);
        return;
      }
      if (current) live.add(item.id);
      const prior = local.get(item.id);
      if (
        prior === null ||
        (prior &&
          (prior.repo !== item.repo ||
            prior.number !== item.number ||
            prior.head !== item.head ||
            prior.status !== item.status ||
            prior.host !== item.host ||
            prior.verdict?.id !== item.verdict?.id ||
            !!prior.cost !== !!item.cost ||
            prior.agent !== item.agent ||
            prior.ended !== item.ended ||
            prior.archivedAt !== item.archivedAt ||
            prior.verdict?.word !== item.verdict?.word ||
            prior.requestedAt !== item.requestedAt))
      ) {
        local.set(item.id, null);
        return;
      }
      local.set(item.id, item);
    };
    const file = join(home, 'review-sessions.json');
    try {
      const rows = liveRows(file);
      changes?.record(file, rows);
      rows.forEach((value, i) =>
        accept(value, source + ' live row ' + (i + 1), true),
      );
    } catch {
      out('unreadable ' + source + ' live table');
      continue;
    }
    try {
      for (const archive of reviewArchiveFiles(home)) {
        const tag = source + ' ' + basename(archive);
        try {
          const damaged = new Set<number>();
          const batch = readArchiveSlice(archive, 0, (line) =>
            damaged.add(line),
          );
          changes?.record(archive, batch.values);
          let at = 0;
          for (const value of batch.values) {
            while (damaged.has(++at)) out('unreadable ' + tag + ' line ' + at);
            accept(value, tag + ' line ' + at, false);
          }
          for (const line of damaged)
            if (line > at) out('unreadable ' + tag + ' line ' + line);
        } catch {
          out('unreadable ' + tag);
        }
      }
    } catch {
      out('unreadable ' + source + ' archive index');
    }
    for (const [id, row] of local) {
      const name = 'review-' + id;
      byFolder.set(name, byFolder.has(name) || !row ? null : { home, row });
      if (!row) continue;
      const key = pullKey(row);
      const was = latest.get(key);
      if (!was || Date.parse(row.requestedAt) > Date.parse(was.requestedAt))
        latest.set(key, row);
    }
  }
  if (outside)
    out(
      'outside registry: ' +
        outside +
        ' historical review rows cannot qualify a folder',
    );
  const lookup = (
    name: string,
    proof?: CommitProof,
    finishedOnly?: { host?: string },
  ) => {
    if (!name.startsWith('review-')) return;
    const entry = byFolder.get(name);
    const row = entry?.row;
    if (!row) return 'unavailable';
    if (finishedOnly && !finishedReview(row, finishedOnly.host))
      return 'unavailable';
    if (!retired(row)) return 'live';
    if (row.ended === 'agent-lost') return 'unavailable';
    if (
      row.verdict &&
      ['APPROVE', 'CHANGES', 'WITHDRAWN'].includes(row.verdict.word)
    )
      return 'verified';
    if (finishedOnly || row.status === 'finished') return 'unavailable';
    if (!row.agent) return 'ordinary';
    const later = latest.get(pullKey(row));
    if (
      later &&
      Date.parse(later.requestedAt) > Date.parse(row.requestedAt) &&
      later.head !== row.head
    )
      return changes?.changedPull(row) ? 'unavailable' : 'verified';
    return proof?.pull(row.repo, row.number, row.head) ? 'verified' : 'pending';
  };
  return Object.assign(lookup, {
    finished(name: string, host?: string) {
      if (!name.startsWith('review-')) return;
      const entry = byFolder.get(name);
      if (!entry || !finishedReview(entry.row, host)) return;
      const archivedAt = Date.parse(entry.row.archivedAt ?? '');
      if (!Number.isFinite(archivedAt)) return;
      return { home: entry.home, archivedAt };
    },
  });
}

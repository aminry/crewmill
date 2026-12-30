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
    !!row.cost &&
    !!verdict &&
    ['APPROVE', 'CHANGES', 'WITHDRAWN'].includes(verdict.word) &&
    Number.isSafeInteger(verdict.id) &&
    (verdict.id ?? 0) > 0
  );
}

// Check sources separately so an unavailable home never aborts the daily
// walk. A failed check cannot establish that an earlier read is still valid.
export function reviewGeneration(homes: ReadonlySet<string>) {
  const stores = [...homes].map((home) => {
    try {
      const files = [
        join(home, 'review-sessions.json'),
        ...reviewArchiveFiles(home),
      ];
      return files.map((file) => {
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!stat) return [basename(file), null];
        if (!stat.isFile()) throw Error('invalid review store');
        return [
          basename(file),
          stat.dev,
          stat.ino,
          stat.size,
          stat.ctimeNs,
          stat.mtimeNs,
        ].map(String);
      });
    } catch {
      return null;
    }
  });
  return stores.includes(null) ? null : JSON.stringify(stores);
}

export function sweepReviews(
  homes: ReadonlySet<string>,
  projects: ReadonlySet<string>,
  out: (s: string) => void,
) {
  const byFolder = new Map<string, ReviewRequest | null>();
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
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isFile()) throw new Error('not a regular file');
        const rows: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!Array.isArray(rows)) throw new Error('invalid live reviews');
        rows.forEach((item, i) =>
          accept(item, source + ' live row ' + (i + 1), true),
        );
      }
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
      byFolder.set(name, byFolder.has(name) ? null : row);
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
  return (
    name: string,
    proof?: CommitProof,
    finishedOnly?: { host?: string },
  ) => {
    if (!name.startsWith('review-')) return;
    const row = byFolder.get(name);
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
      return 'verified';
    return proof?.pull(row.repo, row.number, row.head) ? 'verified' : 'pending';
  };
}

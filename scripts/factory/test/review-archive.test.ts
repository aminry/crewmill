import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { processStart } from '../lock.ts';
import { factoryPaths } from '../log.ts';
import { FACTORY, PRODUCT_REPO } from '../project.ts';
import {
  REVIEW_ARCHIVE,
  REVIEW_ARCHIVE_INDEX,
  reviewArchiveFiles,
  reviewArchiveMonthFile,
} from '../review-archive.ts';
import {
  compactReviews,
  enqueueReview,
  readAllReviews,
  readReviewArchive,
  readReviews,
  withReviews,
  type ReviewRequest,
} from '../review-request.ts';

const HEAD = 'a'.repeat(40);
const NOW = new Date('2027-03-10T00:00:00.000Z');

function home() {
  const root = testTempDir('review-archive-');
  return { root, paths: factoryPaths({ FACTORY_HOME: root }) };
}

let serial = 0;
/** A retired review row of a pull request, retired at `archivedAt`. */
function retired(
  number: number,
  archivedAt: string,
  repo = PRODUCT_REPO,
): ReviewRequest {
  serial += 1;
  const id = `${serial.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
  return {
    id,
    repo,
    number,
    reviewer: 'g5',
    proofPlan: false,
    head: HEAD,
    requestedAt: archivedAt,
    status: 'finished',
    attempts: 1,
    verdict: { word: 'APPROVE', id: serial },
    finishedAt: archivedAt,
    archivedAt,
  };
}

function compact(
  paths: ReturnType<typeof home>['paths'],
  rows: ReviewRequest[],
) {
  withReviews(paths, (live, save) => {
    live.push(...rows);
    save();
  });
  expect(compactReviews(paths, NOW)).toBe(rows.length);
}

const names = (root: string, files: string[]) =>
  files.map((file) => file.slice(root.length + 1));

const pulls = (from: number, repo = PRODUCT_REPO) => ({
  pulls: { repo, from },
});

test('a previous repository stays in reports while the live queue and round counts stay local', () => {
  const { paths } = home();
  const other = retired(23, '2027-01-18T12:00:00Z', 'example/previous');
  const active = retired(23, '2027-01-19T12:00:00Z');
  withReviews(paths, (rows, save) => {
    rows.push(other);
    save();
  });
  expect(readReviews(paths)).toEqual([]);
  withReviews(paths, (rows, save) => {
    rows.push(active);
    save();
  });
  expect(readAllReviews(paths).map((row) => row.id)).toEqual([
    other.id,
    active.id,
  ]);
  expect(readAllReviews(paths, pulls(23)).map((row) => row.id)).toEqual([
    active.id,
  ]);
  expect(compactReviews(paths, NOW)).toBe(1);
  expect(readAllReviews(paths).map((row) => row.id)).toEqual([
    other.id,
    active.id,
  ]);
});

test('one compaction writes each row to the file of its retirement month, and the index covers each file', () => {
  const { root, paths } = home();
  const january = retired(10, '2027-01-15T00:00:00.000Z');
  const february = retired(20, '2027-02-15T00:00:00.000Z');
  const factory = retired(7, '2027-02-20T00:00:00.000Z', FACTORY.repo);
  compact(paths, [february, january, factory]);
  expect(readReviews(paths)).toEqual([]);
  expect(
    readFileSync(join(root, reviewArchiveMonthFile('2027-01')), 'utf8'),
  ).toBe(`${JSON.stringify(january)}\n`);
  expect(
    readFileSync(join(root, reviewArchiveMonthFile('2027-02')), 'utf8'),
  ).toBe(`${JSON.stringify(february)}\n${JSON.stringify(factory)}\n`);
  for (const name of [
    reviewArchiveMonthFile('2027-01'),
    reviewArchiveMonthFile('2027-02'),
    REVIEW_ARCHIVE_INDEX,
  ])
    expect(statSync(join(root, name)).mode & 0o777).toBe(0o600);
  const index = JSON.parse(
    readFileSync(join(root, REVIEW_ARCHIVE_INDEX), 'utf8'),
  ) as Record<string, { bytes: number; pulls: Record<string, number> }>;
  expect(index[reviewArchiveMonthFile('2027-02')]).toEqual({
    bytes: statSync(join(root, reviewArchiveMonthFile('2027-02'))).size,
    pulls: { [PRODUCT_REPO]: 20, [FACTORY.repo]: 7 },
    latest: '2027-02-20T00:00:00.000Z',
  });

  // Every reader sees every row; a scoped one opens only the files that may hold it.
  expect(readAllReviews(paths).map((row) => row.id)).toEqual([
    january.id,
    february.id,
    factory.id,
  ]);
  expect(names(root, reviewArchiveFiles(root))).toEqual([
    reviewArchiveMonthFile('2027-01'),
    reviewArchiveMonthFile('2027-02'),
  ]);
  expect(names(root, reviewArchiveFiles(root, pulls(11)))).toEqual([
    reviewArchiveMonthFile('2027-02'),
  ]);
  expect(names(root, reviewArchiveFiles(root, pulls(21)))).toEqual([]);
  expect(names(root, reviewArchiveFiles(root, pulls(10)))).toEqual([
    reviewArchiveMonthFile('2027-01'),
    reviewArchiveMonthFile('2027-02'),
  ]);
  // Another repository's numbers are its own.
  expect(names(root, reviewArchiveFiles(root, pulls(7, FACTORY.repo)))).toEqual(
    [reviewArchiveMonthFile('2027-02')],
  );
  expect(
    names(
      root,
      reviewArchiveFiles(root, { since: new Date('2027-02-01T00:00:00Z') }),
    ),
  ).toEqual([reviewArchiveMonthFile('2027-02')]);

  expect(
    names(root, reviewArchiveFiles(root, { since: new Date('not a time') })),
  ).toHaveLength(2);

  // A scoped read returns exactly the rows in scope.
  expect(readAllReviews(paths, pulls(11)).map((row) => row.id)).toEqual([
    february.id,
  ]);
  expect(
    readAllReviews(paths, {
      since: new Date('2027-02-16T00:00:00Z'),
    }).map((row) => row.id),
  ).toEqual([factory.id]);
});

test('a lost or damaged index costs full reads, never a row, and the next compaction writes it again', () => {
  const { root, paths } = home();
  const old = retired(10, '2027-01-15T00:00:00.000Z');
  compact(paths, [old]);
  for (const damaged of ['{', '[]', JSON.stringify({ x: 1 })]) {
    writeFileSync(join(root, REVIEW_ARCHIVE_INDEX), damaged);
    expect(names(root, reviewArchiveFiles(root, pulls(50)))).toEqual([
      reviewArchiveMonthFile('2027-01'),
    ]);
    expect(readAllReviews(paths, pulls(10)).map((row) => row.id)).toEqual([
      old.id,
    ]);
  }
  // A symlinked index is not followed: the files are read in full.
  const outside = join(testTempDir('review-archive-outside-'), 'index.json');
  writeFileSync(
    outside,
    JSON.stringify({
      [reviewArchiveMonthFile('2027-01')]: {
        bytes: 1_000_000,
        pulls: {},
        latest: '2027-01-15T00:00:00.000Z',
      },
    }),
  );
  rmSync(join(root, REVIEW_ARCHIVE_INDEX));
  symlinkSync(outside, join(root, REVIEW_ARCHIVE_INDEX));
  expect(names(root, reviewArchiveFiles(root, pulls(10)))).toEqual([
    reviewArchiveMonthFile('2027-01'),
  ]);
  rmSync(join(root, REVIEW_ARCHIVE_INDEX));

  compact(paths, [retired(60, '2027-02-15T00:00:00.000Z')]);
  expect(names(root, reviewArchiveFiles(root, pulls(50)))).toEqual([
    reviewArchiveMonthFile('2027-02'),
  ]);
});

test('an index written before an append that never happened still covers the next append', () => {
  const { root, paths } = home();
  compact(paths, [retired(10, '2027-02-01T00:00:00.000Z')]);
  // A crash after the index was written for a further append, before the
  // append: the index covers more bytes than the file holds.
  const indexPath = join(root, REVIEW_ARCHIVE_INDEX);
  const index = JSON.parse(readFileSync(indexPath, 'utf8')) as Record<
    string,
    { bytes: number; pulls: Record<string, number> }
  >;
  const month = reviewArchiveMonthFile('2027-02');
  index[month]!.bytes += 10_000;
  index[month]!.pulls[PRODUCT_REPO] = 15;
  writeFileSync(indexPath, JSON.stringify(index));
  const later = retired(40, '2027-02-20T00:00:00.000Z');
  compact(paths, [later]);
  expect(names(root, reviewArchiveFiles(root, pulls(40)))).toEqual([month]);
  expect(readAllReviews(paths, pulls(40)).map((row) => row.id)).toEqual([
    later.id,
  ]);
});

test('the earlier single file is read until the index covers it, and skipped by time and number once covered', () => {
  const { root, paths } = home();
  const legacy = retired(5, '2027-01-03T00:00:00.000Z');
  writeFileSync(join(root, REVIEW_ARCHIVE), `${JSON.stringify(legacy)}\n`, {
    mode: 0o600,
  });
  const recentScopes = [pulls(30), { since: new Date('2027-02-01T00:00:00Z') }];
  for (const scope of recentScopes)
    expect(names(root, reviewArchiveFiles(root, scope))).toEqual([
      REVIEW_ARCHIVE,
    ]);
  expect(readAllReviews(paths, pulls(5)).map((row) => row.id)).toEqual([
    legacy.id,
  ]);
  // The first compaction summarizes it, and never writes to it.
  const before = readFileSync(join(root, REVIEW_ARCHIVE), 'utf8');
  const recent = retired(30, '2027-02-10T00:00:00.000Z');
  compact(paths, [recent]);
  expect(readFileSync(join(root, REVIEW_ARCHIVE), 'utf8')).toBe(before);
  for (const scope of recentScopes)
    expect(names(root, reviewArchiveFiles(root, scope))).toEqual([
      reviewArchiveMonthFile('2027-02'),
    ]);
  expect(readAllReviews(paths).map((row) => row.id)).toEqual([
    legacy.id,
    recent.id,
  ]);
  expect(
    readAllReviews(paths, { since: new Date('2027-01-01T00:00:00Z') }).map(
      (row) => row.id,
    ),
  ).toEqual([legacy.id, recent.id]);
});

test('a symlink at a month file is refused by the reader that needs it and by compaction', () => {
  const { root, paths } = home();
  compact(paths, [retired(10, '2027-01-15T00:00:00.000Z')]);
  const outside = join(testTempDir('review-archive-outside-'), 'target.jsonl');
  writeFileSync(outside, '', { mode: 0o600 });
  symlinkSync(outside, join(root, reviewArchiveMonthFile('2027-02')));
  expect(() => readReviewArchive(paths)).toThrow();
  expect(() => readAllReviews(paths, pulls(50))).toThrow();
  withReviews(paths, (live, save) => {
    live.push(retired(50, '2027-02-15T00:00:00.000Z'));
    save();
  });
  expect(() => compactReviews(paths, NOW)).toThrow();
  expect(readFileSync(outside, 'utf8')).toBe('');
  expect(readReviews(paths)).toHaveLength(1);
});

test('a compaction while a request waits for the queue lock is read from where the earlier read stopped, so no duplicate is queued', () => {
  const { root, paths } = home();
  const otherHead = {
    ...retired(55, '2027-02-01T00:00:00.000Z'),
    head: 'b'.repeat(40),
  };
  compact(paths, [otherHead]);
  const approved = retired(55, '2027-02-02T00:00:00.000Z');
  withReviews(paths, (live, save) => {
    live.push(approved);
    save();
  });
  const lock = join(root, 'review-sessions.lock');
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(
    join(lock, 'owner'),
    JSON.stringify({ pid: process.pid, start: processStart(process.pid) }),
    { mode: 0o600 },
  );
  const release = () => rmSync(lock, { recursive: true, force: true });
  const sizeBefore = statSync(
    join(root, reviewArchiveMonthFile('2027-02')),
  ).size;
  let compacted = false;
  let result: ReviewRequest | undefined;
  try {
    result = enqueueReview(
      paths,
      {
        repo: PRODUCT_REPO,
        number: 55,
        reviewer: 'g5',
        proofPlan: false,
        head: HEAD,
      },
      NOW,
      true,
      false,
      {
        alive: () => {
          if (!compacted) {
            compacted = true;
            release();
            expect(compactReviews(paths, NOW)).toBe(1);
          }
          return true;
        },
      },
    );
  } finally {
    release();
  }
  expect(compacted).toBe(true);
  expect(
    statSync(join(root, reviewArchiveMonthFile('2027-02'))).size,
  ).toBeGreaterThan(sizeBefore);
  expect(result?.id).toBe(approved.id);
  expect(readReviews(paths)).toEqual([]);
});

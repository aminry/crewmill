import { isTestFile, type TierFile } from './review-tier.ts';
import type { ProjectFile } from './project-types.ts';

export type SizeSettings = NonNullable<
  ProjectFile['review']['largePullRequest']
>;
export interface PullSize {
  lines: number;
  tests: number;
  largest: string[];
}

const safeName = (name: string) =>
  /^[a-zA-Z0-9_./@-]{1,120}$/.test(name) && !name.includes('..');

export function validSize(size: PullSize | undefined): size is PullSize {
  return (
    !!size &&
    Number.isSafeInteger(size.lines) &&
    size.lines >= 0 &&
    Number.isSafeInteger(size.tests) &&
    size.tests >= 0 &&
    Array.isArray(size.largest) &&
    size.largest.length <= 3 &&
    size.largest.every((item) => {
      if (typeof item !== 'string' || item.length > 139) return false;
      const match = /^(.+) \(([1-9]\d{0,15})\)$/.exec(item);
      return (
        !!match &&
        Number.isSafeInteger(Number(match[2])) &&
        (match[1] === '[path omitted]' || safeName(match[1]!))
      );
    })
  );
}

const GENERATED = /(?:^|\/)(?:__generated__|generated)\/|\.generated\./i;
const LOCK_FILE =
  /(?:^|\/)(?:[^/]+\.lock|pnpm-lock\.yaml|bun\.lockb|npm-shrinkwrap\.json|[^/]+-lock\.json|[^/]+\.lock\.json)$/i;

// The pulls/files endpoint already compares the head with its merge base.
export function measurePull(
  files: readonly TierFile[],
  exclude: string[] = [],
): PullSize {
  let lines = 0;
  let tests = 0;
  const ranked = [];
  for (const { filename, additions, deletions } of files) {
    if (
      GENERATED.test(filename) ||
      LOCK_FILE.test(filename) ||
      exclude.some(
        (path) => filename === path || filename.startsWith(path + '/'),
      )
    )
      continue;
    const changed = additions + deletions;
    if (isTestFile(filename)) tests += changed;
    else {
      lines += changed;
      if (changed) ranked.push({ filename, changed });
    }
  }
  const largest = ranked
    .sort((a, b) => b.changed - a.changed)
    .slice(0, 3)
    .map(({ filename, changed }) => {
      const name = safeName(filename) ? filename : '[path omitted]';
      return `${name} (${changed})`;
    });
  return { lines, tests, largest };
}

export interface SizeReceipts {
  builder?: number;
  lead?: number;
}

export function sizeNotices(
  subject: string,
  size: PullSize,
  limit: number,
  receipts: SizeReceipts,
  send: (recipient: keyof SizeReceipts, message: string) => boolean,
  save: () => void,
) {
  if (size.lines < limit) return;
  const line = `${subject} has ${size.lines} changed lines (limit ${limit}) plus ${size.tests} test lines. Largest files: ${size.largest.join(', ')}.`;
  for (const recipient of ['builder', 'lead'] as const) {
    const last = receipts[recipient];
    if (last && size.lines < 2 * last) continue;
    const request =
      recipient === 'builder'
        ? ' Propose a split or explain in one sentence why it should stay whole.'
        : '';
    if (send(recipient, line + request)) {
      receipts[recipient] = size.lines;
      save();
    }
  }
}

// Replay the review tiers over pull requests that already merged,
// to check the rules against the shares the owner was shown before
// anything acts on a tier: `crewmill review-tier replay <first UTC day> <last
// UTC day> [--write <file>]`. It needs the product checkout's history and one
// `gh pr list` read, and spends no review.
//
// Each main pull request's changes come from its merge commit in the product
// checkout (a squash merge is one commit), with the labels from GitHub. The
// facts that decide a tier (not the code) can be written out as the rows
// `test/fixtures/review-tier-replay.json` holds, so the replay test runs the
// same rules over the same pull requests with no code of the product in this
// repository.
import { writeFileSync } from 'node:fs';
import { guardedConfig, guardedPaths } from './project-input.ts';
import { PRODUCT, PRODUCT_REPO, REVIEW_POLICY } from './project.ts';
import { labelsNeedG6 } from './review-facts.ts';
import { guardedPathOf } from './review-tier-read.ts';
import {
  changeFacts,
  tierOfFacts,
  weakeningReasons,
  withLabelRule,
  type ChangeFacts,
  type ReviewTier,
  type TierFile,
} from './review-tier.ts';
import { json, type Runner } from './runner.ts';

/** One row of the replay fixture: the facts that decide a tier. */
export type ReplayRow = [
  number,
  /** guarded path */ 0 | 1,
  /** a label asks for G6 */ 0 | 1,
  /** changed lines */ number,
  /** files */ number,
  /** assertion lines added in test files */ number,
  /** assertion lines removed in test files */ number,
  /** test files that add a skip, only or fixme */ number,
  /** files with a limit line changed */ number,
];

export const rowOf = (
  number: number,
  labelNeedsG6: boolean,
  facts: ChangeFacts,
): ReplayRow => [
  number,
  facts.guardedPath ? 1 : 0,
  labelNeedsG6 ? 1 : 0,
  facts.lines,
  facts.files,
  facts.weakening.addedAssertions,
  facts.weakening.removedAssertions,
  facts.weakening.skipFiles,
  facts.weakening.limitFiles,
];

export const tierOfRow = (row: ReplayRow): ReviewTier => {
  const [
    ,
    guardedPath,
    label,
    lines,
    files,
    addedAssertions,
    removedAssertions,
    skipFiles,
    limitFiles,
  ] = row;
  return withLabelRule(
    tierOfFacts({
      lines,
      files,
      guardedPath: guardedPath === 1,
      weakening: { addedAssertions, removedAssertions, skipFiles, limitFiles },
    }),
    label === 1,
  ).tier;
};

export function shares(rows: readonly ReplayRow[]): Record<ReviewTier, number> {
  const counts: Record<ReviewTier, number> = { 1: 0, 2: 0, 3: 0 };
  for (const row of rows) counts[tierOfRow(row)] += 1;
  return counts;
}

/** The files of a `git diff -M` as the pull request files API lists them. */
export function parseGitDiff(text: string): TierFile[] {
  const files: TierFile[] = [];
  for (const chunk of text.split(/^diff --git /m).slice(1)) {
    const names = /^a\/(.+) b\/(.+)$/.exec(chunk.split('\n', 1)[0] ?? '');
    const renamedFrom = /^rename from (.+)$/m.exec(chunk)?.[1];
    const lines = chunk.replace(/\n$/, '').split('\n');
    const first = lines.findIndex((line) => line.startsWith('@@'));
    const body = first < 0 ? [] : lines.slice(first);
    const binary = /^(?:Binary files|GIT binary patch)/m.test(chunk);
    files.push({
      filename: names?.[2] ?? '',
      ...(renamedFrom ? { previousFilename: renamedFrom } : {}),
      additions: body.filter((line) => line.startsWith('+')).length,
      deletions: body.filter((line) => line.startsWith('-')).length,
      ...(binary ? {} : { patch: body.join('\n') }),
    });
  }
  return files;
}

const REPLAY_LIMIT = 1000;

interface MergedPull {
  number: number;
  baseRefName: string;
  labels: { name: string }[];
  mergeCommit?: { oid: string } | null;
}

export function replayRows(
  run: Runner,
  directory: string,
  first: string,
  last: string,
): ReplayRow[] {
  const pulls = json<MergedPull[]>(run, 'gh', [
    'pr',
    'list',
    '--repo',
    PRODUCT_REPO,
    '--state',
    'merged',
    '--search',
    `merged:${first}..${last}`,
    '--limit',
    String(REPLAY_LIMIT),
    '--json',
    'number,labels,baseRefName,mergeCommit',
  ]);
  // gh stops at the limit without saying so, and a short list skews the shares.
  if (pulls.length >= REPLAY_LIMIT)
    throw new Error(
      `gh returned ${pulls.length} pull requests, the most it is asked for: use fewer days`,
    );
  const rows: ReplayRow[] = [];
  for (const pull of pulls) {
    const oid = pull.mergeCommit?.oid;
    if (pull.baseRefName !== 'main' || !oid) continue;
    const diff = run('git', [
      '-C',
      directory,
      'diff',
      '-M',
      '--no-color',
      '--no-ext-diff',
      `${oid}^`,
      oid,
    ]);
    if (diff.code !== 0) throw new Error(`cannot diff #${pull.number}`);
    const files = parseGitDiff(diff.stdout);
    const facts = changeFacts(
      files,
      guardedPathOf(
        PRODUCT_REPO,
        files,
        oid,
        REVIEW_POLICY,
        guardedPaths,
        guardedConfig,
        pull.baseRefName === PRODUCT.base,
      ),
    );
    rows.push(
      rowOf(
        pull.number,
        labelsNeedG6(pull.labels.map(({ name }) => name)),
        facts,
      ),
    );
  }
  return rows.sort((a, b) => a[0] - b[0]);
}

const weakened = ([
  ,
  ,
  ,
  ,
  ,
  addedAssertions,
  removedAssertions,
  skipFiles,
  limitFiles,
]: ReplayRow) =>
  weakeningReasons({
    addedAssertions,
    removedAssertions,
    skipFiles,
    limitFiles,
  }).length > 0;

export function replayReport(rows: readonly ReplayRow[]): string {
  const counts = shares(rows);
  const share = (tier: ReviewTier) =>
    `${((100 * counts[tier]) / rows.length).toFixed(1)}%`;
  return [
    `Replayed ${rows.length} pull requests merged into main.`,
    `3 deep: ${counts[3]} (${share(3)})`,
    `2 standard: ${counts[2]} (${share(2)})`,
    `1 light: ${counts[1]} (${share(1)})`,
    `Assertions weakened: ${rows.filter(weakened).length}`,
    '',
  ].join('\n');
}

export function replayCommand(
  run: Runner,
  directory: string,
  args: readonly string[],
  out: (text: string) => void,
): number {
  const [first, last, flag, file] = args;
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (
    !first ||
    !last ||
    !day.test(first) ||
    !day.test(last) ||
    (flag !== undefined && (flag !== '--write' || !file)) ||
    args.length > 4
  ) {
    out(
      'usage: crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]\n',
    );
    return 2;
  }
  const rows = replayRows(run, directory, first, last);
  out(replayReport(rows));
  if (file) writeFileSync(file, `${JSON.stringify({ first, last, rows })}\n`);
  return 0;
}

// How many verdicts a merged pull request took, how often a gate answered
// CHANGES, and how many findings were new, so a change to the review rules can
// be measured against the days before it (`crewmill cost rounds`).
import { issueCommentsRest } from './collectors/github.ts';
import { FACTORY, PRODUCT } from './project.ts';
import type { ReviewComment } from './review-facts.ts';
import { earlierVerdicts, parseFindings } from './review-findings.ts';
import { reviewerLogin } from './review-gates-owed.ts';
import { json, type Runner } from './runner.ts';

/**
 * What the review rules are compared with: the pull requests merged from
 * 2026-12-13 until the issue's numbers were taken, before one-round reviews.
 */
export const ROUNDS_BASELINE = [
  '2026-12-13T00:00:00Z',
  '2026-12-16T21:08:42Z',
] as const;
const MAX_DAYS = 14;
const SEARCH_LIMIT = 1000;

export interface MergedPull {
  number: number;
  comments: ReviewComment[];
}

export interface RepoPulls {
  repo: string;
  pulls: MergedPull[];
}

const KINDS = [
  { name: 'G5 final', reviewer: 'g5', proofPlan: false },
  { name: 'G6', reviewer: 'g6', proofPlan: false },
  { name: 'G5 proof plan', reviewer: 'g5', proofPlan: true },
] as const;

interface Tally {
  pulls: number;
  withChanges: number;
  verdicts: number[];
  changes: number[];
  /** For each kind, how many pull requests took 1, 2, 3, ... verdicts. */
  rounds: Map<number, number>[];
  fixMinutes: number[];
  findings: { verdicts: number; new: number; repeat: number; miss: number };
}

function tally(sets: readonly RepoPulls[]): Tally {
  const total: Tally = {
    pulls: 0,
    withChanges: 0,
    verdicts: KINDS.map(() => 0),
    changes: KINDS.map(() => 0),
    rounds: KINDS.map(() => new Map()),
    fixMinutes: [],
    findings: { verdicts: 0, new: 0, repeat: 0, miss: 0 },
  };
  for (const { repo, pulls } of sets) {
    const login = reviewerLogin(repo);
    for (const { number, comments } of pulls) {
      total.pulls += 1;
      let asked = false;
      KINDS.forEach(({ reviewer, proofPlan }, kind) => {
        const verdicts = earlierVerdicts(
          comments,
          { number, reviewer, proofPlan },
          login,
        );
        if (!verdicts.length) return;
        total.verdicts[kind]! += verdicts.length;
        total.rounds[kind]!.set(
          verdicts.length,
          (total.rounds[kind]!.get(verdicts.length) ?? 0) + 1,
        );
        verdicts.forEach((verdict, i) => {
          const findings = parseFindings(verdict.body);
          if (findings) {
            total.findings.verdicts += 1;
            total.findings.new += findings.new;
            total.findings.repeat += findings.repeat;
            total.findings.miss += findings.miss;
          }
          if (verdict.word !== 'CHANGES') return;
          total.changes[kind]! += 1;
          asked = true;
          const minutes =
            (Date.parse(verdicts[i + 1]?.createdAt ?? '') -
              Date.parse(verdict.createdAt ?? '')) /
            60_000;
          if (Number.isFinite(minutes) && minutes >= 0)
            total.fixMinutes.push(minutes);
        });
      });
      if (asked) total.withChanges += 1;
    }
  }
  return total;
}

const share = (part: number, whole: number) =>
  whole ? `${part} (${Math.round((100 * part) / whole)}%)` : `${part}`;

const at = (sorted: readonly number[], fraction: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;

function rows(total: Tally): string[][] {
  const minutes = [...total.fixMinutes].sort((a, b) => a - b);
  const perPull = (kind: number) => {
    const counted = [...total.rounds[kind]!].reduce((sum, [, n]) => sum + n, 0);
    return counted ? (total.verdicts[kind]! / counted).toFixed(2) : 'none';
  };
  const spread = (kind: number) => {
    const rounds = total.rounds[kind]!;
    const more = [...rounds].reduce(
      (sum, [verdicts, n]) => (verdicts >= 4 ? sum + n : sum),
      0,
    );
    return `${rounds.get(2) ?? 0} / ${rounds.get(3) ?? 0} / ${more}`;
  };
  const { findings } = total;
  return [
    ['Merged pull requests', `${total.pulls}`],
    ['With at least one CHANGES', share(total.withChanges, total.pulls)],
    ...KINDS.map(({ name }, kind) => [
      `${name} verdicts (CHANGES)`,
      `${total.verdicts[kind]}${total.verdicts[kind] ? ` (${Math.round((100 * total.changes[kind]!) / total.verdicts[kind]!)}%)` : ''}`,
    ]),
    ['G5 final rounds per reviewed pull request', perPull(0)],
    ['G6 rounds per reviewed pull request', perPull(1)],
    ['Pull requests with 2 / 3 / 4+ G5 final rounds', spread(0)],
    [
      'Minutes from CHANGES to the next verdict, median (p90)',
      minutes.length
        ? `${Math.round(at(minutes, 0.5))} (${Math.round(at(minutes, 0.9))})`
        : 'none',
    ],
    [
      'Tagged findings new / repeat / miss',
      findings.verdicts
        ? `${findings.new} / ${findings.repeat} / ${findings.miss} in ${findings.verdicts} verdicts`
        : 'none tagged',
    ],
  ];
}

/** Both windows, for each repository and for all of them together. */
export function reviewRoundsReport(
  windows: readonly { label: string; sets: readonly RepoPulls[] }[],
): string {
  const repos = windows[0]?.sets.map(({ repo }) => repo) ?? [];
  const scopes = [...repos, ...(repos.length > 1 ? ['All'] : [])];
  const lines = ['# Review rounds'];
  for (const scope of scopes) {
    const columns = windows.map(({ sets }) =>
      rows(tally(sets.filter(({ repo }) => scope === 'All' || repo === scope))),
    );
    lines.push(
      '',
      `## ${scope}`,
      '',
      `| Measure | ${windows.map(({ label }) => label).join(' | ')} |`,
      `| --- |${' ---: |'.repeat(windows.length)}`,
      ...columns[0]!.map(
        (row, i) =>
          `| ${row[0]} | ${columns.map((column) => column[i]![1]).join(' | ')} |`,
      ),
    );
  }
  return lines.join('\n') + '\n';
}

const SEARCH = `query($q: String!, $cursor: String) { search(query: $q, type: ISSUE, first: 40, after: $cursor) { issueCount pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { number comments(first: 100) { pageInfo { hasNextPage } nodes { databaseId body createdAt author { login } } } } } } }`;

interface SearchPage {
  data: {
    search: {
      issueCount: number;
      pageInfo: { hasNextPage: boolean; endCursor: string };
      nodes: {
        number: number;
        comments: {
          pageInfo: { hasNextPage: boolean };
          nodes: {
            databaseId: number;
            body: string;
            createdAt: string;
            author?: { login: string } | null;
          }[];
        };
      }[];
    };
  };
}

/** The pull requests merged on the UTC days, with their comments. */
export function mergedPulls(
  run: Runner,
  repo: string,
  first: string,
  last: string,
): MergedPull[] {
  const q = `repo:${repo} is:pr is:merged merged:${first}..${last}`;
  const pulls: MergedPull[] = [];
  let cursor: string | undefined;
  do {
    const { search } = json<SearchPage>(run, 'gh', [
      'api',
      'graphql',
      '-f',
      `query=${SEARCH}`,
      '-f',
      `q=${q}`,
      ...(cursor ? ['-f', `cursor=${cursor}`] : []),
    ]).data;
    if (search.issueCount > SEARCH_LIMIT)
      throw new Error('Too many pull requests for one search: use fewer days');
    for (const { number, comments } of search.nodes)
      pulls.push({
        number,
        comments: comments.pageInfo.hasNextPage
          ? issueCommentsRest(run, number, repo)
          : comments.nodes.map((comment) => ({
              id: comment.databaseId,
              body: comment.body,
              createdAt: comment.createdAt,
              ...(comment.author ? { author: comment.author.login } : {}),
            })),
      });
    cursor = search.pageInfo.hasNextPage
      ? search.pageInfo.endCursor
      : undefined;
  } while (cursor);
  return pulls;
}

const day = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

export function reviewRounds(run: Runner, first: string, last: string): string {
  const days = (Date.parse(last) - Date.parse(first)) / 86_400_000;
  if (!day(first) || !day(last) || !(days >= 0 && days < MAX_DAYS))
    throw new Error(`Expected up to ${MAX_DAYS} UTC days`);
  const repos = [...new Set([PRODUCT.repo, FACTORY.repo])];
  return reviewRoundsReport(
    [ROUNDS_BASELINE, [first, last] as const].map(([from, through]) => ({
      label: `${from} to ${through}`,
      sets: repos.map((repo) => ({
        repo,
        pulls: mergedPulls(run, repo, from, through),
      })),
    })),
  );
}

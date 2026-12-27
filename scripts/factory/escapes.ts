import { reportSubjects } from './fold.ts';
// Escapes: merged pull requests that later turned out to carry a problem.
// Judging whether lighter review lets more
// bugs through needs them counted per pull request and per review tier, and
// until now they were found by reading issues by hand.
//
// A merged pull request has escaped when any of three records names it:
//
// - issue: an issue body (a bug, a red run, a flake) has a `Caused by: #N`
//   line. The escapes collector reads it and puts the issue on the pull
//   request as `escape_issues`;
// - revert: a landed pull request's body says `Reverts owner/repo#N`, the
//   `reverts` fact the GitHub collector already keeps;
// - safety: the main safety net traced a red full run to the landing
//   (`incident:main-safety-attribution-*` and `incident:ci-selection-miss-*`,
//   their `pull_request` field).
//
// Everything here reads the folded state, so the report and its tests need no
// network. An escape is counted once per pull request, however many records
// name it: one bug often leaves an issue, a revert and an attribution.
import type { FactoryState, SubjectState } from './fold.ts';

export const ESCAPE_SOURCES = ['issue', 'revert', 'safety'] as const;
export type EscapeSource = (typeof ESCAPE_SOURCES)[number];

/** The first day the escape report starts from by default: the review-depth data begins here. */
export const ESCAPE_FIRST_DAY = '2026-12-07';

/** The incident subjects the main safety net writes, each with a `pull_request` field. */
const SAFETY_INCIDENT = /^(?:main-safety-attribution|ci-selection-miss)-/;

const CAUSED_BY = /^Caused by:[ \t]*(.+?)[ \t]*\r?$/gim;
const PULL = /^(?:PR[ \t]*)?#([1-9]\d{0,6})$/i;

/**
 * The pull requests an issue body names on `Caused by:` lines, in the order
 * written: `Caused by: #101`, or several, `Caused by: #101, PR #102`. A line
 * with anything else on it names nothing, so prose that merely starts with
 * the words is not read as a cause.
 */
export function causedByOf(body: string | null | undefined): number[] {
  const found = new Set<number>();
  for (const line of (body ?? '').matchAll(CAUSED_BY)) {
    const parts = line[1]!.split(/[ \t]*,[ \t]*/);
    const numbers = parts.map((part) => PULL.exec(part)?.[1]);
    if (numbers.every((number) => number !== undefined))
      for (const number of numbers) found.add(Number(number));
  }
  return [...found];
}

export type Tier = 1 | 2 | 3 | null;

/** The review tier the tier collector recorded on a pull request (1 light, 2 standard, 3 deep), if any. */
export function tierOf(subject: Pick<SubjectState, 'fields'>): Tier {
  const stored = subject.fields.reviewTier;
  const tier =
    stored && typeof stored === 'object'
      ? (stored as { tier?: unknown }).tier
      : stored;
  return tier === 1 || tier === 2 || tier === 3 ? tier : null;
}

export const TIER_LABEL: Readonly<Record<'1' | '2' | '3' | 'none', string>> = {
  '3': 'Tier 3 deep',
  '2': 'Tier 2 standard',
  '1': 'Tier 1 light',
  none: 'No tier recorded',
};

export interface LandedPull {
  number: number;
  /** UTC day of the landing. */
  day: string;
  tier: Tier;
}

const pullNumber = (subject: SubjectState) =>
  subject.kind === 'pr' && /^[1-9]\d*$/.test(subject.id)
    ? Number(subject.id)
    : undefined;

/** Landed product pull requests, by `landed_at` and else the state change, as the cost report counts them. */
export function landedPulls(state: FactoryState): LandedPull[] {
  const pulls: LandedPull[] = [];
  for (const subject of Object.values(state.subjects)) {
    const number = pullNumber(subject);
    if (number === undefined || subject.state !== 'landed') continue;
    const landedAt = subject.fields.landed_at;
    const when =
      typeof landedAt === 'string' && landedAt.length >= 10
        ? landedAt
        : subject.since;
    if (!when || !/^\d{4}-\d{2}-\d{2}/.test(when)) continue;
    pulls.push({ number, day: when.slice(0, 10), tier: tierOf(subject) });
  }
  return pulls.sort((a, b) => a.number - b.number);
}

const numbers = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is number => Number.isSafeInteger(item) && item > 0,
      )
    : [];

/**
 * Which landed pull requests escaped, and by which records. A revert of a
 * revert puts a pull request back: it is no escape of the revert it undoes
 * (the first revert still counts against the original), and a pull request
 * never escapes by its own revert line.
 */
export function escapesOf(state: FactoryState): Map<number, EscapeRecords> {
  const landed = new Set(landedPulls(state).map(({ number }) => number));
  const found = new Map<number, EscapeRecords>();
  const add = (pull: number, source: EscapeSource, ref: string) => {
    if (!landed.has(pull)) return;
    const records = found.get(pull) ?? { issue: [], revert: [], safety: [] };
    if (!records[source].includes(ref)) records[source].push(ref);
    found.set(pull, records);
  };
  for (const subject of Object.values(state.subjects)) {
    const number = pullNumber(subject);
    if (number !== undefined && subject.state === 'landed') {
      for (const issue of numbers(subject.fields.escape_issues))
        add(number, 'issue', `#${issue}`);
      for (const target of numbers(subject.fields.reverts)) {
        const restored = state.subjects[`pr:${target}`];
        if (target !== number && numbers(restored?.fields.reverts).length === 0)
          add(target, 'revert', `#${number}`);
      }
    }
    if (subject.kind === 'incident' && SAFETY_INCIDENT.test(subject.id)) {
      const [pull] = numbers([subject.fields.pull_request]);
      if (pull !== undefined) add(pull, 'safety', `incident:${subject.id}`);
    }
  }
  return found;
}

export interface EscapeRecords {
  issue: string[];
  revert: string[];
  safety: string[];
}

/** The Monday (UTC) of the week a day is in, as `YYYY-MM-DD`. */
export function weekOf(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const back = (date.getUTCDay() + 6) % 7;
  return new Date(date.getTime() - back * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

interface Row {
  landed: number;
  escaped: number;
  bySource: Record<EscapeSource, number>;
}

const emptyRow = (): Row => ({
  landed: 0,
  escaped: 0,
  bySource: { issue: 0, revert: 0, safety: 0 },
});

const per100 = (row: Row) =>
  row.landed ? ((row.escaped / row.landed) * 100).toFixed(1) : '-';

const cells = (row: Row) =>
  `${row.landed} | ${row.escaped} | ${per100(row)} | ${row.bySource.issue} | ${row.bySource.revert} | ${row.bySource.safety}`;

const HEADER = [
  'Landed',
  'Escaped',
  'Per 100',
  'Issue',
  'Revert',
  'Safety net',
];
const head = (first: string) => [
  `| ${first} | ${HEADER.join(' | ')} |`,
  `| --- | ${HEADER.map(() => '---:').join(' | ')} |`,
];

/**
 * Escapes per 100 landed product pull requests by review tier and by landing
 * week, for the pull requests that landed from `start` through `end` (UTC
 * days). A pull request counts in the week it landed, so a later escape raises
 * the rate of the week it came from and each week's rate is its own cohort's.
 */
export function escapeReport(
  state: FactoryState,
  start: string,
  end: string,
): string {
  const sources = reportSubjects(state).map((subjects) => ({
    ...state,
    subjects,
  }));
  const pulls = sources
    .flatMap((source) => {
      const records = escapesOf(source);
      return landedPulls(source).map((pull) => ({
        ...pull,
        records: records.get(pull.number),
      }));
    })
    .filter(({ day }) => day >= start && day <= end);

  const tiers = new Map<string, Row>();
  const weeks = new Map<string, Row>();
  const both = new Map<string, Row>();
  const total = emptyRow();
  const tally = (row: Row, records: EscapeRecords | undefined) => {
    row.landed += 1;

    if (!records) return;
    row.escaped += 1;
    for (const source of ESCAPE_SOURCES)
      if (records[source].length) row.bySource[source] += 1;
  };
  const bump = (
    map: Map<string, Row>,
    key: string,
    records: EscapeRecords | undefined,
  ) => {
    const row = map.get(key) ?? emptyRow();
    tally(row, records);
    map.set(key, row);
  };
  for (const pull of pulls) {
    const tier = String(pull.tier ?? 'none');
    const week = weekOf(pull.day);
    bump(tiers, tier, pull.records);
    bump(weeks, week, pull.records);
    bump(both, `${week}\t${tier}`, pull.records);
    tally(total, pull.records);
  }

  const lines = [
    '# Escapes per landed pull request',
    '',
    `Product pull requests that landed from ${start} to ${end} (UTC): ${total.landed}, of which ${total.escaped} escaped (${per100(total)} per 100).`,
    '',
    '## By review tier',
    '',
    ...head('Review tier'),
  ];
  for (const key of ['3', '2', '1', 'none'] as const) {
    const row = tiers.get(key);
    if (row) lines.push(`| ${TIER_LABEL[key]} | ${cells(row)} |`);
  }
  lines.push('', '## By landing week', '', ...head('Week of (Monday, UTC)'));
  for (const [week, row] of [...weeks].sort(([a], [b]) => a.localeCompare(b)))
    lines.push(`| ${week} | ${cells(row)} |`);
  lines.push(
    '',
    '## By landing week and review tier',
    '',
    ...head('Week and tier'),
  );
  for (const [key, row] of [...both].sort(([a], [b]) => {
    const [aw = '', at = ''] = a.split('\t');
    const [bw = '', bt = ''] = b.split('\t');
    const order = (tier: string) => (tier === 'none' ? 0 : Number(tier));
    return aw.localeCompare(bw) || order(bt) - order(at);
  })) {
    const [week = '', tier = ''] = key.split('\t');
    lines.push(
      `| ${week} ${TIER_LABEL[tier as keyof typeof TIER_LABEL]} | ${cells(row)} |`,
    );
  }

  const escaped = pulls.filter((pull) => pull.records);
  lines.push('', '## Escaped pull requests', '');
  if (!escaped.length) lines.push('None in this window.');
  for (const { number, tier, records } of escaped) {
    if (!records) continue;
    const named = ESCAPE_SOURCES.filter((source) => records[source].length)
      .map((source) => `${source} ${records[source].join(', ')}`)
      .join('; ');
    lines.push(
      `- #${number} (${TIER_LABEL[String(tier ?? 'none') as keyof typeof TIER_LABEL]}): ${named}`,
    );
  }
  lines.push(
    '',
    'An escape is a landed pull request named by at least one record, counted once however many name it.',
    'Issue: an issue body with a `Caused by: #N` line (an issue closed as not planned or as a duplicate does not count). Revert: a landed pull request whose body says `Reverts owner/repo#N`. Safety net: an attribution of a red main full run to the landing.',
    'A pull request counts in the week it landed, so the latest weeks are still collecting escapes.',
    'Landed pull requests are counted as `crewmill cost reviews` counts them. Tiers are the highest the tier collector recorded; a pull request that landed before it ran has none.',
  );
  return lines.join('\n') + '\n';
}

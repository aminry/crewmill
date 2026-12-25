// Derived priority for open product pull requests (issue 505, items 7 and 8).
// The project's queue priority label (`labels.queuePriority`, the label its
// Mergify `priority_rules` match) moves a pull request ahead in the merge
// queue, and the factory reads it with train-priority for the review start
// order, auto-queue's order and the seat hand-off deadlines
// (priority-labels.ts). A person sets it by hand; this pass also sets it where
// the priority follows from facts the collector already holds, and takes off
// only the labels it set itself once that priority ends:
//
// 1. release-critical: the pull request, or an open issue it links, carries
//    the release-critical label;
// 2. main-red: the pull request, or an open issue it links, carries
//    `main-red` (main health labels a failing test's issue);
// 3. train-priority: the pull request carries the train-priority label (the
//    lead's, or a main-revert.ts revert's). An issue's train-priority label
//    alone does not count: main health, drift and flake routing add it to
//    many issues, and priority that covers everything orders nothing;
// 4. unblocker: one hop only, a pull request whose number, or whose linked
//    issue, an issue linked by a release-critical or main-red pull request
//    declares on its `Depends on:` line (lead fold-in 4 on issue 505).
//
// A label this pass set that a person takes off is not set again on that pull
// request until its priority ends and starts again. More than PRIORITY_CAP
// priority pull requests at once are raised for the lead. A project that
// declares no queue priority label gets no derived label.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escalate } from './escalate.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import type { Paths } from './log.ts';
import { MAIN_RED_LABEL } from './main-health.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { PRODUCT } from './project.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

/** More priority pull requests than this at once go to the lead. */
export const PRIORITY_CAP = 5;
export const CAP_KEY = 'priority-cap';
const FILE = 'pr-priority.json';
const DONE = new Set(['landed', 'closed']);
const NUMBER = /^[1-9]\d{0,6}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const WHY =
  /^(release-critical|main-red|train-priority|unblocks #[1-9]\d{0,6})$/;

/** Why a pull request is priority, most urgent first. */
export type Why =
  'release-critical' | 'main-red' | 'train-priority' | `unblocks #${string}`;

interface Row {
  at: string;
  why: string;
}

interface Record_ {
  /** The pull requests this pass labelled: when, and why. */
  added: Record<string, Row>;
  /**
   * The pull requests whose label POST reported a failure, which GitHub may
   * still have applied (a timeout, a dropped connection): the next pass takes
   * the label as this pass's own if it is there, else posts it again.
   */
  pending: Record<string, Row>;
  /** The pull requests whose label a person took off after this pass set it. */
  declined: Record<string, string>;
}

export interface PriorityDeps {
  paths: Paths;
  state: FactoryState;
  run: Runner;
  now: Date;
  out: (line: string) => void;
  /** Dry mode prints what it would do and writes nothing. */
  dry?: boolean;
  /** The label to set (default: the project's `labels.queuePriority`); null sets none. */
  label?: string | null;
}

function readRecord(paths: Paths): Record_ {
  try {
    const value = JSON.parse(
      readFileSync(join(paths.root, FILE), 'utf8'),
    ) as Partial<Record_>;
    const rows = (rows: unknown) =>
      Object.entries(
        rows && typeof rows === 'object' && !Array.isArray(rows) ? rows : {},
      ).filter(([pr]) => NUMBER.test(pr));
    const labelled = (table: unknown) =>
      Object.fromEntries(
        rows(table).filter(
          ([, row]) =>
            row &&
            typeof row === 'object' &&
            typeof (row as { at?: unknown }).at === 'string' &&
            TIME.test((row as { at: string }).at) &&
            typeof (row as { why?: unknown }).why === 'string' &&
            WHY.test((row as { why: string }).why),
        ),
      ) as Record<string, Row>;
    return {
      added: labelled(value.added),
      pending: labelled(value.pending),
      declined: Object.fromEntries(
        rows(value.declined).filter(
          ([, at]) => typeof at === 'string' && TIME.test(at),
        ),
      ) as Record_['declined'],
    };
  } catch {
    // A missing or damaged file loses only the record of which labels this
    // pass set: it then never takes off a label it cannot prove it set.
    return { added: {}, pending: {}, declined: {} };
  }
}

const url = (number: string) =>
  `https://github.com/${PRODUCT.repo}/pull/${number}`;

const labelsOf = (subject: SubjectState | undefined) =>
  Array.isArray(subject?.fields.labels)
    ? subject.fields.labels.filter(
        (label): label is string => typeof label === 'string',
      )
    : [];

const numbers = (list: unknown) =>
  Array.isArray(list)
    ? list.flatMap((one) => {
        const id = String(one).replace(/^issue:/, '');
        return NUMBER.test(id) ? [id] : [];
      })
    : [];

/** The issues a pull request links: its ref lines, its branch and its closing keywords. */
function linkedIssues(pr: SubjectState): string[] {
  const refs = Array.isArray(pr.fields.refs)
    ? pr.fields.refs.filter(
        (ref) => typeof ref === 'string' && ref.startsWith('issue:'),
      )
    : [];
  return [
    ...new Set([
      ...numbers(refs),
      ...numbers(pr.fields.fixedIssues),
      ...numbers(pr.fields.closes),
    ]),
  ].sort((a, b) => Number(a) - Number(b));
}

/** An open product pull request this pass may label. */
function inScope(pr: SubjectState) {
  return (
    pr.kind === 'pr' &&
    !DONE.has(pr.state ?? '') &&
    NUMBER.test(pr.id) &&
    pr.fields.foreign_head !== true &&
    !(
      typeof pr.fields.branch === 'string' &&
      productQueueEngine().isDraft({ branch: pr.fields.branch })
    )
  );
}

const openIssue = (state: FactoryState, id: string) => {
  const issue = state.subjects[`issue:${id}`];
  return issue?.kind === 'issue' && issue.state !== 'closed' ? issue : null;
};

/** The priority a pull request has from its own labels and its linked open issues. */
function directWhy(state: FactoryState, pr: SubjectState): Why | null {
  const issues = linkedIssues(pr)
    .map((id) => openIssue(state, id))
    .filter((issue): issue is SubjectState => issue !== null);
  if (
    labelsOf(pr).includes(PRODUCT.labels.releaseCritical) ||
    issues.some((issue) => issue.fields.release_critical === true)
  )
    return 'release-critical';
  if (
    labelsOf(pr).includes(MAIN_RED_LABEL) ||
    issues.some((issue) => issue.fields.main_red === true)
  )
    return 'main-red';
  if (labelsOf(pr).includes(PRODUCT.labels.trainPriority))
    return 'train-priority';
  return null;
}

/** The issue numbers and pull request numbers an issue's `Depends on:` line names. */
function dependenciesOf(state: FactoryState, issue: SubjectState): string[] {
  const named = numbers(issue.fields.issue_dependencies);
  const plans = Array.isArray(issue.fields.depends_on)
    ? issue.fields.depends_on.filter(
        (plan): plan is string => typeof plan === 'string',
      )
    : [];
  if (plans.length)
    for (const other of Object.values(state.subjects))
      if (
        other.kind === 'issue' &&
        typeof other.fields.plan_id === 'string' &&
        plans.includes(other.fields.plan_id) &&
        NUMBER.test(other.id)
      )
        named.push(other.id);
  return [...new Set(named)];
}

/**
 * Why each open product pull request is priority, by number: its own labels
 * and linked issues first, then one hop of `Depends on:` from the issues a
 * release-critical or main-red pull request links.
 */
export function derivedPriority(state: FactoryState): Map<string, Why> {
  const pulls = Object.values(state.subjects).filter(inScope);
  const why = new Map<string, Why>();
  for (const pr of pulls) {
    const direct = directWhy(state, pr);
    if (direct) why.set(pr.id, direct);
  }
  const byIssue = new Map<string, string[]>();
  for (const pr of pulls)
    for (const issue of linkedIssues(pr))
      byIssue.set(issue, [...(byIssue.get(issue) ?? []), pr.id]);
  for (const source of pulls) {
    const reason = why.get(source.id);
    if (reason !== 'release-critical' && reason !== 'main-red') continue;
    for (const id of linkedIssues(source)) {
      const issue = openIssue(state, id);
      if (!issue) continue;
      for (const needed of dependenciesOf(state, issue)) {
        const targets = [
          ...(pulls.some((pr) => pr.id === needed) ? [needed] : []),
          ...(byIssue.get(needed) ?? []),
        ];
        for (const target of targets)
          if (target !== source.id && !why.has(target))
            why.set(target, `unblocks #${source.id}`);
      }
    }
  }
  return why;
}

/** The labels on a pull request as GitHub has them now, or null. */
function freshLabels(run: Runner, pr: string): string[] | null {
  try {
    const read = json<{ name?: unknown }[]>(run, 'gh', [
      'api',
      `repos/${PRODUCT.repo}/issues/${pr}/labels`,
    ]);
    return Array.isArray(read)
      ? read.flatMap(({ name }) => (typeof name === 'string' ? [name] : []))
      : null;
  } catch {
    return null;
  }
}

/**
 * One pass: set the project's queue priority label where priority is
 * derived, take off a label this pass set once its priority ended, and raise
 * more than PRIORITY_CAP priority pull requests for the lead. Returns false
 * when a GitHub write or read failed, for the next pass to retry.
 */
export function prPriority(deps: PriorityDeps): boolean {
  const { paths, state, run, now, out } = deps;
  const label =
    deps.label === undefined ? PRODUCT.labels.queuePriority : deps.label;
  if (!label) return true;
  // A label the pass also derives priority from would feed itself and never
  // come off; project validation refuses one (project-file.ts).
  if (
    [
      PRODUCT.labels.trainPriority,
      PRODUCT.labels.releaseCritical,
      MAIN_RED_LABEL,
    ].includes(label)
  ) {
    out(`pr-priority: ${label} is also a priority source; setting nothing`);
    return true;
  }
  const record = readRecord(paths);
  const before = JSON.stringify(record);
  const at = now.toISOString();
  let ok = true;
  const derived = derivedPriority(state);
  const open = new Map(
    Object.values(state.subjects)
      .filter(inScope)
      .map((pr) => [pr.id, pr]),
  );

  // Rows of pull requests that landed, closed or left the collected state.
  for (const table of [record.added, record.pending, record.declined])
    for (const pr of Object.keys(table)) if (!open.has(pr)) delete table[pr];

  const write = (method: 'POST' | 'DELETE', pr: string) => {
    const args =
      method === 'POST'
        ? [
            'api',
            '--method',
            'POST',
            `repos/${PRODUCT.repo}/issues/${pr}/labels`,
            '-f',
            `labels[]=${label}`,
          ]
        : [
            'api',
            '--method',
            'DELETE',
            `repos/${PRODUCT.repo}/issues/${pr}/labels/${encodeURIComponent(label)}`,
          ];
    const answer = run('gh', args);
    // A label someone already took off is gone either way.
    return (
      answer.code === 0 ||
      (method === 'DELETE' && answer.stderr.includes('HTTP 404'))
    );
  };

  for (const [pr, subject] of open) {
    const has = labelsOf(subject).includes(label);
    const why = derived.get(pr);
    const pending = record.pending[pr];
    if (pending && !deps.dry) {
      delete record.pending[pr];
      // The failed POST was applied after all: the label is this pass's own.
      if (has) record.added[pr] = pending;
    }
    const ours = record.added[pr];
    if (why) {
      if (has) {
        if (ours) ours.why = why;
        continue;
      }
      if (record.declined[pr]) continue;
      if (ours) {
        // This pass set it and the collector no longer sees it: a person
        // took it off, unless the collected labels are older than the write.
        if (deps.dry) {
          out(
            `DRY: would read the labels of ${url(pr)}: ${label} it set is not collected`,
          );
          continue;
        }
        const fresh = freshLabels(run, pr);
        if (fresh === null) {
          ok = false;
          continue;
        }
        if (fresh.includes(label)) continue;
        delete record.added[pr];
        record.declined[pr] = at;
        out(
          `pr-priority: ${url(pr)} is ${why} but ${label} was taken off; not setting it again`,
        );
        continue;
      }
      if (deps.dry) {
        out(`DRY: would label ${url(pr)} ${label} (${why})`);
        continue;
      }
      if (!write('POST', pr)) {
        out(`pr-priority: could not label ${url(pr)} ${label}; will retry`);
        record.pending[pr] = { at, why };
        ok = false;
        continue;
      }
      record.added[pr] = { at, why };
      out(`pr-priority: labelled ${url(pr)} ${label} (${why})`);
      continue;
    }
    delete record.declined[pr];
    if (!ours) continue;
    if (!has) {
      delete record.added[pr];
      continue;
    }
    if (deps.dry) {
      out(`DRY: would take ${label} off ${url(pr)}: no longer priority`);
      continue;
    }
    if (!write('DELETE', pr)) {
      out(`pr-priority: could not take ${label} off ${url(pr)}; will retry`);
      ok = false;
      continue;
    }
    delete record.added[pr];
    out(`pr-priority: took ${label} off ${url(pr)}: no longer priority`);
  }

  // Priority now: derived and not declined, or labelled by anyone.
  const priority = [...open]
    .flatMap(([pr, subject]) => {
      const why = derived.get(pr);
      if (why && !record.declined[pr]) return [{ pr, why: String(why) }];
      return labelsOf(subject).includes(label) ? [{ pr, why: 'labelled' }] : [];
    })
    .sort((a, b) => Number(a.pr) - Number(b.pr));
  if (priority.length > PRIORITY_CAP) {
    const cause = {
      what: `${priority.length} pull requests are priority at once (more than ${PRIORITY_CAP})`,
      evidence: priority.map(({ pr, why }) => `#${pr} ${why}`).join(', '),
      tried: `the factory sets ${label} only where it derives priority`,
      decide: `which stay priority: take ${label} off the rest (the factory does not set it again), or the label off their issues`,
    };
    if (deps.dry)
      out(`DRY: would escalate ${CAP_KEY}: ${cause.what}: ${cause.evidence}`);
    else if (!escalate(paths, CAP_KEY, cause, now)) ok = false;
  }

  if (!deps.dry && JSON.stringify(record) !== before)
    writePrivate(join(paths.root, FILE), JSON.stringify(record));
  return ok;
}

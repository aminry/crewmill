import { allItems, type Item } from './task-store/github.ts';
import { statSync } from 'node:fs';
import { current, record } from './state.ts';
import { readTail, type Paths } from './log.ts';
import { PRODUCT_REPO } from './project.ts';
import { json, type Runner } from './runner.ts';
import { eventProblem, stamp, type FactoryEvent } from './schema.ts';
import { linkedIssue } from './issue-decisions.ts';

/** Leave pre-upgrade cursors alone until a dated move supersedes them. */
export function expired(file: string, cut?: string) {
  if (!cut) return false;
  try {
    return statSync(file).mtimeMs <= Date.parse(cut);
  } catch {
    return true;
  }
}

type Identity = { id: number; slug: string };

export function identity(run: Runner, slug: string): Identity {
  const { id } = json<{ id: number }>(run, 'gh', ['api', 'repos/' + slug]);
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error('Cannot verify repository ID for ' + slug);
  return { id, slug };
}

function* numbered(paths: Paths) {
  for (const { text } of readTail(paths, 0).lines) {
    try {
      const event: FactoryEvent = JSON.parse(text);
      if (eventProblem(event, true)) continue;
      const id =
        /^(?:issue|pr):(\d+)$/.exec(event.subject)?.[1] ??
        (event.op === 'ask' ? linkedIssue(event.links) : null);
      if (id) yield { number: Number(id), ts: event.ts };
    } catch {
      // Doctor reports malformed lines separately.
    }
  }
}

export function infer(paths: Paths, items: Map<number, Item>) {
  let first = Infinity;
  let highest = 0;
  for (const item of items.values()) {
    highest = Math.max(highest, item.number);
    first = Math.min(first, Date.parse(item.created_at));
  }
  let cut: string | undefined;
  let beyond = false;
  for (const { number, ts } of numbered(paths)) {
    const item = items.get(number);
    if (number > highest) beyond = true;
    if (
      item &&
      Date.parse(ts) + 180000 < Date.parse(item.created_at) &&
      (!cut || ts > cut)
    )
      cut = ts;
  }
  if (cut ? first <= Date.parse(cut) : beyond)
    throw new Error(
      'Possible repository move. Preview the last old event time with crewmill doctor --repository-boundary ' +
        (cut ?? 'YYYY-MM-DDTHH:MM:SSZ') +
        ' and add --confirm as lead to apply it.',
    );
  return cut;
}

export function requireVerifiedRepository(paths: Paths, slug = PRODUCT_REPO) {
  const state = current(paths);
  if (state.boundary?.slug !== slug)
    throw new Error('Dispatch paused until crewmill collect verifies ' + slug);
}

export function ensureRepository(
  paths: Paths,
  run: Runner,
  slug = PRODUCT_REPO,
  now = new Date(),
  manual?: string,
) {
  const state = current(paths);
  const prior = state.boundary;
  if (!manual && prior?.slug === slug) return;
  if (manual) preview(paths, manual);
  const repo = identity(run, slug);
  let cut = manual;
  if (!manual) {
    if (!prior) cut = infer(paths, allItems(run, slug));
    else if (prior.id !== repo.id) cut = stamp(now);
  }
  const result = record(
    paths,
    (live) => {
      if (live.log_lines !== state.log_lines)
        return { refuse: 'Log changed during repository check. Retry.' };
      return {
        by: 'collector:repository',
        op: 'repository',
        subject: 'collector:repository',
        fields: { ...repo, ...(cut ? { cut } : {}) },
      };
    },
    { now: () => now },
  );
  if (!result.written) throw new Error(result.reason);
}

export function preview(paths: Paths, cut: string) {
  const state = current(paths);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(cut) ||
    !Number.isFinite(Date.parse(cut)) ||
    cut > stamp() ||
    (state.boundary?.cut && cut <= state.boundary.cut)
  )
    throw new Error(
      'Use a UTC second after the last cut and no later than now.',
    );
  const held = new Set<string>();
  let count = 0;
  for (const { ts } of numbered(paths))
    if (ts <= cut && (!state.boundary?.cut || ts > state.boundary.cut)) count++;
  const lines = [count + ' numbered events would move to history.'];
  for (const [key, row] of Object.entries(state.subjects)) {
    if (row.state !== 'open') continue;
    if (row.kind === 'issue' && row.fields.blocked_label && row.updated <= cut)
      held.add(key);
    if (
      row.kind === 'issue' &&
      row.fields.claimed_by &&
      String(row.fields.claimed_at ?? row.updated) <= cut
    )
      lines.push(key + ' claimed by ' + String(row.fields.claimed_by));
    if (
      row.kind === 'ask' &&
      row.askIssue &&
      !row.foreignDecision &&
      row.since &&
      row.since <= cut
    )
      lines.push(key + ' holds issue:' + row.askIssue);
  }
  for (const key of held) lines.push(key + ' blocked');
  return lines;
}

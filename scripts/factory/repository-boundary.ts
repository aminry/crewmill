import { join } from 'node:path';
import { writePrivate } from './seat-state.ts';
import { leadOrOwner } from './lead-check.ts';
import { allItems, type Item } from './task-store/github.ts';
import { existsSync, statSync } from 'node:fs';
import { isOwnerHandoff } from './fold.ts';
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
  let lastBefore: string | undefined;
  for (const { number, ts } of numbered(paths)) {
    const item = items.get(number);
    if (Date.parse(ts) + 180000 < first && (!lastBefore || ts > lastBefore))
      lastBefore = ts;
    if (number > highest) beyond = true;
    if (
      item &&
      Date.parse(ts) + 180000 < Date.parse(item.created_at) &&
      (!cut || ts > cut)
    )
      cut = ts;
  }
  if (cut ? first <= Date.parse(cut) : beyond)
    throw new SuspectedMove(
      'Possible repository move. Preview the last old event time with crewmill doctor --repository-boundary ' +
        (cut ?? 'YYYY-MM-DDTHH:MM:SSZ') +
        '. If the repository never moved, run crewmill doctor --repository-boundary unmoved. Add --confirm to apply the preview.',
    );
  // A reused number proves the move. Higher numbers can prove when
  // activity stopped only after that independent proof.
  return cut ? lastBefore : undefined;
}

class SuspectedMove extends Error {}

export function collectRepository(
  paths: Paths,
  run: Runner,
  notice: (message: string) => boolean,
  slug = PRODUCT_REPO,
) {
  try {
    ensureRepository(paths, run, slug);
  } catch (error) {
    // The upgrade must leave an ambiguous installation fully operational.
    // A recorded slug mismatch, in contrast, requires verification.
    requireVerifiedRepository(paths, slug);
    if (error instanceof SuspectedMove) {
      const file = join(paths.root, 'repository-move-notified');
      try {
        if (!existsSync(file) && notice(error.message))
          writePrivate(file, 'sent\n');
      } catch {
        // An unavailable lead cannot stop the collection pass. Doctor retains the finding.
      }
    }
  }
}

export function requireVerifiedRepository(paths: Paths, slug = PRODUCT_REPO) {
  const state = current(paths);
  if (state.boundary && state.boundary.slug !== slug)
    throw new Error('Dispatch paused until crewmill collect verifies ' + slug);
}

export function ensureRepository(
  paths: Paths,
  run: Runner,
  slug = PRODUCT_REPO,
  now?: Date,
  manual?: string,
  author?: 'lead' | 'owner',
) {
  const state = current(paths);
  const prior = state.boundary;
  if (!manual && prior?.slug === slug) return;
  if (manual) preview(paths, manual);
  const repo = identity(run, slug);
  const listing = !manual && !prior ? allItems(run, slug) : undefined;
  const observed = now ?? new Date();
  const result = record(
    paths,
    (live) => {
      if (manual && live.log_lines !== state.log_lines)
        return { refuse: 'Log changed during preview. Retry.' };
      if (
        live.boundary?.line !== prior?.line ||
        live.boundary?.slug !== prior?.slug ||
        live.boundary?.id !== prior?.id
      )
        return { refuse: 'Repository changed during check. Retry.' };
      let cut: string | undefined;
      if (manual) cut = manual === 'unmoved' ? undefined : manual;
      else if (listing) cut = infer(paths, listing);
      else if (prior?.id !== repo.id) cut = stamp(observed);
      return {
        by: 'collector:repository',
        op: 'repository',
        subject: 'collector:repository',
        fields: {
          ...repo,
          ...(cut ? { cut } : {}),
          ...(author ? { author } : {}),
        },
      };
    },
    { now: () => observed },
  );
  if (!result.written) throw new Error(result.reason);
}

export function boundaryCommand(
  paths: Paths,
  run: Runner,
  args: string[],
  env: NodeJS.ProcessEnv,
  lead: () => string | undefined,
  out: (line: string) => void,
) {
  if (!leadOrOwner(env, lead))
    throw new Error(
      'Only the current lead or owner shell may set a repository boundary.',
    );
  const [answer, flag] = args;
  if (!answer || args.length > 2 || (args.length === 2 && flag !== '--confirm'))
    return 2;
  for (const line of preview(paths, answer)) out(line);
  if (flag === '--confirm')
    ensureRepository(
      paths,
      run,
      undefined,
      new Date(),
      answer,
      env.FACTORY_AGENT_ROLE === 'lead' ? 'lead' : 'owner',
    );
  return 0;
}

export function preview(paths: Paths, cut: string) {
  const state = current(paths);
  if (cut === 'unmoved') {
    if (state.boundary)
      throw new Error('Use unmoved only on first installation verification.');
    return [
      'Keep every numbered event, hold and claim active. Record repository identity without a time.',
    ];
  }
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
    if (
      row.kind === 'issue' &&
      isOwnerHandoff(row.fields.desk_handoff) &&
      String(row.fields.desk_handoff_since ?? row.updated) <= cut
    )
      lines.push(key + ' held for owner');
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

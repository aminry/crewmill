// The history collector: what landed and what is done, from the records that
// keep it, so the owner's view never reads "nothing landed" or "0 done" just
// because the other collectors started after the fact (G5 and Design on #1428).
// - Landings and their members, from main's first-parent squash commits (see
//   landings.ts), read from the local clone with no GitHub call; each pass sees
//   new landings too.
// - Done plan tasks, from their GitHub issues: a task's issue (titled with its
//   ID) closed as completed. Paginated REST (`gh api`) at most every 30 minutes
//   (zero GraphQL cost, issue 1650).
import { PRODUCT } from '../project.ts';
import { PLAN_ID } from '../project.ts';
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Collector, Context, Observation } from '../collect.ts';
import { landingsOf } from '../landings.ts';
import { REPO } from '../mergify-landed.ts';
import { json, type Runner } from '../runner.ts';
import { stamp } from '../schema.ts';

/** How far back the train history goes on each pass. */
export const HISTORY_DAYS = 30;
const ISSUES_EVERY_MS = 30 * 60_000;
const MAX_PAGES = 20;

interface ClosedIssue {
  number: number;
  title: string;
  closedAt: string;
  stateReason: string;
}

interface RestClosedIssue {
  number: number;
  title: string;
  closed_at?: string | null;
  state_reason?: string | null;
  pull_request?: unknown;
}

/**
 * Read closed `type:task` non-PR issues via GitHub REST (zero GraphQL cost,
 * issue 1650). Fails closed if the list exceeds MAX_PAGES so a truncated page
 * never reopens completed tasks.
 */
export function closedTaskIssues(run: Runner): ClosedIssue[] {
  const byNumber = new Map<number, ClosedIssue>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = json<RestClosedIssue[]>(run, 'gh', [
      'api',
      `repos/${REPO}/issues?state=closed&labels=type%3Atask&sort=created&direction=asc&per_page=100&page=${page}`,
    ]);
    for (const item of listed) {
      if (item.pull_request !== undefined || !item.closed_at) continue;
      byNumber.set(item.number, {
        number: item.number,
        title: item.title,
        closedAt: item.closed_at,
        stateReason: (item.state_reason ?? '').toUpperCase(),
      });
    }
    if (listed.length < 100) return [...byNumber.values()];
  }
  throw new Error(`closed task issues did not fit in ${MAX_PAGES} REST pages`);
}

/** Plan tasks whose issue was closed as completed, with when. */
export function doneTasks(issues: ClosedIssue[]) {
  const done = new Map<string, { issue: number; at: string }>();
  for (const issue of issues) {
    const id = PLAN_ID.title.exec(issue.title)?.[1];
    if (!id || issue.stateReason !== 'COMPLETED') continue;
    const at = stamp(new Date(issue.closedAt));
    const before = done.get(id);
    if (!before || at > before.at) done.set(id, { issue: issue.number, at });
  }
  return done;
}

const cachePath = (context: Context) =>
  join(context.paths.root, 'history-cache.json');

export const history: Collector = {
  name: 'history',
  collect(context) {
    const { run, now } = context;
    const observations: Observation[] = [];

    const since = new Date(
      now.getTime() - HISTORY_DAYS * 86_400_000,
    ).toISOString();
    const log = run('git', [
      'log',
      '--first-parent',
      '--format=%H%x09%ct%x09%s',
      `--since=${since}`,
      '--end-of-options',
      `origin/${PRODUCT.base}`,
    ]);
    if (log.code !== 0)
      throw new Error(`git log of origin/${PRODUCT.base} failed`);
    for (const train of landingsOf(log.stdout)) {
      observations.push({
        subject: `train:${train.train}`,
        title: train.title,
        state: 'landed',
        sha: train.sha,
        fields: { members: train.members, landed_at: train.at },
        links: [`commit:${train.sha}`],
      });
      for (const member of train.members)
        observations.push({
          subject: `pr:${member}`,
          state: 'landed',
          fields: {
            // A pull request's own landing is no train it rode; the queue
            // draft that showed it as riding is gone with this.
            train: train.train.startsWith('pr-') ? null : train.train,
            merged: true,
            landed_at: train.at,
          },
        });
    }

    // The head of main, and the trains not in production yet (Design on
    // #1428: "Main = main's head + what is not in production").
    const trains = landingsOf(log.stdout);
    const head = run('git', ['rev-parse', `origin/${PRODUCT.base}`]);
    const headAt = run('git', [
      'log',
      '-1',
      '--format=%ct',
      '--end-of-options',
      `origin/${PRODUCT.base}`,
    ]);
    if (
      head.code === 0 &&
      headAt.code === 0 &&
      /^\d+$/.test(headAt.stdout.trim())
    ) {
      const sha = head.stdout.trim();
      const fields: Record<string, unknown> = {
        at: stamp(new Date(Number(headAt.stdout.trim()) * 1000)),
        // The train that is main's head, or else the latest to have landed.
        train:
          (trains.find((train) => train.sha === sha) ?? trains.at(-1))?.train ??
          null,
      };
      const production = context.state.production?.sha;
      if (production && /^[0-9a-f]{40}$/.test(production)) {
        const since = run('git', [
          'log',
          '--first-parent',
          '--format=%H%x09%ct%x09%s',
          `${production}..origin/${PRODUCT.base}`,
        ]);
        // A production build this clone does not have is left out, not guessed.
        if (since.code === 0)
          fields.unreleased = landingsOf(since.stdout).map(
            (train) => train.train,
          );
      }
      observations.push({ subject: 'ref:main', title: 'Main', sha, fields });
    }

    // Done tasks: at most every 30 minutes, from the issues' closing.
    let cache: {
      at?: string;
      done?: Record<string, { issue: number; at: string }>;
    } = {};
    try {
      cache = JSON.parse(
        readFileSync(cachePath(context), 'utf8'),
      ) as typeof cache;
    } catch {
      // First pass.
    }
    if (!cache.at || now.getTime() - Date.parse(cache.at) >= ISSUES_EVERY_MS) {
      const issues = closedTaskIssues(run);
      cache = {
        at: now.toISOString(),
        done: Object.fromEntries(doneTasks(issues)),
      };
      const temp = `${cachePath(context)}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, cachePath(context));
    }
    // A task whose issue was reopened is not done any more (G5 on #1440): only
    // tasks this collector marked done (it set their issue) go back.
    for (const subject of Object.values(context.state.subjects))
      if (
        subject.kind === 'task' &&
        subject.state === 'done' &&
        typeof subject.fields.issue === 'number' &&
        !(subject.id in (cache.done ?? {}))
      )
        observations.push({
          subject: `task:${subject.id}`,
          state: 'next',
          fields: { done_at: null, issue: null },
        });
    for (const [id, { issue, at }] of Object.entries(cache.done ?? {})) {
      const task = context.state.subjects[`task:${id}`];
      // Its landing was reverted: a closed issue does not make it done.
      if (task?.fields.reverted) continue;
      // An issue closed after the work landed (close-tasks) keeps the earlier
      // date, or every old task would read as done today.
      const earlier = task?.state === 'done' ? task.fields.done_at : undefined;
      observations.push({
        subject: `task:${id}`,
        state: 'done',
        fields: {
          done_at: typeof earlier === 'string' && earlier < at ? earlier : at,
          issue,
        },
        links: [`issue:${issue}`],
      });
    }
    return { observations };
  },
};

/**
 * The server's one reader of the factory's files. It loads `state.json`, takes
 * the last events up to the snapshot's `log_offset`, and reads on from there,
 * so the views never miss or repeat an event (step1-design.md section 9,
 * items 6 and 7). Browsers receive the views' data (`views.ts`), never the
 * log itself.
 */
import {
  readAnalyticsSummaryWithCursor,
  type AnalyticsSummary,
} from './analytics.ts';
import { createHash } from 'node:crypto';
import { reviewArchiveFiles } from '../../review-archive.ts';
import { taskSnapshot } from './tasks.ts';
import {
  readTaskRows,
  MAX_DAYS,
  type TaskRow,
} from '../../task-cost-report.ts';
import type { FactoryState as Fold } from '../../fold.ts';
import { factoryPaths } from '../../log.ts';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readCollectSchedule } from '../../collect-schedule.ts';
import { buildModel, showsInLog, type Model } from './model.ts';
import { logIdOf, readLog, sameLog, tailLog } from './log.ts';
import { buildViews, type Snapshot, type TruthReport } from './views.ts';
import type { ViewData } from '../ui/data.ts';

/** The views' data for both listeners; `http.ts` adds what differs. */
export type Views = Omit<ViewData, 'version' | 'interactive' | 'projects'>;
import type { Clock } from './format.ts';
import type { FactoryState, LoggedEvent } from './types.ts';

/** How many events the Log tab keeps. */
export const RECENT_EVENTS = 100;

export interface StoreOptions {
  statePath: string;
  logPath: string;
  timeZone: string;
  /** Product repository slug (`owner/repo`) for clickable links in multi-project mode. */
  repository?: string;
  /** Configured tailnet HTTPS origin for local-page passkey links (never request Host). */
  tailnetOrigin?: string;
  /** Project id in multi-project mode, for tailnet deep-links. */
  project?: string;
  now?: () => number;
  /** The truth check's report, shown on the Inbox. */
  truthPath?: string;
}

function readSnapshot(path: string): Snapshot {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { status: 'empty' };
    return {
      status: 'error',
      message: `state.json can’t be opened (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { status: 'error', message: 'state.json isn’t valid JSON' };
  }
  const state = value as FactoryState | null;
  if (typeof state !== 'object' || state === null || Array.isArray(state))
    return { status: 'error', message: 'state.json isn’t an object' };
  if (state.v !== 1)
    return {
      status: 'error',
      message: `state.json is version ${String(state.v)}, and this page reads version 1`,
    };
  return { status: 'ok', state };
}

/** A cheap fingerprint of a file, to skip unchanged reads. */
function stamp(path: string) {
  try {
    const stat = statSync(path);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'none';
  }
}

const digestOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * Checks whether an append-only growth of `events.jsonl` past the last
 * complete line (`prevEnd`) contains no analytics-relevant keys (`"claimed_at"`
 * or `"ciChecks"`), allowing the cached summary to stay valid without
 * re-reading the entire event log. Advances `end` only past complete `\n`-ended
 * lines so a half-written line is re-scanned in full once its newline arrives.
 */
function logAppendSkipsAnalytics(
  path: string,
  prevId: string,
  prevEnd: number,
): { skip: boolean; end: number } {
  try {
    const stat = statSync(path);
    if (logIdOf(stat.ino) !== prevId || stat.size < prevEnd)
      return { skip: false, end: 0 };
    if (stat.size === prevEnd) return { skip: true, end: prevEnd };
    const length = stat.size - prevEnd;
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const read = readSync(
          fd,
          buf,
          offset,
          length - offset,
          prevEnd + offset,
        );
        if (read <= 0) break;
        offset += read;
      }
      const lastNewline = buf.subarray(0, offset).lastIndexOf(0x0a);
      if (lastNewline === -1) return { skip: true, end: prevEnd };
      const text = buf.subarray(0, lastNewline + 1).toString('utf8');
      if (text.includes('"claimed_at"') || text.includes('"ciChecks"'))
        return { skip: false, end: 0 };
      return { skip: true, end: prevEnd + lastNewline + 1 };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { skip: false, end: 0 };
  }
}

export class Store {
  readonly options: StoreOptions;
  private analytics?: AnalyticsSummary;
  private analyticsLogId: string | null = null;
  private analyticsLogEnd = 0;
  private costs?: TaskRow[];
  private costStamp = '';
  snapshot: Snapshot = { status: 'empty' };
  events: LoggedEvent[] = [];
  model: Model | null = null;
  views: Views | null = null;
  /** Compact digest of `views.analytics` for cross-project diffing without re-stringifying. */
  analyticsDigest = '';
  /** Bumped whenever the views' data changes. */
  version = 0;
  private scheduleStamp = '';
  private stateStamp = '';
  private logStamp = '';
  private logId: string | null = null;
  private cursor = 0;
  private viewsJson = '';
  private truthStamp = '';
  truth: TruthReport | undefined;

  constructor(options: StoreOptions) {
    this.options = options;
  }

  /** A worker owns its render cache. Local errors must compare against
   * the newly published views, never an error from before recovery. */
  accept(
    update: Pick<Store, 'snapshot' | 'model' | 'views'> & {
      analyticsDigest?: string;
    },
  ) {
    this.snapshot = update.snapshot;
    this.model = update.model;
    const last = this.views?.tasks;
    const previous = this.views?.analytics;
    this.views = update.views;
    if (
      update.snapshot.status !== 'ok' &&
      last &&
      !this.views?.tasks &&
      this.views
    ) {
      this.views = { ...this.views, tasks: { ...last, stale: true } };
    }
    const keptPreviousAnalytics =
      update.snapshot.status !== 'ok' &&
      Boolean(previous) &&
      Boolean(this.views);
    if (keptPreviousAnalytics && previous && this.views)
      this.views = { ...this.views, analytics: { ...previous, stale: true } };
    this.analyticsDigest =
      !keptPreviousAnalytics && update.analyticsDigest !== undefined
        ? update.analyticsDigest
        : this.views?.analytics
          ? digestOf(this.views.analytics)
          : '';
    this.viewsJson = '';
    this.version += 1;
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private clock(): Clock {
    return { now: this.now(), timeZone: this.options.timeZone };
  }

  /** Takes the log's last events up to `end` and reads on to its end. */
  private retail(end: number) {
    const tail = tailLog(this.options.logPath, end, Infinity);
    this.logId = tail.logId;
    this.events = tail.events
      .filter((e) => showsInLog(e.event))
      .slice(-RECENT_EVENTS);
    this.cursor = tail.next;
    this.readOn();
  }

  private readOn() {
    for (;;) {
      const read = readLog(this.options.logPath, this.cursor, this.logId);
      if (read.reset) {
        // Rotated or truncated: start again from the end of the new log.
        let size: number;
        try {
          size = statSync(this.options.logPath).size;
        } catch {
          size = 0;
        }
        const tail = tailLog(this.options.logPath, size, Infinity);
        this.logId = tail.logId;
        this.events = tail.events
          .filter((e) => showsInLog(e.event))
          .slice(-RECENT_EVENTS);
        this.cursor = tail.next;
        return;
      }
      if (read.logId && !this.logId) this.logId = read.logId;
      if (!read.events.length) {
        this.cursor = read.next;
        return;
      }
      this.events = [
        ...this.events,
        ...read.events.filter((e) => showsInLog(e.event)),
      ].slice(-RECENT_EVENTS);
      this.cursor = read.next;
    }
  }

  /**
   * Re-reads what changed and re-renders. Returns true when the views
   * changed. Safe to call often: unchanged files are not read.
   */
  refresh(tick = this.views?.now !== this.now()): boolean {
    let changed = tick;
    const scheduleStamp = stamp(
      join(dirname(this.options.statePath), 'collect-schedule'),
    );
    if (scheduleStamp !== this.scheduleStamp) {
      this.scheduleStamp = scheduleStamp;
      changed = true;
    }
    const root = dirname(this.options.statePath);
    const files = ['task-costs.json', 'review-sessions.json'].map((name) =>
      join(root, name),
    );
    let costStamp = files.map(stamp).join(':');
    try {
      for (const file of reviewArchiveFiles(root))
        costStamp += ':' + file + ':' + stamp(file);
    } catch {
      // Directory access can fail while individual files are still readable.
      // Re-read the inputs when listing the history becomes possible again.
      costStamp += ':unreadable';
    }
    const stateStamp = stamp(this.options.statePath);
    if (costStamp !== this.costStamp || stateStamp !== this.stateStamp) {
      this.costStamp = costStamp;
      this.analytics = undefined;
      this.costs = undefined;
      changed = true;
    }
    if (stateStamp !== this.stateStamp) {
      changed = true;
      this.stateStamp = stateStamp;
      const before = this.snapshot;
      this.snapshot = readSnapshot(this.options.statePath);
      const state = this.snapshot.status === 'ok' ? this.snapshot.state : null;
      const beforeId = before.status === 'ok' ? before.state.log_id : undefined;
      // A first snapshot, or one on a different log, sets the Log's start.
      if (
        state &&
        (before.status !== 'ok' ||
          !sameLog(state.log_id, beforeId ?? null) ||
          !this.logId)
      )
        this.retail(state.log_offset ?? 0);
    }
    if (this.options.truthPath) {
      const truthStamp = stamp(this.options.truthPath);
      if (truthStamp !== this.truthStamp) {
        changed = true;
        this.truthStamp = truthStamp;
        try {
          const report = JSON.parse(
            readFileSync(this.options.truthPath, 'utf8'),
          ) as TruthReport;
          this.truth =
            Array.isArray(report.findings) && typeof report.at === 'string'
              ? report
              : undefined;
        } catch {
          this.truth = undefined;
        }
      }
    }
    const logStamp = stamp(this.options.logPath);
    if (logStamp !== this.logStamp) {
      changed = true;
      if (
        this.analytics &&
        !this.analytics.unavailable.includes('events') &&
        this.analyticsLogId !== null
      ) {
        const check = logAppendSkipsAnalytics(
          this.options.logPath,
          this.analyticsLogId,
          this.analyticsLogEnd,
        );
        if (check.skip) this.analyticsLogEnd = check.end;
        else this.analytics = undefined;
      } else {
        this.analytics = undefined;
      }
      this.logStamp = logStamp;
      if (this.snapshot.status === 'ok') this.readOn();
    }
    return changed && this.render();
  }

  /** Re-renders with the current clock; true when the views changed. */
  render(): boolean {
    const clock = this.clock();
    this.model =
      this.snapshot.status === 'ok'
        ? buildModel(
            this.snapshot.state,
            clock.now,
            readCollectSchedule(dirname(this.options.statePath)),
            this.options.repository,
          )
        : null;
    const views: Views = buildViews(
      this.snapshot,
      this.model,
      this.events,
      clock,
      this.truth,
      {
        tailnetOrigin: this.options.tailnetOrigin,
        project: this.options.project,
      },
    );
    const state = this.state;
    if (state) {
      const repository = this.options.repository ?? state.repository ?? '';
      const root = dirname(this.options.statePath);
      if (!this.costs && stamp(join(root, 'task-costs.json')) !== 'none') {
        try {
          this.costs = readTaskRows(
            factoryPaths({ FACTORY_HOME: root }),
            state as unknown as Fold,
            new Date(clock.now),
            MAX_DAYS,
            repository,
            [],
            true,
          ).tasks;
        } catch {
          this.costs = [];
          // The cost book may be unavailable while the fold is readable.
        }
      }
      try {
        if (!this.analytics) {
          const read = readAnalyticsSummaryWithCursor(
            factoryPaths({ FACTORY_HOME: root }),
            state as unknown as Fold,
            this.options.project ?? '',
            repository,
            new Date(clock.now),
          );
          this.analytics = read.summary;
          this.analyticsLogId = read.logId;
          this.analyticsLogEnd = read.logEnd;
        }
        views.analytics = { ...this.analytics, stale: views.fresh.late };
      } catch {
        // A partial fold may support the other views but lack analytics inputs.
        // Leave this project out of the published samples until the next read.
        this.analytics = undefined;
        this.analyticsLogId = null;
        this.analyticsLogEnd = 0;
      }
      views.tasks = taskSnapshot(
        state,
        this.options.project ?? '',
        repository,
        clock.now,
        views.agents ?? [],
        this.costs,
      );
      views.tasks.stale ||= views.fresh.late;
    } else if (this.views?.tasks) {
      views.tasks = { ...this.views.tasks, stale: true };
    }
    if (!state && this.views?.analytics)
      views.analytics = { ...this.views.analytics, stale: true };
    // The clock alone is no change: the page moves its own on.
    const json = JSON.stringify({ ...views, now: 0 });
    if (json === this.viewsJson) return false;
    this.viewsJson = json;
    this.analyticsDigest = views.analytics ? digestOf(views.analytics) : '';
    this.views = views;
    this.version += 1;
    return true;
  }

  get state(): FactoryState | null {
    return this.snapshot.status === 'ok' ? this.snapshot.state : null;
  }
}

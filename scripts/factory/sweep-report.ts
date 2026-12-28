// A bounded, structured copy of the sweeps' output survives text log rotation.
// Never walk a tree again or infer free space from the kept folders' sizes.
import { statfsSync } from 'node:fs';
import { waitingReason } from './workspace-reason.ts';
import type { WorkspaceSweepResult } from './workspace-sweep.ts';
import { withLock } from './lock.ts';
import { readHistory, publishHistory } from './watch-history.ts';
import { basename, join } from 'node:path';

const DAY = 86_400_000;
type Source = 'scratch' | 'workspace';
interface Pass {
  at: number;
  free: number | null;
  capacity?: number;
  quickOnly?: boolean;
  folders: number;
  worktrees: number;
  archived: number;
  kept: Record<string, number>;
  largest: string[];
}

const unsafeText = /[^\x20-\x7b\x7d-\x7e]/g;
const clean = (text: string) => text.replace(unsafeText, '_').slice(0, 100);
const count = (n: unknown) =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function validPass(row: Pass) {
  return (
    row &&
    count(row.at) &&
    (row.capacity === undefined || count(row.capacity)) &&
    (row.quickOnly === undefined || typeof row.quickOnly === 'boolean') &&
    (row.free === null || count(row.free)) &&
    count(row.folders) &&
    count(row.worktrees) &&
    count(row.archived) &&
    row.kept &&
    typeof row.kept === 'object' &&
    !Array.isArray(row.kept) &&
    Object.entries(row.kept).every(
      ([key, value]) => key === clean(key) && count(value),
    ) &&
    Array.isArray(row.largest) &&
    row.largest.length <= 3 &&
    row.largest.every(
      (text: unknown) =>
        typeof text === 'string' &&
        text.length <= 165 &&
        text.replace(unsafeText, '') === text,
    )
  );
}

function history(root: string, source: Source): Pass[] {
  const rows = readHistory(join(root, source + '-passes.json'));
  if (!Array.isArray(rows) || !rows.every(validPass))
    throw new Error('invalid sweep history');
  return rows;
}

// Match the entire quoted worktree path before accepting a reason.
function workspaceReason(line: string) {
  if (line.startsWith('kept protected or unreadable worktree '))
    return 'protected or unreadable';
  if (line.startsWith('kept lock: ')) return 'pending or unreadable lock';
  if (line.startsWith('kept: could not notify lead '))
    return 'notification failed';
  const why =
    /^kept worktree (?:after all )?"(?:[^"\\]|\\.)*"(?: \([0-9a-f]+\))?: ([a-zA-Z -]+)$/.exec(
      line,
    )?.[1];
  if (why) return why.slice(0, 50);
  if (line.startsWith('kept workspace ')) return 'workspace still protected';
  return 'protected';
}

function available(path: string) {
  try {
    const fs = statfsSync(path);
    return { free: fs.bavail * fs.bsize, capacity: fs.blocks * fs.bsize };
  } catch {
    return null;
  }
}

const size = (bytes: number | null) =>
  bytes === null ? 'unread' : (bytes / 2 ** 30).toFixed(2) + ' GiB';

export function sweepReport(source: Source, out: (line: string) => void) {
  const pass: Pass = {
    at: 0,
    free: null,
    folders: 0,
    worktrees: 0,
    archived: 0,
    kept: Object.create(null),
    largest: [],
  };
  function keep(reason: string) {
    const why = clean(
      waitingReason(
        reason
          .replace(/^shares its worktree with [^:\r\n]+: /, '')
          .replace(/^used by live session .+$/, 'used by a live session')
          .replace(
            /^left to session .+, which took its task over$/,
            'task taken over by another session',
          )
          .replace(
            /^a turn of session .+ is still stopping$/,
            'session turn still stopping',
          )
          .replace(
            /^has \d+ uncommitted changes?\b/,
            'has uncommitted changes',
          ),
      ),
    );
    pass.kept[why] = (pass.kept[why] ?? 0) + 1;
  }
  let remoteRemoved = 0;
  let archivedLines = 0;
  return {
    quickKept(reasons: Iterable<string>) {
      for (const why of reasons) keep(why);
    },
    quickOnly() {
      pass.quickOnly = true;
    },
    out(
      line: string,
      keepReason?: string,
      runnerRemoval?: 'folder' | 'worktree',
    ) {
      out(line);
      if (/^deleted "/.test(line)) pass.folders++;
      const waiting = /^(?:held:|dry:) (\d+) /.exec(line);
      if (waiting) {
        pass.kept[line.startsWith('held:') ? 'used again' : 'dry listing'] =
          Number(waiting[1]);
      }
      if (/^removed (?:worktree |standalone )/.test(line)) pass.worktrees++;
      // Runner records use a JSON tuple. The closing tally counts local worktrees only.
      if (line.startsWith('removed [')) {
        if (runnerRemoval === 'folder') pass.folders++;
        else remoteRemoved++;
      }
      if (/^archived workspace /.test(line)) archivedLines++;
      const summary =
        /^(?:quick|swept): (?:removed (\d+) worktrees, )?archived (\d+)/.exec(
          line,
        );
      if (summary) {
        if (summary[1]) pass.worktrees = Number(summary[1]);
        pass.archived += Number(summary[2]);
      }
      const reason = /^kept (\d+): (.+)$/.exec(line);
      if (source === 'scratch' && reason)
        pass.kept[clean(reason[2]!)] = Number(reason[1]);
      else if (source === 'workspace' && line.startsWith('kept ')) {
        // The size probe can report partial coverage without identifying a folder.
        if (
          line.startsWith('kept sizes ') ||
          line.includes(' in the quick lane: ')
        )
          return;
        keep(keepReason ?? workspaceReason(line));
      }
      const largest = /^largest kept ("(?:[^"\\]|\\.)*") ([\s\S]+)$/.exec(line);
      if (source === 'scratch' && largest && pass.largest.length < 3) {
        try {
          const name = basename(JSON.parse(largest[1]!))
            .replace(/[^a-zA-Z0-9_.-]/g, '_')
            .slice(0, 64);
          pass.largest.push(name + ' ' + clean(largest[2]!));
        } catch {
          // A malformed quoted name must never abort the sweep.
        }
      }
    },
    workspaceResult(
      result: WorkspaceSweepResult,
      root: string,
      disk: string,
      now: Date,
    ) {
      if (result === 'refused') {
        if (
          pass.folders ||
          pass.worktrees ||
          remoteRemoved ||
          pass.archived ||
          archivedLines ||
          Object.keys(pass.kept).length
        )
          this.finish(root, disk, now, null);
      } else if (result === 'swept' || result === 'dry' || result === 'held')
        this.finish(root, disk, now);
    },
    finish(
      root: string,
      disk: string,
      now: Date,
      free?: number | null,
      capacity?: number,
    ) {
      pass.worktrees += remoteRemoved;
      pass.archived = Math.max(pass.archived, archivedLines);
      const measured = free === undefined ? available(disk) : null;
      pass.capacity = capacity ?? measured?.capacity ?? 0;

      pass.at = now.getTime();
      pass.free = free ?? measured?.free ?? null;
      const file = join(root, source + '-passes.json');
      try {
        withLock(
          file + '.lock',
          () => {
            const recent = history(root, source)
              .filter((row) => row.at > pass.at - 15 * DAY)
              .slice(-359);
            publishHistory(file, [...recent, pass]);
          },
          { timeoutMs: 1000 },
        );
      } catch {
        out('sweep report unavailable: could not save the pass');
      }
    },
  };
}

function reasons(pass: Pass) {
  return (
    Object.entries(pass.kept)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([why, n]) => n + ' ' + why)
      .join(', ') || 'none recorded'
  );
}

export function sweepLines(root: string, now: Date): string[] {
  const time = now.getTime();
  const scratch = history(root, 'scratch');
  const workspace = history(root, 'workspace');
  const passes = [...scratch, ...workspace]
    .filter((row) => row.at <= time)
    .sort((a, b) => a.at - b.at);
  if (!passes.length) return [];
  const lines: string[] = [];
  const daily = new Map<number, Pass>();
  for (const pass of passes)
    if (pass.free !== null) daily.set(Math.floor(pass.at / DAY), pass);
  // A quick lane runs hourly. Only closed UTC days may change a trend.
  daily.delete(Math.floor(time / DAY));
  const samples = [...daily.values()];
  const largest =
    scratch
      .filter((row) => row.at <= time && row.largest.length)
      .at(-1)
      ?.largest.join(', ') ?? 'no sizes reported';
  let falling = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!,
      b = samples[i]!;
    const gap = Math.floor(b.at / DAY) - Math.floor(a.at / DAY);
    if (gap !== 1 || b.free! >= a.free!) falling = 0;
    else falling++;
  }
  const end = samples.at(-1);
  if (end && falling >= 2) {
    const first = samples[samples.length - 1 - falling]!;
    const minimum = Math.max(2 ** 30, (end.capacity ?? 0) / 100);
    if (first.free! - end.free! >= minimum)
      lines.push(
        `ACTION disk-falling factory:disk falling ${falling} days of successful sweeps, free ${size(first.free)} to ${size(end.free)}, largest kept: ${largest}`,
      );
  }
  // UTC weeks begin on Monday, three days before the Unix epoch.
  const week = Math.floor((time + 3 * DAY) / (7 * DAY));
  const boundary = week * 7 * DAY - 3 * DAY;
  const lastWeek = passes.filter(
    (row) => row.at >= boundary - 7 * DAY && row.at < boundary,
  );
  if (lastWeek.length) {
    const sum = (key: 'folders' | 'worktrees' | 'archived') =>
      lastWeek.reduce((n, row) => n + row[key], 0);
    const kept = [scratch, workspace]
      .map((rows) =>
        rows
          .filter(
            (row) =>
              row.at >= boundary - 7 * DAY &&
              row.at < boundary &&
              !row.quickOnly &&
              Object.keys(row.kept).length,
          )
          .at(-1),
      )
      .filter((row): row is Pass => !!row)
      .map(reasons)
      .join(', ');
    lines.push(
      `ACTION sweep-week factory:sweeps week ${week} removed ${sum('folders')} folders and ${sum('worktrees')} worktrees, archived ${sum('archived')} workspaces, kept (last reasons): ${kept || 'none recorded'}, free ${size(lastWeek.find((row) => row.free !== null)?.free ?? null)} to ${size(passes.filter((row) => row.free !== null).at(-1)?.free ?? null)}`,
    );
  }
  return lines;
}

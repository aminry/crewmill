// A bounded, structured copy of the sweeps' output survives text log rotation.
// Never walk a tree again or infer free space from the kept folders' sizes.
import { readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const DAY = 86_400_000;
type Source = 'scratch' | 'workspace';
interface Pass {
  at: number;
  free: number | null;
  folders: number;
  worktrees: number;
  archived: number;
  kept: Record<string, number>;
  largest: string[];
}

function history(root: string, source: Source): Pass[] {
  try {
    const rows = JSON.parse(
      readFileSync(join(root, source + '-passes.json'), 'utf8'),
    );
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function available(path: string) {
  try {
    const fs = statfsSync(path);
    return fs.bavail * fs.bsize;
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
    kept: {},
    largest: [],
  };
  return {
    out(line: string) {
      out(line);
      if (/^deleted "/.test(line)) pass.folders++;
      const waiting = /^(?:held:|dry:) (\d+) /.exec(line);
      if (source === 'scratch' && waiting) {
        pass.kept[line.startsWith('held:') ? 'used again' : 'dry listing'] =
          Number(waiting[1]);
      }
      if (/^removed (?:worktree |standalone )/.test(line)) pass.worktrees++;
      const summary =
        /^(?:quick|swept): (?:removed (\d+) worktrees, )?archived (\d+)/.exec(
          line,
        );
      if (summary) {
        if (summary[1]) pass.worktrees = Number(summary[1]);
        pass.archived += Number(summary[2]);
      }
      const reason = /^kept (\d+): (.+)$/.exec(line);
      if (reason) pass.kept[reason[2]!] = Number(reason[1]);
      else if (source === 'workspace' && line.startsWith('kept ')) {
        const why =
          line
            .split(': ')
            .at(-1)!
            .replace(/[^a-zA-Z -].*$/, '')
            .slice(0, 50) || 'protected';
        pass.kept[why] = (pass.kept[why] ?? 0) + 1;
      }
      const largest = /^largest kept ("(?:[^"\\]|\\.)*") (.+)$/.exec(line);
      if (largest && pass.largest.length < 3) {
        const name = basename(JSON.parse(largest[1]!))
          .replace(/[^a-zA-Z0-9_.-]/g, '_')
          .slice(0, 64);
        pass.largest.push(name + ' ' + largest[2]);
      }
    },
    finish(root: string, disk: string, now: Date, free = available(disk)) {
      pass.at = now.getTime();
      pass.free = free;
      const file = join(root, source + '-passes.json');
      const recent = history(root, source)
        .filter((row) => row.at > pass.at - 15 * DAY)
        .slice(-359);
      const temp = file + '.' + process.pid + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify([...recent, pass]), { mode: 0o600 });
        renameSync(temp, file);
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
              Object.keys(row.kept).length,
          )
          .at(-1),
      )
      .filter((row): row is Pass => !!row)
      .map(reasons)
      .join(', ');
    lines.push(
      `ACTION sweep-week factory:sweeps week ${week} removed ${sum('folders')} folders and ${sum('worktrees')} worktrees, archived ${sum('archived')} workspaces, kept (last reasons): ${kept || 'none recorded'}, free ${size(lastWeek[0]!.free)} to ${size(passes.at(-1)!.free)}`,
    );
  }
  return lines;
}

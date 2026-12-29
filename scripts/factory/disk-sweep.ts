import type { WorkspaceSweepDeps } from './workspace-sweep.ts';
import {
  rmSync,
  readFileSync,
  renameSync,
  writeFileSync,
  statfsSync,
} from 'node:fs';
import { join } from 'node:path';
import { diskLines, diskWarning } from './host-pressure.ts';
import { freeDiskPercent } from './host-readings.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { runtimeDaemonDown } from './runtime/runtime.ts';
import { takeLock, LockBusyError } from './lock.ts';
import { largestKept, reviewPressure } from './sweep-size.ts';

const hour = 3600000;
const cooldown = 4 * hour;
const kinds = ['scratch', 'workspace'] as const;
type Kind = (typeof kinds)[number];

interface PassOptions {
  early?: boolean;
  kept?: Map<string, string>;
  out?: WorkspaceSweepDeps['out'];
}

interface Pass {
  at: string;
  result: string;
  summary: string;
  largest: string[];
}

function readPass(root: string, kind: Kind): Pass | undefined {
  try {
    const row = JSON.parse(
      readFileSync(join(root, 'early-' + kind + '.json'), 'utf8'),
    );
    if (
      typeof row.at === 'string' &&
      Number.isFinite(Date.parse(row.at)) &&
      typeof row.result === 'string' &&
      typeof row.summary === 'string' &&
      Array.isArray(row.largest) &&
      row.largest.every((line: unknown) => typeof line === 'string')
    )
      return row;
  } catch {
    /* No usable report yet. */
  }
  return undefined;
}

function available() {
  try {
    const { bavail, bsize } = statfsSync(PRODUCT_DIR);
    return bavail * bsize;
  } catch {
    return null;
  }
}

// The two hourly jobs own their modes and evidence. Only advance their due
// checks. Reserve before gathering so a crash cannot cause a retry storm.
export function pressurePass<T extends string>(
  root: string,
  kind: Kind,
  deps: { mode: string; now: () => Date; out: WorkspaceSweepDeps['out'] },
  run: (options: PassOptions) => T,
  free = freeDiskPercent(PRODUCT_DIR),
) {
  if (
    deps.mode === 'off' ||
    free === null ||
    !Number.isFinite(free) ||
    free >= diskLines().early
  )
    return run({});
  const due = () => {
    const prior = readPass(root, kind);
    if (!prior) return true;
    // An incomplete evidence read can be retried on the next hourly tick.
    // A crash leaves 'started' and keeps the full reservation.
    const retry = ['waiting', 'refused', 'daemon down', 'off'].includes(
      prior.result,
    );
    return (
      deps.now().getTime() - Date.parse(prior.at) >=
      (retry ? 55 * 60000 : cooldown)
    );
  };
  if (!due()) return run({});
  let unlock: () => void;
  try {
    unlock = takeLock(join(root, 'early-sweep.lock'), { timeoutMs: 1000 });
  } catch (error) {
    deps.out(
      error instanceof LockBusyError
        ? 'early-sweep.lock busy: running the normal tick'
        : 'early-sweep.lock unavailable: running the normal tick',
    );
    return run({});
  }
  try {
    // Another writer could have reserved our pass between the read and lock.
    if (!due()) return run({});
    const now = deps.now();
    const file = join(root, 'early-' + kind + '.json');
    const pass: Pass = {
      at: now.toISOString(),
      result: 'started',
      summary: '',
      largest: [],
    };
    const save = () => {
      writeFileSync(file + '.tmp', JSON.stringify(pass), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    };
    try {
      save();
    } catch {
      deps.out(
        'could not reserve early ' + kind + ' sweep: running the normal tick',
      );
      return run({});
    }
    // Keep the reservation if the disk fills during the pass. A reporting
    // failure must preserve both the sweep result and any original error.
    const finish = () => {
      try {
        save();
      } catch {
        deps.out('could not save the early ' + kind + ' report');
      }
    };
    const before = available();
    const start = Date.now();
    const out = deps.out;
    const kept = new Map<string, string>();
    const report: WorkspaceSweepDeps['out'] = (line, ...evidence) => {
      out(line, ...evidence);
      if (/^(swept|dry|held|REFUSED|off):/.test(line))
        pass.summary = line.slice(0, 220);
      if (line.startsWith('largest kept ') && pass.largest.length < 3)
        pass.largest.push(line.slice(0, 320));
    };
    out('early ' + kind + ' sweep at ' + free.toFixed(2) + '% free');
    let result: T;
    try {
      result = run({ early: true, kept, out: report });
    } catch (error) {
      pass.result = runtimeDaemonDown(error) ? 'daemon down' : 'failed';
      finish();
      throw error;
    }
    const after = available();
    const remaining = 170000 - (Date.now() - start);
    if (kept.size && remaining > 0)
      largestKept(
        PRODUCT_DIR,
        kept,
        [...kept.keys()],
        Math.min(15000, remaining),
        report,
      );
    if (!pass.largest.length)
      pass.largest.push(
        kept.size
          ? 'kept sizes unavailable: time budget spent'
          : 'no measured kept folders',
      );
    pass.result = result;
    const change =
      before === null || after === null
        ? 'free space change unavailable'
        : after - before + ' bytes change in free space';
    pass.summary = [pass.summary, change].filter(Boolean).join(', ');
    finish();
    return result;
  } finally {
    unlock();
  }
}

export function diskStatus(root: string, free = freeDiskPercent(PRODUCT_DIR)) {
  const { early, warning } = diskLines();
  const last = kinds.map((kind) => {
    const pass = readPass(root, kind);
    return kind + ' ' + (pass ? pass.at + ' ' + pass.result : 'none');
  });
  return (
    'Disk: ' +
    (free === null || !Number.isFinite(free)
      ? 'unavailable'
      : free.toFixed(2) + '% free') +
    ', early sweep below ' +
    early +
    '%, warning at ' +
    warning +
    '%, last early pass: ' +
    last.join(', ')
  );
}

// A notified watch gives both hourly jobs a chance, even on an abrupt
// drop. A missing or stopped job must never silence the lead indefinitely.
export function afterSweeps(
  root: string,
  free: number | null,
  now: Date,
  projectRoot = root,
  scratch?: string,
  scratchFree?: number,
) {
  const warning = diskWarning(free);
  const file = join(projectRoot, 'disk-low-since');
  if (!warning.length) {
    if (free !== null && Number.isFinite(free)) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* no incident */
      }
    }
    return warning;
  }
  const reports = kinds.map((kind) => readPass(root, kind));
  const recent = (pass: Pass | undefined) =>
    pass && now.getTime() - Date.parse(pass.at) < cooldown;
  if (!reports.every((pass) => recent(pass) && pass?.result !== 'started')) {
    let since = NaN;
    try {
      since = Date.parse(readFileSync(file, 'utf8'));
    } catch {
      /* first low reading */
    }
    if (!Number.isFinite(since) || since > now.getTime()) {
      try {
        writeFileSync(file, now.toISOString(), { mode: 0o600 });
        return [];
      } catch {
        /* signal even if full */
      }
    } else if (now.getTime() - since < 75 * 60000) return [];
  }
  return [
    warning[0] +
      '; ' +
      reports
        .map(
          (pass, i) =>
            kinds[i] +
            ': ' +
            (pass && recent(pass)
              ? [pass.result, pass.summary, ...pass.largest]
                  .filter(Boolean)
                  .join(', ')
              : 'no recent pass'),
        )
        .join('; ') +
      (scratch ? reviewPressure(scratch, scratchFree) : ''),
  ];
}

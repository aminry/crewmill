// How fast the host runs a fixed piece of work while a timing-bound suite runs
// (contract-runs.ts). A contract test bounds a chain of real processes by the
// clock, and the host also runs every builder session and their own test runs:
// in bursts the load average smooths over, a process there got a fifth of the
// CPU time it asked for, and a test whose children took a second each on a
// quiet host ran past its 15 or 30 second bound (issue 148).
//
// `node host-pace.ts <file> <max ms> <parent pid>` appends a line to <file>
// every 3 seconds: when it measured, and the wall and CPU time one slice of
// busy work took. The slowdown is the one over the other: 1 on an idle core, 5
// when the scheduler ran the slice for a fifth of the time it took. A slice is
// as long as a test child's own bursts of work: macOS runs a thread that
// mostly sleeps ahead of busy ones, and a sampler of 20 ms slices read 1.0x
// while a busy loop and the tests' own children ran two to three times slower.
// The sampler adds a tenth of one core, and it ends when its parent does (one
// that ended before it started included) or after <max ms>.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './entry-point.ts';

/** How long the sampler waits between measurements. */
export const PACE_INTERVAL_MS = 3_000;
/** The CPU time one measurement spends. */
export const PACE_SLICE_MS = 300;
/**
 * A run the host starved: work ran at a third of its speed or slower over a
 * stretch this long. A test written with three times its usual time as its
 * bound fails there through no fault of its own.
 */
export const STARVED_SLOWDOWN = 3;
export const STARVED_WINDOW_MS = 10_000;

export interface PaceSample {
  /** Epoch milliseconds when the slice started. */
  at: number;
  /** The slice's wall and CPU time, in milliseconds. */
  wall: number;
  cpu: number;
}

/** The slowest stretch of a run, as worstStretch finds it. */
export interface PaceStretch {
  from: number;
  to: number;
  /** How much slower than an idle core the host ran work over it, on average. */
  slowdown: number;
}

/** One measurement: busy work until the slice's CPU time is spent. */
export function measureSlice(now: () => number = Date.now): string {
  const at = now();
  const started = performance.now();
  const before = process.cpuUsage();
  let used = 0;
  while (used < PACE_SLICE_MS * 1000) {
    const spent = process.cpuUsage(before);
    used = spent.user + spent.system;
  }
  const wall = performance.now() - started;
  return `${at} ${wall.toFixed(1)} ${(used / 1000).toFixed(1)}\n`;
}

/** The samples a sampler wrote; a line it was writing as it ended is left out. */
export function parsePace(text: string): PaceSample[] {
  const samples: PaceSample[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\d+) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)$/.exec(line);
    if (!match || !(Number(match[3]) > 0)) continue;
    samples.push({
      at: Number(match[1]),
      wall: Number(match[2]),
      cpu: Number(match[3]),
    });
  }
  return samples.sort((a, b) => a.at - b.at);
}

/**
 * The stretch of at least `windowMs` the host ran slowest, or null when the
 * samples cover less. Each sample after the first stands for the time since
 * the one before it, at the larger of two slowdowns: its own slice's wall time
 * over its CPU time, and how late it came. A sampler the host did not run at
 * all for a while comes late by that much, so a stall with no samples in it
 * still counts. A stretch's slowdown is its spans' mean, weighted by time.
 */
export function worstStretch(
  samples: readonly PaceSample[],
  windowMs = STARVED_WINDOW_MS,
  intervalMs = PACE_INTERVAL_MS,
): PaceStretch | null {
  const spans: PaceStretch[] = [];
  for (let at = 1; at < samples.length; at += 1) {
    const before = samples[at - 1]!;
    const sample = samples[at]!;
    const length = sample.at - before.at;
    if (length <= 0) continue;
    spans.push({
      from: before.at,
      to: sample.at,
      slowdown: Math.max(
        1,
        sample.wall / sample.cpu,
        length / (intervalMs + before.wall),
      ),
    });
  }
  let worst: PaceStretch | null = null;
  for (let first = 0; first < spans.length; first += 1) {
    const from = spans[first]!.from;
    let weighted = 0;
    let covered = 0;
    for (let last = first; last < spans.length; last += 1) {
      const span = spans[last]!;
      weighted += span.slowdown * (span.to - span.from);
      covered += span.to - span.from;
      if (span.to - from < windowMs) continue;
      const slowdown = weighted / covered;
      if (!worst || slowdown > worst.slowdown)
        worst = { from, to: span.to, slowdown };
      break;
    }
  }
  return worst;
}

/** Whether the stretch shows a host that starved the run. */
export const starved = (stretch: PaceStretch | null) =>
  stretch !== null && stretch.slowdown >= STARVED_SLOWDOWN;

/** The log's line for a run's slowest stretch. */
export function paceSummary(stretch: PaceStretch | null): string {
  if (!stretch) return 'host pace: not measured';
  const clock = (at: number) => new Date(at).toISOString().slice(11, 19);
  return `host pace: the slowest ${Math.round((stretch.to - stretch.from) / 1000)} s ran work ${stretch.slowdown.toFixed(1)}x slower than an idle core, from ${clock(stretch.from)}Z${starved(stretch) ? ' (starved)' : ''}`;
}

/** Ends a sampler and gives back what it measured. */
export type StopPace = () => PaceSample[];
/** Starts a sampler that writes to `file`. */
export type StartPace = (file: string, maxMs: number) => StopPace;

const SCRIPT = fileURLToPath(import.meta.url);

export const startPace: StartPace = (file, maxMs) => {
  let child: ReturnType<typeof spawn> | null = null;
  try {
    child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        SCRIPT,
        file,
        String(maxMs),
        String(process.pid),
      ],
      { stdio: 'ignore' },
    );
    // A sampler that cannot start leaves the run unmeasured, not failed.
    child.on('error', () => undefined);
  } catch {
    child = null;
  }
  return () => {
    child?.kill();
    try {
      return parsePace(readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
  };
};

if (isEntryPoint(import.meta.url)) {
  const [file, max, parentPid] = process.argv.slice(2);
  const parent = Number(parentPid);
  const end = Date.now() + Number(max);
  if (!file || !(Number(max) > 0) || !Number.isInteger(parent)) {
    process.stderr.write(
      'usage: node host-pace.ts <file> <max ms> <parent pid>\n',
    );
    process.exit(2);
  }
  const tick = () => {
    // Orphaned or past its time: nothing reads it any more.
    if (process.ppid !== parent || Date.now() > end) process.exit(0);
    appendFileSync(file, measureSlice());
    setTimeout(tick, PACE_INTERVAL_MS);
  };
  tick();
}

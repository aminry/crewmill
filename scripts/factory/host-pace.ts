// How fast the host runs a fixed piece of work while a timing-bound suite runs
// (contract-runs.ts). A contract test bounds a chain of real processes by the
// clock, and the host also runs every builder session and their own test runs:
// in bursts the load average smooths over, a process there got a fifth of the
// CPU time it asked for, and a test whose children took a second each on a
// quiet host ran past its 15 or 30 second bound (issue 148).
//
// Separate processes append child start and completion times to the same file.
// `node host-pace.ts <file> <max ms> <parent pid>` appends a line to <file>
// every 3 seconds: when it measured, and the wall and CPU time one slice of
// busy work took. The slowdown is the one over the other: 1 on an idle core, 5
// when the scheduler ran the slice for a fifth of the time it took. A slice is
// as long as a test child's own bursts of work: macOS runs a thread that
// mostly sleeps ahead of busy ones, and a sampler of 20 ms slices read 1.0x
// while a busy loop and the tests' own children ran two to three times slower.
// The sampler adds a tenth of one core, and it ends when its parent does (one
// that ended before it started included) or after <max ms>.
import { hostMemory } from './host-memory.ts';
import { execFileSync, spawn } from 'node:child_process';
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
  counters?: HostCounters;
  footprints?: ReturnType<typeof hostMemory>['largest'];
  residents?: ReturnType<typeof largestResidents>;
  starts?: Partial<Record<'true' | 'git', { at: number; ms: number }>>;
  stalled?: Partial<Record<'true' | 'git', { at: number; ms: number }>>;
}

export function largestResidents(rows: string) {
  // macOS ps ucomm is the short command name, never the argument vector.
  const totals = new Map<
    string,
    { name: string; count: number; rssKiB: number }
  >();
  for (const row of rows.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(row);
    if (!match) continue;
    const name = match[2]!.trim();
    const group = totals.get(name) ?? { name, count: 0, rssKiB: 0 };
    group.count++;
    group.rssKiB += Number(match[1]);
    totals.set(name, group);
  }
  return [...totals.values()].sort((a, b) => b.rssKiB - a.rssKiB).slice(0, 5);
}

// Disk time on macOS counts concurrent requests separately. Linux iowait
// is CPU time spent waiting for I/O, so keep the units distinct.
interface HostCounters {
  pressure?: string;
  swapIn?: number;
  swapOut?: number;
  diskNs?: number;
  operations?: number;
  waitTicks?: number;
  ticks?: number;
}

export function hostCounters(
  platform: string,
  read: (path: string) => string,
): HostCounters {
  const counters: HostCounters = {};
  const optional = (path: string) => {
    try {
      return read(path);
    } catch {
      return '';
    }
  };
  if (platform === 'darwin') {
    const stats = optional('/usr/bin/vm_stat');
    const level = optional('/usr/sbin/sysctl').trim();
    counters.pressure = new Map([
      ['1', 'normal'],
      ['2', 'warning'],
      ['4', 'critical'],
    ]).get(level);
    const size = Number(/page size of (\d+) bytes/.exec(stats)?.[1]);
    counters.swapIn = size * Number(/^Swapins:\s+(\d+)\./m.exec(stats)?.[1]);
    counters.swapOut = size * Number(/^Swapouts:\s+(\d+)\./m.exec(stats)?.[1]);
    const disks = optional('/usr/sbin/ioreg');
    const sum = (key: string) => {
      const values = [
        ...disks.matchAll(/"(Operations|Total Time) \((Read|Write)\)"=(\d+)/g),
      ].filter((match) => match[1] === key);
      return values.length ? values.reduce((n, m) => n + Number(m[3]), 0) : NaN;
    };
    counters.operations = sum('Operations');
    counters.diskNs = sum('Total Time');
  }
  if (platform === 'linux') {
    const vm = optional('/proc/vmstat');
    counters.swapIn = Number(/^pswpin (\d+)$/m.exec(vm)?.[1]);
    counters.swapOut = Number(/^pswpout (\d+)$/m.exec(vm)?.[1]);
    const cpu = /^cpu\s+(.+)$/m
      .exec(optional('/proc/stat'))?.[1]
      ?.trim()
      .split(/\s+/)
      .slice(0, 8)
      .map(Number);
    if (cpu) {
      counters.waitTicks = cpu[4];
      counters.ticks = cpu.reduce((a, b) => a + b, 0);
    }
    counters.pressure = /^some avg10=([\d.]+)/m.exec(
      optional('/proc/pressure/memory'),
    )?.[1];
  }
  return counters;
}

function readCounter(path: string) {
  if (path.startsWith('/proc/')) return readFileSync(path, 'utf8');
  const args = path.endsWith('sysctl')
    ? ['-n', 'kern.memorystatus_vm_pressure_level']
    : path.endsWith('ioreg')
      ? ['-r', '-c', 'IOBlockStorageDriver', '-d', '1']
      : [];
  return execFileSync(path, args, {
    encoding: 'utf8',
    timeout: 1000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export function hostEvidence(
  samples: readonly PaceSample[],
  stretch: PaceStretch | null,
) {
  return {
    platform: process.platform,
    samples: samples.length,
    processStarts: {
      true: samples[0]?.starts?.true ?? null,
      git: samples[0]?.starts?.git ?? null,
    },
    unfinishedStarts: samples[0]?.stalled,
    from: stretch?.from,
    to: stretch?.to,
    ...summarizeCounters(samples),
    duringSlowest: stretch ? summarizeCounters(samples, stretch) : undefined,
  };
}

// The retained normal runs peaked at 63 ms (median git) and 24 ms (true).
// Both critical runs crossed one second. Normal runs can too (issue 736).
export function memoryStarvation(host: ReturnType<typeof hostEvidence>) {
  if (!host.pressure.includes('critical')) return;
  const ms = Math.max(
    host.processStarts.git?.ms ?? 0,
    host.processStarts.true?.ms ?? 0,
  );
  if (ms < 1000) return;
  const swap =
    host.swapOut === null ? '' : `, ${host.swapOut} bytes swapped out`;
  return `critical memory pressure, ${Math.round(ms)} ms process start${swap}`;
}

function summarizeCounters(
  samples: readonly PaceSample[],
  stretch?: PaceStretch,
) {
  const readings = samples.filter((s) => s.counters);
  const pressure = new Set<string>();
  let swapIn: number | null = null;
  let swapOut: number | null = null;
  let diskWaitMs: number | null = null;
  let ioWaitPct: number | null = null;
  for (const [index, sample] of readings.entries()) {
    const current = sample.counters!;
    // The counters are read at the end of the slice. A delta belongs
    // to the interval ending at this reading, including any missed ticks.
    const previous = readings[index - 1];
    const at = sample.at + sample.wall;
    if (
      stretch &&
      (at <= stretch.from ||
        (previous
          ? previous.at + previous.wall >= stretch.to
          : at > stretch.to))
    )
      continue;
    if (current.pressure) pressure.add(current.pressure);
    const before = previous?.counters;
    if (!before) continue;
    const delta = (key: Exclude<keyof HostCounters, 'pressure'>) =>
      Number.isFinite(current[key]) && Number.isFinite(before[key])
        ? current[key]! - before[key]!
        : NaN;
    if (delta('swapIn') >= 0) swapIn = (swapIn ?? 0) + delta('swapIn');
    if (delta('swapOut') >= 0) swapOut = (swapOut ?? 0) + delta('swapOut');
    if (delta('operations') > 0 && delta('diskNs') >= 0)
      diskWaitMs = Math.max(
        diskWaitMs ?? 0,
        delta('diskNs') / delta('operations') / 1e6,
      );
    if (delta('ticks') > 0 && delta('waitTicks') >= 0)
      ioWaitPct = Math.max(
        ioWaitPct ?? 0,
        (100 * delta('waitTicks')) / delta('ticks'),
      );
  }
  return {
    pressure: [...pressure],
    swapIn,
    swapOut,
    diskWaitMs,
    ioWaitPct,
  };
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
export function parsePace(text: string, stoppedAt = Date.now()): PaceSample[] {
  const samples: PaceSample[] = [];
  const pending = new Map<'true' | 'git', number>();
  const stalled: NonNullable<PaceSample['stalled']> = {};
  const peaks: NonNullable<PaceSample['starts']> = {};
  for (const line of text.split('\n')) {
    const start =
      /^start (true|git) (\d+) (pending|failed|\d+\.\d+)( timeout)?$/.exec(
        line,
      );
    if (start) {
      const command = start[1] === 'git' ? 'git' : 'true';
      const at = Number(start[2]);
      if (start[3] === 'pending') pending.set(command, at);
      else {
        pending.delete(command);
        const ms = Number(start[3]);
        const readings = start[4] ? stalled : peaks;
        if (ms > (readings[command]?.ms ?? -1)) readings[command] = { at, ms };
      }
      continue;
    }
    const snapshot = /^(footprints|residents) (.+)$/.exec(line);
    if (snapshot && samples.length) {
      try {
        const key = snapshot[1] as 'footprints' | 'residents';
        samples.at(-1)![key] = JSON.parse(snapshot[2]!);
      } catch {
        // A partial snapshot leaves the counters intact.
      }
      continue;
    }
    // The CPU line is already durable if a probe hangs or the suite ends.
    const probe = /^counters (\d+) (\{.*\})$/.exec(line);
    if (probe) {
      const last = samples.at(-1);
      if (last && last.at === Number(probe[1])) {
        try {
          last.counters = JSON.parse(probe[2]);
        } catch {
          // A truncated probe cannot invalidate a finished CPU measurement.
        }
      }
      continue;
    }
    const match = /^(\d+) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)(?: (\{.*\}))?$/.exec(
      line,
    );
    if (!match || !(Number(match[3]) > 0)) continue;
    let counters: HostCounters | undefined;
    if (match[4]) {
      try {
        counters = JSON.parse(match[4]);
      } catch {
        continue;
      }
    }
    samples.push({
      ...(counters && { counters }),
      at: Number(match[1]),
      wall: Number(match[2]),
      cpu: Number(match[3]),
    });
  }
  for (const [command, at] of pending) {
    const ms = Math.max(0, stoppedAt - at);
    if (ms > (stalled[command]?.ms ?? -1)) stalled[command] = { at, ms };
  }
  samples.sort((a, b) => a.at - b.at);
  if (samples.length && Object.keys(peaks).length) samples[0]!.starts = peaks;
  if (samples.length && Object.keys(stalled).length)
    samples[0]!.stalled = stalled;
  return samples;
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
  return slowestWindow(spans, windowMs);
}

function slowestWindow(spans: readonly PaceStretch[], windowMs: number) {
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

/** Keep a long slice even when it is the last observation of the run.
 * A stalled sampler also leaves a gap between the end of a slice and
 * the next start. Charge each interval only to tests that overlapped it.
 * Older reporters and killed suites may have no test clocks at all.
 */
export function worstTestStretch(
  samples: readonly PaceSample[],
  tests: readonly { start: number; ms: number; failed?: boolean }[],
  failed = false,
): PaceStretch | null {
  // The process may have died before the failing test could report.
  // Keep suite coverage when all tests finished below the minimum window.
  const suite = worstStretch(samples);
  let worst =
    failed && !tests.some((test) => test.failed && test.ms >= STARVED_WINDOW_MS)
      ? suite
      : null;
  for (const test of tests) {
    if (test.ms < STARVED_WINDOW_MS) continue;
    const end = test.start + test.ms;
    // Each observation represents its slice and the sleep up to the
    // next slice. Clip at both test boundaries before weighting. Discarding
    // partial intervals loses a 14 s test with just three whole 3.3 s spans.
    const spans: PaceStretch[] = [];
    for (const [index, sample] of samples.entries()) {
      const next = samples[index + 1];
      const sliceEnd = sample.at + sample.wall;
      const from = Math.max(test.start, sample.at);
      const to = Math.min(end, next?.at ?? sliceEnd);
      if (to <= from) continue;
      // A test starting in the sleep sees only the slice closing it.
      // A gap clipped before that slice contributes only its own delay.
      const reading =
        sliceEnd > from ? sample : next && to >= next.at ? next : null;
      const work = reading ? reading.wall / reading.cpu : 1;
      const delay = (to - Math.max(from, sliceEnd)) / PACE_INTERVAL_MS;
      spans.push({ from, to, slowdown: Math.max(1, work, delay) });
    }
    const stretch = slowestWindow(spans, STARVED_WINDOW_MS);
    if (stretch && (!worst || stretch.slowdown > worst.slowdown))
      worst = stretch;
  }
  return worst ?? suite;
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

function launchSampler(file: string, maxMs: number, mode: string) {
  try {
    const child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        SCRIPT,
        file,
        String(maxMs),
        String(process.pid),
        mode,
      ],
      { stdio: 'ignore' },
    );
    // A sampler that cannot start leaves the run unmeasured, not failed.
    child.on('error', () => undefined);
    return child;
  } catch {
    return null;
  }
}

export const startPace: StartPace = (file, maxMs) => {
  const children = ['cpu', 'true', 'git'].map((mode) =>
    launchSampler(file, maxMs, mode),
  );
  return () => {
    const stoppedAt = Date.now();
    for (const child of children) child?.kill();
    try {
      return parsePace(readFileSync(file, 'utf8'), stoppedAt);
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
  const command = process.argv[5];
  if (command === 'true' || command === 'git') {
    // A synchronous spawn stall must never delay a CPU tick or the other probe.
    let child: ReturnType<typeof spawn> | undefined;
    const stop = () => {
      child?.kill('SIGKILL');
      process.exit(0);
    };
    process.on('SIGTERM', stop);
    const probe = () => {
      if (process.ppid !== parent || Date.now() > end) stop();
      if (child) return;
      const at = Date.now();
      appendFileSync(file, `start ${command} ${at} pending\n`);
      const began = performance.now();
      const finish = (result: string) => {
        child = undefined;
        appendFileSync(file, `start ${command} ${at} ${result}\n`);
      };
      try {
        child = spawn(command, command === 'git' ? ['--version'] : [], {
          stdio: 'ignore',
          timeout: 30_000,
          killSignal: 'SIGKILL',
        });
        child.once('error', () => finish('failed'));
        child.once('exit', (code) => {
          const ms = performance.now() - began;
          if (child?.killed) finish(ms.toFixed(1) + ' timeout');
          else finish(code === 0 ? ms.toFixed(1) : 'failed');
        });
      } catch {
        finish('failed');
      }
    };
    probe();
    setInterval(probe, PACE_INTERVAL_MS);
  } else {
    let captured = false;
    const tick = () => {
      // Orphaned or past its time: nothing reads it any more.
      if (process.ppid !== parent || Date.now() > end) process.exit(0);
      const slice = measureSlice();
      appendFileSync(file, slice);
      const began = performance.now();
      const counters = hostCounters(process.platform, readCounter);
      appendFileSync(
        file,
        'counters ' +
          slice.split(' ')[0] +
          ' ' +
          JSON.stringify(counters) +
          '\n',
      );
      // Linux PSI reports the percentage of time stalled on memory in 10s.
      const pressure =
        process.platform === 'linux'
          ? Number(counters.pressure) > 0
          : counters.pressure === 'critical';
      if (!captured && pressure) {
        captured = true;
        const { largest } = hostMemory();
        if (largest.length)
          appendFileSync(file, 'footprints ' + JSON.stringify(largest) + '\n');
        try {
          const rows = execFileSync('/bin/ps', ['-A', '-o', 'rss=,ucomm='], {
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          appendFileSync(
            file,
            'residents ' + JSON.stringify(largestResidents(rows)) + '\n',
          );
        } catch {
          // Keep sampling even when the host cannot start ps.
        }
      }
      const overhead = performance.now() - began;
      setTimeout(tick, Math.max(0, PACE_INTERVAL_MS - overhead));
    };
    tick();
  }
}

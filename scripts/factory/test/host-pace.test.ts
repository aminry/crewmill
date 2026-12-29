import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import {
  largestResidents,
  memoryStarvation,
  hostCounters,
  hostEvidence,
  measureSlice,
  PACE_INTERVAL_MS,
  PACE_SLICE_MS,
  paceSummary,
  parsePace,
  startPace,
  starved,
  STARVED_SLOWDOWN,
  STARVED_WINDOW_MS,
  worstStretch,
  worstTestStretch,
  type PaceSample,
} from '../host-pace.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const START = Date.parse('2026-12-24T23:08:00Z');

/** `count` samples in a row, each slice taking `slowdown` times its CPU time. */
const steady = (count: number, slowdown: number, from = START): PaceSample[] =>
  Array.from({ length: count }, (_, index) => ({
    at: from + index * (PACE_INTERVAL_MS + slowdown * PACE_SLICE_MS),
    wall: slowdown * PACE_SLICE_MS,
    cpu: PACE_SLICE_MS,
  }));
/** The time after the last of `samples` that the next one comes, on time. */
const next = (samples: PaceSample[]) =>
  samples.at(-1)!.at + PACE_INTERVAL_MS + samples.at(-1)!.wall;

test('the sampler file is read line by line, leaving out a line cut short and a slice with no CPU time', () => {
  expect(
    parsePace(
      `${START + 2000} 300.4 300.0\n${START} 1500.0 300.0\nnot a sample\n${START + 1000} 20.1 0\n${START + 3000} 20`,
    ),
  ).toEqual([
    { at: START, wall: 1500, cpu: 300 },
    { at: START + 2000, wall: 300.4, cpu: 300 },
  ]);
});

test('a run shorter than the window has no stretch, and an idle host runs at its own pace', () => {
  expect(worstStretch([])).toBeNull();
  expect(worstStretch(steady(3, 1))).toBeNull();
  const idle = worstStretch(steady(30, 1));
  expect(idle).not.toBeNull();
  expect(idle!.slowdown).toBeCloseTo(1, 5);
  expect(idle!.to - idle!.from).toBeGreaterThanOrEqual(STARVED_WINDOW_MS);
  expect(starved(idle)).toBe(false);
});

test(`work at a third of its speed for ${STARVED_WINDOW_MS / 1000} s starves a run, and a shorter or milder burst does not`, () => {
  const quiet = steady(10, 1);
  // Three slices in a row at a fifth of the host's speed.
  const burst = steady(3, 5, next(quiet));
  const stretch = worstStretch([
    ...quiet,
    ...burst,
    ...steady(10, 1, next(burst)),
  ]);
  expect(stretch!.slowdown).toBeGreaterThanOrEqual(STARVED_SLOWDOWN);
  expect(stretch!.from).toBeLessThan(burst[0]!.at);
  expect(stretch!.to).toBeGreaterThanOrEqual(burst.at(-1)!.at);
  expect(starved(stretch)).toBe(true);

  // One slow slice within a quiet run: below a third on average over the window.
  const once = steady(1, 5, next(quiet));
  expect(
    starved(worstStretch([...quiet, ...once, ...steady(10, 1, next(once))])),
  ).toBe(false);
  // Twice as slow for a long time: a busy host, not a starved one.
  expect(starved(worstStretch(steady(30, 2)))).toBe(false);
});

test('a sampler the host did not run at all comes late, and the stall it missed counts', () => {
  // Each slice ran at its own pace, but nothing ran for 20 s between two of them.
  const before = steady(10, 1);
  const stalled = steady(10, 1, next(before) + 20_000);
  const stretch = worstStretch([...before, ...stalled]);
  expect(starved(stretch)).toBe(true);
  expect(stretch!.slowdown).toBeGreaterThan(STARVED_SLOWDOWN);
});

test('the log line names the slowest stretch and whether it starved the run', () => {
  expect(paceSummary(null)).toBe('host pace: not measured');
  expect(paceSummary({ from: START, to: START + 12_000, slowdown: 5.25 })).toBe(
    'host pace: the slowest 12 s ran work 5.3x slower than an idle core, from 23:08:00Z (starved)',
  );
  expect(paceSummary({ from: START, to: START + 10_400, slowdown: 1.04 })).toBe(
    'host pace: the slowest 10 s ran work 1.0x slower than an idle core, from 23:08:00Z',
  );
});

test('one measurement spends its slice of CPU time and says how long it took', () => {
  const line = measureSlice(() => START);
  const [sample] = parsePace(line);
  expect(sample!.at).toBe(START);
  expect(sample!.cpu).toBeGreaterThanOrEqual(PACE_SLICE_MS);
  expect(sample!.wall).toBeGreaterThan(0);
});

test('process peaks retain independent start times even across a missed CPU tick', () => {
  const samples = parsePace(
    [
      '1000 300 300',
      'start true 1300 2400.5',
      'start true 4300 2.0',
      'start git 1301 10.0',
      '7000 300 300',
      'start git 7300 4500.0',
      'start true 7300',
    ].join('\n'),
  );
  expect(hostEvidence(samples, null).processStarts).toEqual({
    true: { at: 1300, ms: 2400.5 },
    git: { at: 7300, ms: 4500 },
  });
  expect(worstStretch(samples)).toBeNull();
});

test('a timeout and a pending start survive beside a successful peak', () => {
  const samples = parsePace(
    [
      '1000 300 300',
      'start true 1100 2.0',
      'start true 4100 pending',
      'start true 4100 30001.5 timeout',
      'start git 4200 pending',
      'start git 4200 17.',
    ].join('\n'),
    35000,
  );
  expect(hostEvidence(samples, null).unfinishedStarts).toEqual({
    true: { at: 4100, ms: 30001.5 },
    git: { at: 4200, ms: 30800 },
  });
  expect(hostEvidence(samples, null).processStarts).toEqual({
    true: { at: 1100, ms: 2 },
    git: null,
  });
});

test.each([1, 4])(
  'an 11 s launch preserves the CPU verdict at %ix slowdown',
  (slowdown) => {
    const cpu = Array.from(
      { length: 5 },
      (_, i) => `${1000 + i * 3300} ${300 * slowdown} 300`,
    );
    const baseline = parsePace(cpu.join('\n'));
    const measured = parsePace(
      [
        cpu[0],
        'start true 1300 pending',
        ...cpu.slice(1),
        'start true 1300 11000.0',
      ].join('\n'),
    );
    expect(hostEvidence(measured, null).processStarts.true).toEqual({
      at: 1300,
      ms: 11000,
    });
    expect(measured.map((sample) => sample.at)).toEqual(
      baseline.map((sample) => sample.at),
    );
    expect(worstStretch(measured)).toEqual(worstStretch(baseline));
    expect(starved(worstStretch(baseline))).toBe(slowdown === 4);
    expect(starved(worstStretch(measured))).toBe(
      starved(worstStretch(baseline)),
    );
  },
);

test('a stalled spawn and a failing command leave the CPU sampler independent', async () => {
  const dir = testTempDir('host-pace-');
  const file = join(dir, 'pace');
  const preload = join(dir, 'stall.cjs');
  writeFileSync(
    preload,
    `
    const cp = require('node:child_process');
    const { syncBuiltinESMExports } = require('node:module');
    const original = cp.spawn;
    let first = true;
    cp.spawn = (cmd, args, options) => {
      if (cmd === 'true') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 11000);
      }
      if (cmd === 'git') {
        if (!first) return original('/bin/sleep', ['20'], options);
        first = false;
        return original('/usr/bin/false', [], options);
      }
      return original(cmd,args,options);
    };
    syncBuiltinESMExports();
  `,
  );
  vi.stubEnv('NODE_OPTIONS', '--require "' + preload + '"');
  let stop;
  try {
    stop = startPace(file, 60000);
  } finally {
    vi.unstubAllEnvs();
  }
  const deadline = Date.now() + 20000;
  let log = '';
  while (Date.now() < deadline) {
    if (existsSync(file)) log = readFileSync(file, 'utf8');
    if (
      log.includes(' failed') &&
      log.match(/start true \d+ \d+\.\d+/) &&
      log.match(/start git \d+ pending/g)?.length === 2
    )
      break;
    await new Promise((done) => setTimeout(done, 100));
  }
  const samples = stop();
  const evidence = hostEvidence(samples, null);
  expect(evidence.processStarts.true?.ms).toBeGreaterThanOrEqual(11000);
  expect(evidence.processStarts.git).toBeNull();
  expect(log.match(/start git \d+ failed/g)).toHaveLength(1);
  expect(log.match(/start git \d+ pending/g)).toHaveLength(2);
  expect(evidence.unfinishedStarts?.git?.ms).toBeGreaterThan(PACE_INTERVAL_MS);
  const blocked = evidence.processStarts.true!;
  expect(
    samples.some(
      (sample) => sample.at > blocked.at && sample.at < blocked.at + 11000,
    ),
  ).toBe(true);
});

test('the probe records a timeout and kills its next pending child on stop', async () => {
  const dir = testTempDir('host-pace-');
  const file = join(dir, 'pace');
  const preload = join(dir, 'hold.cjs');
  const pidFile = join(dir, 'held');
  writeFileSync(
    preload,
    `
    const cp = require('node:child_process');
    const original = cp.spawn;
    let first = true;
    cp.spawn = (cmd, args, options) => {
      if (cmd !== 'git') return original(cmd, args, options);
      if (first) {
        first = false;
        return original('/bin/sleep', ['20'], { ...options, timeout: 100 });
      }
      const held = original('/bin/sleep', ['20'], options);
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(held.pid));
      return held;
    };
    require('node:module').syncBuiltinESMExports();
  `,
  );
  const script = fileURLToPath(new URL('../host-pace.ts', import.meta.url));
  const probe = spawn(
    process.execPath,
    ['--require', preload, script, file, '60000', String(process.pid), 'git'],
    { stdio: 'ignore' },
  );
  let pid: number;
  try {
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), {
      timeout: 15000,
      interval: 100,
    });
    pid = Number(readFileSync(pidFile, 'utf8'));
    expect(process.kill(pid, 0)).toBe(true);
    const log = readFileSync(file, 'utf8');
    const timeout = /^start git (\d+) (\d+\.\d+) timeout$/m.exec(log);
    expect(timeout).toBeTruthy();
    const at = Number(timeout![1]);
    const ms = Number(timeout![2]);
    expect(ms).toBeGreaterThan(0);
    const samples = parsePace('1000 300 300\n' + timeout![0]);
    expect(hostEvidence(samples, null).unfinishedStarts?.git).toEqual({
      at,
      ms,
    });
  } finally {
    probe.kill();
  }
  await vi.waitFor(
    () =>
      expect(() => process.kill(pid, 0)).toThrowError(
        expect.objectContaining({ code: 'ESRCH' }),
      ),
    { timeout: 5000, interval: 100 },
  );
});

test('the real sampler measures until it is stopped, and then writes nothing more', async () => {
  const file = join(testTempDir('host-pace-'), 'pace');
  const stop = startPace(file, 60_000);
  // Two samples, however slowly a busy host runs the sampler.
  const read = () => {
    try {
      return parsePace(readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
  };
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const samples = read();
    if (
      samples.length >= 2 &&
      samples[0]?.starts?.true &&
      samples[0]?.starts?.git
    )
      break;
    await new Promise((done) => setTimeout(done, 100));
  }
  const samples = stop();
  expect(samples.length).toBeGreaterThanOrEqual(2);
  expect(hostEvidence(samples, null).processStarts).toMatchObject({
    true: { at: expect.any(Number), ms: expect.any(Number) },
    git: { at: expect.any(Number), ms: expect.any(Number) },
  });
  for (const sample of samples)
    expect(sample.cpu).toBeGreaterThanOrEqual(PACE_SLICE_MS);
  await new Promise((done) => setTimeout(done, PACE_INTERVAL_MS + 1_000));
  expect(parsePace(readFileSync(file, 'utf8'))).toHaveLength(samples.length);
});

test('a sampler that cannot write measures nothing and fails nothing', async () => {
  const stop = startPace(
    join(testTempDir('host-pace-'), 'gone', 'pace'),
    60_000,
  );
  await new Promise((done) => setTimeout(done, 300));
  expect(stop()).toEqual([]);
});

test('a sampler whose parent is gone ends by itself', async () => {
  const folder = testTempDir('host-pace-');
  const file = join(folder, 'pace');
  const pidFile = join(folder, 'pid');
  const script = fileURLToPath(new URL('../host-pace.ts', import.meta.url));
  // A parent that starts the sampler, waits for its first sample, says its
  // pid and exits.
  const parent = spawn(
    process.execPath,
    [
      '-e',
      `const { spawn } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', ${JSON.stringify(script)}, ${JSON.stringify(file)}, '60000', String(process.pid)], { stdio: 'ignore', detached: true });
child.unref();
const waited = setInterval(() => {
  if (!existsSync(${JSON.stringify(file)})) return;
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  clearInterval(waited);
}, 20);`,
    ],
    { stdio: 'ignore' },
  );
  await new Promise((done) => parent.on('exit', done));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // It looks at its parent before each sample, a few seconds apart.
  const deadline = Date.now() + 20_000;
  while (alive() && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 100));
  expect(alive()).toBe(false);
});

test('a sampler whose parent ended before it started ends without measuring', async () => {
  const file = join(testTempDir('host-pace-'), 'pace');
  const script = fileURLToPath(new URL('../host-pace.ts', import.meta.url));
  // Not a parent of the sampler: the pid of a process that has ended.
  const ended = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((done) => ended.on('exit', done));
  const child = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      script,
      file,
      '60000',
      String(ended.pid),
    ],
    { stdio: 'ignore' },
  );
  const code = await new Promise((done) => child.on('exit', done));
  expect(code).toBe(0);
  expect(existsSync(file)).toBe(false);
});

test('the sampler refuses to start without a file, a time limit and its parent', () => {
  const script = fileURLToPath(new URL('../host-pace.ts', import.meta.url));
  const file = join(testTempDir('host-pace-'), 'pace');
  writeFileSync(file, '');
  return new Promise<void>((done) => {
    const child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        script,
        file,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('exit', (code) => {
      expect(code).toBe(2);
      expect(stderr).toBe(
        'usage: node host-pace.ts <file> <max ms> <parent pid>\n',
      );
      expect(readFileSync(file, 'utf8')).toBe('');
      done();
    });
  });
});

test('a 14.9 second test covers ten seconds even when only three whole intervals fit', () => {
  const samples = steady(12, 1);
  const start = START + 10_000;
  const end = start + 14_891;
  const stretch = worstTestStretch(samples, [{ start, ms: end - start }]);
  expect(stretch?.slowdown).toBe(1);
  expect(stretch!.from).toBeGreaterThanOrEqual(start);
  expect(stretch!.to).toBeLessThanOrEqual(end);
  expect(stretch!.to - stretch!.from).toBeGreaterThanOrEqual(STARVED_WINDOW_MS);
});

test('steady starvation still counts when a short test starts between slices', () => {
  const test = { start: START + 1100, ms: 12500 };
  expect(starved(worstTestStretch(steady(8, 3.5), [test]))).toBe(true);
});

test('a single long slice can starve a test even without a following sample', () => {
  const samples = [{ at: START, cpu: 300, wall: 25800 }];
  expect(
    worstTestStretch(samples, [{ start: START, ms: 27000 }])?.slowdown,
  ).toBe(86);
  expect(
    worstTestStretch(samples, [{ start: START + 24000, ms: 27000 }]),
  ).toBeNull();
});

test('macOS pressure, swapped bytes and the busiest disk interval survive the sampler file', () => {
  const read = (n: number) =>
    hostCounters('darwin', (path) => {
      if (path.endsWith('sysctl')) return '2';
      if (path.endsWith('vm_stat'))
        return (
          'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nSwapins: ' +
          n +
          '.\nSwapouts: ' +
          n * 2 +
          '.'
        );
      return '"Operations (Read)"=' + n + ',"Total Time (Read)"=' + n * 2000000;
    });
  const samples = parsePace(
    [1, 3]
      .map(
        (n) => START + n * 3000 + ' 300 300 ' + JSON.stringify(read(n)) + '\n',
      )
      .join(''),
  );
  expect(hostEvidence(samples, null)).toMatchObject({
    pressure: ['warning'],
    swapIn: 32768,
    swapOut: 65536,
    diskWaitMs: 2,
    ioWaitPct: null,
  });
});

test('the record distinguishes pressure during the slowest stretch from pressure later', () => {
  const samples = steady(8, 1);
  samples[0]!.counters = { pressure: 'normal', swapOut: 10 };
  samples[1]!.counters = { pressure: 'warning', swapOut: 30 };
  samples[3]!.counters = { pressure: 'normal', swapOut: 30 };
  samples[7]!.counters = { pressure: 'critical', swapOut: 100 };
  expect(
    hostEvidence(samples, { from: START, to: START + 10000, slowdown: 3 }),
  ).toMatchObject({
    swapOut: 90,
    duringSlowest: { pressure: ['normal', 'warning'], swapOut: 20 },
  });
});

test('Linux counter resets and missing probes leave gaps in the evidence', () => {
  const counters = hostCounters('linux', (path) => {
    if (path.endsWith('stat') && !path.endsWith('vmstat'))
      return 'cpu  40 0 10 40 10 0 0 0';
    if (path.endsWith('vmstat')) return 'pswpin 10\npswpout 20';
    return 'some avg10=1.20 avg60=0.00 avg300=0.00 total=10';
  });
  const samples = steady(3, 1);
  samples[0]!.counters = counters;
  samples[1]!.counters = {
    ...counters,
    ticks: 200,
    waitTicks: 30,
    swapOut: 1,
    swapIn: 15,
  };
  samples[2]!.counters = hostCounters('linux', () => {
    throw new Error('unavailable');
  });
  expect(hostEvidence(samples, null)).toMatchObject({
    pressure: ['1.20'],
    swapIn: 5,
    swapOut: null,
    ioWaitPct: 20,
    diskWaitMs: null,
  });
});

test('a gap overlapping a test counts even if the test starts in the gap', () => {
  const samples = steady(2, 1);
  samples[1]!.at += 40000;
  expect(
    starved(worstTestStretch(samples, [{ start: START + 100, ms: 30100 }])),
  ).toBe(true);
  expect(
    starved(worstTestStretch(samples, [{ start: START + 1000, ms: 19000 }])),
  ).toBe(true);
});

test('a partial report keeps coverage for a killed test and short suites', () => {
  const samples = steady(20, 1);
  for (const sample of samples.slice(10)) sample.at += 60000;
  const passed = { start: START, ms: 16000 };
  expect(starved(worstTestStretch(samples, [passed], true))).toBe(true);
  expect(
    starved(worstTestStretch(samples, [{ ...passed, failed: true }], true)),
  ).toBe(false);
  expect(
    starved(
      worstTestStretch(
        samples,
        [{ start: START, ms: 5000, failed: true }],
        true,
      ),
    ),
  ).toBe(true);
  expect(
    worstTestStretch(steady(12, 1), [{ start: START, ms: 200 }])?.slowdown,
  ).toBe(1);
  expect(
    starved(
      worstTestStretch(steady(8, 30), [{ start: START + 100, ms: 30000 }]),
    ),
  ).toBe(true);
  expect(
    starved(
      worstTestStretch(steady(8, 5), [{ start: START + 100, ms: 15500 }]),
    ),
  ).toBe(true);
});

test('a final long slice survives a probe cut short on shutdown', () => {
  const text = START + ' 25300 300\ncounters ' + START + ' {"swapIn":';
  expect(parsePace(text)).toEqual([{ at: START, wall: 25300, cpu: 300 }]);
  expect(parsePace(text + '10}\n')[0]?.counters).toEqual({ swapIn: 10 });
});

test('the slow slice uses its preceding counter reading and excludes later activity', () => {
  const samples = steady(3, 1);
  samples[0]!.counters = { swapOut: 10, operations: 10, diskNs: 0 };
  samples[1]!.wall = 20000;
  samples[1]!.counters = { swapOut: 30, operations: 11, diskNs: 5000000 };
  samples[2]!.at += 20000;
  samples[2]!.counters = { swapOut: 1030, operations: 12, diskNs: 905000000 };
  const from = samples[1]!.at;
  const to = from + 20000;
  for (const readings of [samples, samples.slice(0, 2)]) {
    expect(
      hostEvidence(readings, { from, to, slowdown: 60 }).duringSlowest,
    ).toMatchObject({ swapOut: 20, diskWaitMs: 5 });
  }
});

test('only completed slow probes under critical pressure qualify, even without swap counters', () => {
  const samples = steady(5, 2.3);
  samples[0]!.counters = { pressure: 'critical' };
  samples[0]!.starts = { true: { at: START, ms: 999 } };
  expect(memoryStarvation(hostEvidence(samples, null))).toBeUndefined();
  samples[0]!.stalled = { git: { at: START, ms: 30000 } };
  expect(memoryStarvation(hostEvidence(samples, null))).toBeUndefined();
  samples[0]!.starts.true!.ms = 1000;
  expect(memoryStarvation(hostEvidence(samples, null))).toContain(
    'memory pressure',
  );
  for (const pressure of ['warning', '1.20', undefined]) {
    samples[0]!.counters = { pressure };
    expect(memoryStarvation(hostEvidence(samples, null))).toBeUndefined();
  }
});

test('the private memory snapshot groups short names by total resident size', () => {
  const top = largestResidents('  200 worker\n 350 editor\n 200 worker\n');
  expect(top).toEqual([
    { name: 'worker', count: 2, rssKiB: 400 },
    { name: 'editor', count: 1, rssKiB: 350 },
  ]);
  const samples = parsePace(
    '1000 300 300\nresidents ' + JSON.stringify(top) + '\n',
  );
  expect(samples[0]!.residents).toEqual(top);
  expect(JSON.stringify(hostEvidence(samples, null))).not.toContain('worker');
});

test('a truncated private line leaves the five largest resident groups intact', () => {
  const top = largestResidents(
    '1 one\n3 three\n2 two\n6 six\n4 four\n5 five\n',
  );
  expect(top.map((group) => group.name)).toEqual([
    'six',
    'five',
    'four',
    'three',
    'two',
  ]);
  const samples = parsePace(
    '1000 300 300\nresidents ' + JSON.stringify(top) + '\nresidents [{',
  );
  expect(samples[0]!.residents).toEqual(top);
});

test('the footprint ranking stays in private diagnostics even after a partial write', () => {
  const footprints = [{ name: 'worker', system: true, bytes: 123456, pid: 42 }];
  const samples = parsePace(
    '1000 300 300\nfootprints ' +
      JSON.stringify(footprints) +
      '\nfootprints [{',
  );
  expect(samples[0]!.footprints).toEqual(footprints);
  expect(JSON.stringify(hostEvidence(samples, null))).not.toContain('worker');
});

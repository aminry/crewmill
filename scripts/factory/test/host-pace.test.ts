import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import {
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
  while (read().length < 2 && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 100));
  const samples = stop();
  expect(samples.length).toBeGreaterThanOrEqual(2);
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

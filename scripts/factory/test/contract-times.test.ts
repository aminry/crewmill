import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  ALERT_SHARE,
  CONTRACT_TIMES,
  contractTimeAlerts,
  contractTimesLines,
  LIST_SHARE,
  nearLimit,
  parseTestTimes,
  readTestTimes,
  recordTestTimes,
  RUNS_KEPT,
  slowSubject,
  TEST_TIME_PREFIX,
  type TestTime,
} from '../contract-times.ts';
import TestTimesReporter from '../../testing/test-times-reporter.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(
      new URL(`./fixtures/contract-times/${name}`, import.meta.url),
    ),
    'utf8',
  );
const FILE = 'scripts/factory/contract/watch.test.ts';
const PROJECT = { repo: 'owner/example', context: 'Contract: project 1' };
const line = (fields: Record<string, unknown>) =>
  `${TEST_TIME_PREFIX}${JSON.stringify({ file: FILE, name: 'a test', ms: 10, timeoutMs: 30_000, state: 'passed', ...fields })}\n`;
const times = (entries: Record<string, number>, timeoutMs = 30_000) =>
  new Map<string, TestTime>(
    Object.entries(entries).map(([name, ms]) => [
      `${FILE} > ${name}`,
      { ms, timeoutMs },
    ]),
  );
/** Records one run per entry, a minute apart. */
function record(
  root: string,
  runs: readonly ReadonlyMap<string, TestTime>[],
  project = PROJECT,
) {
  runs.forEach((one, index) =>
    recordTestTimes(
      root,
      project,
      {
        at: new Date(Date.UTC(2026, 11, 25, 10, index)).toISOString(),
        head: String(index % 10).repeat(40),
        log: `run-${index}.log`,
      },
      one,
    ),
  );
}

describe('reading a run log', () => {
  test("each test's duration and limit are read from the reporter's lines of a fixture log", () => {
    expect(parseTestTimes(fixture('run.log'))).toEqual(
      new Map([
        [
          `${FILE} > the watch > sends one line`,
          { ms: 412, timeoutMs: 30_000 },
        ],
        [
          `${FILE} > the watch > routes a declared alert`,
          { ms: 19_830, timeoutMs: 30_000 },
        ],
        // A test that timed out is left out: its run is red.
        // Its own limit, and its name on one line with single spaces; a test
        // with no limit is left out.
        [
          'scripts/factory/contract/cutover.test.ts > its own limit',
          { ms: 700, timeoutMs: 1_000 },
        ],
      ]),
    );
  });

  test('a log it cannot be read from is null: none of its lines, a line of another shape, or a test outside the contract suite', () => {
    // Vitest's own output names some durations but no limit.
    expect(parseTestTimes(fixture('no-times.log'))).toBeNull();
    expect(parseTestTimes('')).toBeNull();
    expect(parseTestTimes(`${TEST_TIME_PREFIX}{not json\n`)).toBeNull();
    expect(parseTestTimes(line({ ms: 'slow' }))).toBeNull();
    expect(parseTestTimes(line({ ms: -1 }))).toBeNull();
    expect(parseTestTimes(line({ timeoutMs: 1.5 }))).toBeNull();
    expect(parseTestTimes(line({ state: 'skipped' }))).toBeNull();
    expect(parseTestTimes(line({ state: undefined }))).toBeNull();
    // More lines than one suite could have.
    expect(parseTestTimes(line({}).repeat(5001))).toBeNull();
    expect(parseTestTimes(line({}).repeat(5000))!.size).toBe(1);
    // Readable, with no test that passed: nothing to keep, but no skip.
    expect(parseTestTimes(line({ state: 'failed' }))).toEqual(new Map());
    expect(parseTestTimes(line({ name: ' ' }))).toBeNull();
    expect(
      parseTestTimes(line({ file: 'scripts/factory/test/watch.test.ts' })),
    ).toBeNull();
    expect(
      parseTestTimes(
        line({ file: 'scripts/factory/contract/../../x/watch.test.ts' }),
      ),
    ).toBeNull();
    // One bad line spoils the log, not only itself.
    expect(parseTestTimes(line({}) + line({ ms: null }))).toBeNull();
  });

  test('a line cut off by a killed step is not read, a name reported twice keeps its longest run, and a name is printable and bounded', () => {
    const cut = line({ name: 'cut', ms: 99 }).slice(0, -20);
    expect(parseTestTimes(line({ ms: 5 }) + cut)).toEqual(
      new Map([[`${FILE} > a test`, { ms: 5, timeoutMs: 30_000 }]]),
    );
    expect(
      parseTestTimes(line({ ms: 5 }) + line({ ms: 9 }) + line({ ms: 7 })),
    ).toEqual(new Map([[`${FILE} > a test`, { ms: 9, timeoutMs: 30_000 }]]));
    const [id] = parseTestTimes(
      line({ name: `\u001b[31mred\u001b[0m\n${'x'.repeat(300)}` }),
    )!.keys();
    expect(id).toBe(
      `${FILE} > ${`?[31mred?[0m ${'x'.repeat(300)}`.slice(0, 157)}...`,
    );
    expect(id!.length).toBe(FILE.length + 3 + 160);
  });
});

describe('the record', () => {
  test(`keeps the last ${RUNS_KEPT} runs per project, aligned by run, and drops a test no kept run reported`, () => {
    const root = testTempDir('contract-times-');
    record(root, [
      times({ gone: 100, stays: 1_000 }),
      ...Array.from({ length: RUNS_KEPT }, (_, index) =>
        times({ stays: 2_000 + index, ...(index === 3 ? { late: 50 } : {}) }),
      ),
    ]);
    record(root, [times({ other: 5 })], {
      repo: 'owner/second',
      context: 'Contract: project 2',
    });
    const state = readTestTimes(root);
    const first = state.projects['owner/example']!;
    expect(first.runs).toHaveLength(RUNS_KEPT);
    expect(first.runs[0]!.log).toBe('run-1.log');
    expect(Object.keys(first.tests).sort()).toEqual([
      `${FILE} > late`,
      `${FILE} > stays`,
    ]);
    expect(first.tests[`${FILE} > stays`]!.ms).toEqual(
      Array.from({ length: RUNS_KEPT }, (_, index) => 2_000 + index),
    );
    expect(first.tests[`${FILE} > late`]!.ms).toEqual(
      Array.from({ length: RUNS_KEPT }, (_, index) =>
        index === 3 ? 50 : null,
      ),
    );
    expect(state.projects['owner/second']!.tests).toEqual({
      [`${FILE} > other`]: { timeoutMs: 30_000, ms: [5] },
    });
    expect(statSync(join(root, CONTRACT_TIMES)).mode & 0o777).toBe(0o600);
  });

  test('a test is judged against the limit of its latest run, and a project keeps its latest place', () => {
    const root = testTempDir('contract-times-');
    record(root, [
      times({ raised: 20_000 }),
      times({ raised: 21_000 }, 60_000),
    ]);
    record(root, [times({ raised: 1 }, 60_000)], {
      ...PROJECT,
      context: 'Contract: project 3',
    });
    expect(nearLimit(readTestTimes(root), 0)).toMatchObject([
      {
        context: 'Contract: project 3',
        maxMs: 21_000,
        timeoutMs: 60_000,
        runs: 3,
        of: 3,
      },
    ]);
  });

  test('a damaged test entry is dropped and the others are kept', () => {
    const root = testTempDir('contract-times-');
    record(root, [times({ fine: 1, damaged: 2 })]);
    const state = readTestTimes(root);
    state.projects['owner/example']!.tests[`${FILE} > damaged`]!.ms = [1, 2, 3];
    writeFileSync(join(root, CONTRACT_TIMES), JSON.stringify(state));
    record(root, [times({ fine: 3 })]);
    expect(readTestTimes(root).projects['owner/example']!.tests).toEqual({
      [`${FILE} > fine`]: { timeoutMs: 30_000, ms: [1, 3] },
    });
  });

  test('a project not among the current ones is dropped, and the others are kept', () => {
    const root = testTempDir('contract-times-');
    const second = { repo: 'owner/second', context: 'Contract: project 2' };
    record(root, [times({ one: 1 })]);
    record(root, [times({ two: 2 })], second);
    expect(Object.keys(readTestTimes(root).projects).sort()).toEqual([
      'owner/example',
      'owner/second',
    ]);
    recordTestTimes(
      root,
      second,
      { at: '2026-12-25T11:00:00Z', head: 'e'.repeat(40), log: 'x.log' },
      times({ two: 3 }),
      ['owner/second'],
    );
    expect(Object.keys(readTestTimes(root).projects)).toEqual(['owner/second']);
  });

  test('a write that fails leaves no temp file and throws', () => {
    const root = testTempDir('contract-times-');
    mkdirSync(join(root, CONTRACT_TIMES, 'x'), { recursive: true });
    expect(() => record(root, [times({ one: 1 })])).toThrow();
    expect(readdirSync(root).filter((name) => name !== CONTRACT_TIMES)).toEqual(
      [],
    );
  });

  test('an unreadable record starts again', () => {
    const root = testTempDir('contract-times-');
    writeFileSync(join(root, CONTRACT_TIMES), '{"version":2}');
    expect(readTestTimes(root)).toEqual({ version: 1, projects: {} });
    record(root, [times({ one: 1 })]);
    expect(Object.keys(readTestTimes(root).projects)).toEqual([
      'owner/example',
    ]);
  });
});

describe('what the lead is shown', () => {
  /** Four runs: `creeping` peaks at 19.5 s of 30 s (65%), `close` at 25 s (83%). */
  function creeping() {
    const root = testTempDir('contract-times-');
    record(root, [
      times({ creeping: 7_000, close: 9_000, steady: 2_000 }),
      times({ creeping: 19_500, close: 25_000, steady: 2_100 }),
      times({ creeping: 12_000, close: 14_000, steady: 2_000 }),
      times({ creeping: 9_000, steady: 1_900 }),
    ]);
    return root;
  }

  test(`crewmill status lists each test over ${LIST_SHARE * 100}% of its limit at its slowest, with its median and maximum, the closest first`, () => {
    expect(contractTimesLines(creeping())).toEqual([
      `Contract tests near their time limit (slowest of the last ${RUNS_KEPT} runs over 60%): 2`,
      `Contract: project 1: ${FILE} > close: slowest 25 s, median 14 s of its 30 s limit (83%) in 3 of 4 runs`,
      `Contract: project 1: ${FILE} > creeping: slowest 19.5 s, median 10.5 s of its 30 s limit (65%) in 4 of 4 runs`,
    ]);
    // At 60% exactly, or with nothing kept, nothing is listed; at 80%
    // exactly, nothing is alerted.
    const root = testTempDir('contract-times-');
    expect(contractTimesLines(root)).toEqual([]);
    record(root, [times({ edge: 18_000 })]);
    expect(contractTimesLines(root)).toEqual([]);
    record(root, [times({ edge: 24_000 })]);
    expect(contractTimesLines(root)).toHaveLength(2);
    expect(contractTimeAlerts(root)).toEqual([]);
  });

  test(`the watch has one line per test over ${ALERT_SHARE * 100}%, naming only its file, with a subject that stays the test's`, () => {
    const root = creeping();
    const subject = slowSubject('owner/example', `${FILE} > close`);
    expect(subject).toMatch(/^contract-test:[0-9a-f]{12}$/);
    expect(contractTimeAlerts(root)).toEqual([
      `ACTION contract-test-slow ${subject} slow 83 Contract: project 1: a test in ${FILE} took 25 s of its 30 s limit at its slowest of the last 4 runs (median 14 s); crewmill status names it: file it as flaky before it fails`,
    ]);
    // Another run and another place in the registry keep its subject.
    record(root, [times({ close: 28_000 })], {
      ...PROJECT,
      context: 'Contract: project 2',
    });
    expect(contractTimeAlerts(root)[0]).toMatch(
      new RegExp(
        `^ACTION contract-test-slow ${subject} slow 93 Contract: project 2: `,
      ),
    );
  });
});

describe('the reporter', () => {
  test('prints children for failures and passes over half the limit only', () => {
    const reporter = new TestTimesReporter();
    const written: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      for (const [name, state, duration, timeout] of [
        ['half', 'passed', 500, 1000],
        ['over', 'passed', 501, 1000],
        ['failure', 'failed', 1, 1000],
        ['unlimited', 'passed', 501, 0],
        ['unlimited failure', 'failed', 1, 0],
      ] as const) {
        reporter.onTestCaseResult({
          module: { relativeModuleId: FILE },
          fullName: name,
          options: { timeout },
          result: () => ({ state }),
          diagnostic: () => ({ duration }),
          meta: () => ({
            contractChildren: [{ api: 'spawnSync', ms: 1, importMs: 1 }],
          }),
        } as unknown as Parameters<TestTimesReporter['onTestCaseResult']>[0]);
      }
    } finally {
      process.stdout.write = write;
    }
    expect(parseTestTimes(written.join(''))).toEqual(
      new Map([
        [`${FILE} > half`, { ms: 500, timeoutMs: 1000 }],
        [`${FILE} > over`, { ms: 501, timeoutMs: 1000 }],
      ]),
    );
    const children = written.filter((line) =>
      line.startsWith('contract child times: '),
    );
    expect(children).toEqual(
      ['over', 'failure', 'unlimited failure'].map(
        (name) =>
          `contract child times: ${JSON.stringify({ file: FILE, name, children: [{ api: 'spawnSync', ms: 1, importMs: 1 }] })}\n`,
      ),
    );
  });

  test('writes one line per finished test, which the record reads back', () => {
    const written: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    const reporter = new TestTimesReporter();
    const testCase = (
      name: string,
      state: string,
      duration: number | undefined,
      timeout = 30_000,
    ) =>
      ({
        module: { relativeModuleId: FILE },
        fullName: name,
        options: { timeout },
        meta: () => ({}),
        result: () => ({ state }),
        diagnostic: () =>
          duration === undefined
            ? undefined
            : { duration, startTime: 1780000000000 },
      }) as unknown as Parameters<TestTimesReporter['onTestCaseResult']>[0];
    try {
      reporter.onTestCaseResult(testCase('suite > passes', 'passed', 12.6));
      reporter.onTestCaseResult(testCase('times out', 'failed', 5_001, 5_000));
      reporter.onTestCaseResult(testCase('skipped', 'skipped', 0));
      reporter.onTestCaseResult(testCase('no diagnostic', 'passed', undefined));
    } finally {
      process.stdout.write = write;
    }
    expect(written).toHaveLength(2);
    expect(JSON.parse(written[1]!.slice(TEST_TIME_PREFIX.length))).toEqual({
      file: FILE,
      name: 'times out',
      start: 1780000000000,
      ms: 5_001,
      timeoutMs: 5_000,
      state: 'failed',
    });
    // The failed one is read and left out.
    expect(parseTestTimes(written.join(''))).toEqual(
      new Map([[`${FILE} > suite > passes`, { ms: 13, timeoutMs: 30_000 }]]),
    );
  });
});

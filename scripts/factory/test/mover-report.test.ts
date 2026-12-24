// The pull request mover's measurement (issue 3): its requests and actions
// from pr-mover.json, and the messages delivered to the lead from the
// lead-message ledger, over the last days.
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import {
  readLeadMessages,
  recordLeadMessage,
  sentKind,
} from '../lead-messages.ts';
import { factoryPaths } from '../log.ts';
import { moverReport } from '../mover-report.ts';
import {
  HOURS_KEPT,
  prMoverPass,
  readMoverFile,
  type MoverPulls,
} from '../pr-mover.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const NOW = new Date('2027-01-01T00:30:00Z');

function home() {
  const root = testTempDir('mover-report-');
  const hours = {
    // Before the window, and so not counted.
    '2026-12-24T23': { passes: 30, requests: 900 },
    '2026-12-25T00': { passes: 30, requests: 40, actions: { ask: 2 } },
    '2026-12-28T14': {
      passes: 28,
      requests: 250,
      actions: { ask: 1, stalled: 1, tell: 3 },
    },
    '2026-12-31T23': { passes: 30, requests: 6 },
  };
  writeFileSync(
    join(root, 'pr-mover.json'),
    JSON.stringify({ v: 1, prs: {}, passes: [], hours }),
  );
  const at = (iso: string) => new Date(iso);
  recordLeadMessage(root, 'watch', ['pr-stalled'], at('2026-12-24T23:59:00Z'));
  recordLeadMessage(
    root,
    'watch',
    ['pr-stalled', 'job-failing'],
    at('2026-12-25T10:00:00Z'),
  );
  recordLeadMessage(root, 'send', ['decision'], at('2026-12-28T09:00:00Z'));
  recordLeadMessage(root, 'send', ['blocked'], at('2026-12-31T23:59:00Z'));
  // The hour now is not whole yet.
  recordLeadMessage(root, 'send', ['decision'], at('2027-01-01T00:10:00Z'));
  return root;
}

test('the last days: requests against the hourly quota, actions, and lead messages by day and kind', () => {
  const root = home();
  expect(moverReport({ root }, NOW, 7)).toBe(
    [
      'Pull request mover, 2026-12-25T00:00Z to 2027-01-01T00:00Z (7 days)',
      'Mover passes: 88, in 3 of 168 hours',
      'GitHub requests: 296, 1.8 an hour (0.04% of the 5000 an hour); at most 250 in 2026-12-28T14:00Z (5.00%)',
      'Mover actions: 7 (ask 3, tell 3, stalled 1)',
      'Lead messages: 3, 0.4 a day (watch 1, crewmill send 2)',
      'Lead messages by UTC day (the first and last can be partial): 2026-12-25 1, 2026-12-26 0, 2026-12-27 0, 2026-12-28 1, 2026-12-29 0, 2026-12-30 0, 2026-12-31 1',
      'Lead message lines by kind: blocked 1, decision 1, job-failing 1, pr-stalled 1',
      '',
    ].join('\n'),
  );
  expect(
    moverReport({ root: testTempDir('mover-report-empty-') }, NOW, 1),
  ).toBe(
    `${[
      'Pull request mover, 2026-12-31T00:00Z to 2027-01-01T00:00Z (1 day)',
      'Mover passes: 0, in 0 of 24 hours',
      'GitHub requests: no pass recorded',
      'Mover actions: 0 (none)',
      'Lead messages: 0, 0.0 a day (watch 0, crewmill send 0)',
      'Lead messages by UTC day (the first and last can be partial): 2026-12-31 0',
      'Lead message lines by kind: none',
    ].join('\n')}\n`,
  );
});

test('a window that does not start at midnight counts its messages by UTC day, the partial ones included', () => {
  const root = home();
  expect(
    moverReport({ root }, new Date('2027-01-01T05:30:00Z'), 1).split('\n')[5],
  ).toBe(
    'Lead messages by UTC day (the first and last can be partial): 2026-12-31 1, 2027-01-01 1',
  );
});

test('eight whole days and the current hour are kept, so an eight-day report has every hour', () => {
  const root = testTempDir('mover-hours-');
  const now = Date.parse('2027-01-09T00:30:00Z');
  const hours = Object.fromEntries(
    Array.from({ length: 300 }, (_, i) => [
      new Date(now - i * 3_600_000).toISOString().slice(0, 13),
      { passes: 1, requests: 1 },
    ]),
  );
  writeFileSync(
    join(root, 'pr-mover.json'),
    JSON.stringify({ v: 1, prs: {}, passes: [], hours }),
  );
  const paths = factoryPaths({ FACTORY_HOME: root });
  prMoverPass({
    paths,
    state: current(paths),
    now: new Date(now),
    run: () => ({ code: 0, stdout: '', stderr: '' }),
    // No pull request is open, so none is read.
    pulls: () => ({}) as MoverPulls,
    ask: () => {
      throw new Error('no review is asked');
    },
    reviews: () => [],
    delivered: () => undefined,
    out: () => {},
  });
  const kept = Object.keys(readMoverFile(paths).file.hours);
  expect(kept).toHaveLength(HOURS_KEPT);
  expect(kept[0]).toBe('2027-01-01T00');
  expect(moverReport(paths, new Date(now), 8)).toContain(
    'Mover passes: 192, in 192 of 192 hours',
  );
});

test('the ledger spans months, skips a damaged line, and keeps only bounded kinds', () => {
  const root = testTempDir('lead-ledger-');
  recordLeadMessage(
    root,
    'watch',
    ['pr-stalled', 'Not A Kind', 'x'.repeat(60)],
    new Date('2026-12-31T23:00:00Z'),
  );
  writeFileSync(
    join(root, 'lead-messages-2027-01.jsonl'),
    '{damaged\n{"at":"2027-01-01T01:00:00.000Z","via":"mail","kinds":[]}\n',
  );
  recordLeadMessage(root, 'send', ['owner'], new Date('2027-01-01T02:00:00Z'));
  expect(
    readLeadMessages(
      root,
      new Date('2026-12-31T00:00:00Z'),
      new Date('2027-01-02T00:00:00Z'),
    ),
  ).toEqual([
    { at: '2026-12-31T23:00:00.000Z', via: 'watch', kinds: ['pr-stalled'] },
    { at: '2027-01-01T02:00:00.000Z', via: 'send', kinds: ['owner'] },
  ]);
  // A ledger it cannot write is said, and never thrown.
  const said: string[] = [];
  recordLeadMessage(
    join(root, 'missing', 'deeper'),
    'send',
    ['decision'],
    new Date(),
    (line) => said.push(line),
  );
  expect(said).toHaveLength(1);
  expect(said[0]).toMatch(
    /^lead-messages: could not record a message to the lead: /,
  );
});

test('a sent message is counted by its first word, after any desk tag', () => {
  expect(sentKind('DECISION: one')).toBe('decision');
  expect(sentKind('[p-1] BLOCKED: two')).toBe('blocked');
  expect(sentKind('RECYCLE-OK item 2026')).toBe('recycle-ok');
  expect(sentKind('decision: lower case')).toBe('other');
  expect(sentKind('')).toBe('other');
});

test('crewmill mover-report prints the report, and refuses a window it does not keep', () => {
  const base = realpathSync(testTempDir('mover-report-cli-'));
  const factory = join(base, 'factory');
  mkdirSync(factory, { mode: 0o700 });
  writeFileSync(
    join(factory, 'pr-mover.json'),
    JSON.stringify({ v: 1, prs: {}, passes: [], hours: {} }),
  );
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        fileURLToPath(new URL('../factory.ts', import.meta.url)),
        'mover-report',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          VITEST: 'true',
          HOME: base,
          FACTORY_HOME: factory,
          FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
        },
      },
    );
  const week = run();
  expect(week.stderr).toBe('');
  expect(week.status).toBe(0);
  expect(week.stdout).toMatch(/^Pull request mover, .* \(7 days\)\n/);
  expect(week.stdout).toContain('Mover passes: 0, in 0 of 168 hours\n');
  expect(run('--days', '2').stdout).toContain('(2 days)');
  for (const args of [['--days', '9'], ['--days', '0'], ['--days'], ['7']]) {
    const refused = run(...args);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toBe(
      'usage: crewmill mover-report [--days <1-8>]\n',
    );
  }
});

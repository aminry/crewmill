import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  fleetSpendReportLines,
  fleetSpendStatusLine,
  parseFleetSpend,
  readFleetSpend,
  type FleetSpendDay,
} from '../fleet-spend.ts';
import { dayReport, render } from '../cost.ts';
import { statusLines } from '../status.ts';
import { emptyState } from '../fold.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { OPS_HOOKS } from '../project.ts';

const declaration = 'fleet/spend.json';
const now = new Date('2026-12-18T12:00:00Z');
const day: FleetSpendDay = {
  day: '2026-12-18',
  asOf: '2026-12-18T11:55:00Z',
  spent: 0.56,
  reserved: 0.62,
  otherSpend: 4,
  cap: 20,
  launches: 3,
};
const previousDay: FleetSpendDay = {
  day: '2026-12-17',
  asOf: '2026-12-18T00:05:00Z',
  spent: 0.37,
  reserved: 0,
  otherSpend: 0,
  cap: 45,
  launches: 1,
};

function writeReport(root: string, days: FleetSpendDay[]) {
  mkdirSync(join(root, 'fleet'), { recursive: true });
  writeFileSync(join(root, declaration), JSON.stringify({ version: 1, days }));
}

const linesFor = (root: string, days: string[]) =>
  fleetSpendReportLines(readFleetSpend(root, declaration), days).join('\n');

describe('the published spend contract', () => {
  test('reads version 1, preserving publisher amounts and per-day caps', () => {
    expect(
      parseFleetSpend(JSON.stringify({ version: 1, days: [previousDay, day] })),
    ).toEqual({
      status: 'published',
      days: new Map([
        [previousDay.day, previousDay],
        [day.day, day],
      ]),
    });
  });

  test.each([
    ['invalid date', { day: '2026-02-30' }],
    ['invalid as-of time', { asOf: '2026-12-18T25:00:00Z' }],
    ['as-of before the reported day', { asOf: '2026-12-17T23:59:59Z' }],
    ['non-UTC as-of time', { asOf: '2026-12-18T11:55:00-01:00' }],
    ['injected as-of text', { asOf: '2026-12-18T11:55:00Z\n## injected' }],
    ['negative spent', { spent: -1 }],
    ['string reserved', { reserved: '1' }],
    ['missing other spend', { otherSpend: undefined }],
    ['negative cap', { cap: -1 }],
    ['fractional launches', { launches: 1.5 }],
    ['negative launches', { launches: -1 }],
    ['overflowed launches', { launches: Number.MAX_SAFE_INTEGER + 1 }],
    ['non-finite amount', { spent: Number.POSITIVE_INFINITY }],
  ])(
    'rejects a report with %s even if another row is valid',
    (_label, patch) => {
      expect(
        parseFleetSpend(
          JSON.stringify({
            version: 1,
            days: [previousDay, { ...day, ...patch }],
          }),
        ),
      ).toEqual({ status: 'report unreadable' });
    },
  );

  test('rejects malformed snapshots, duplicate days and unsupported versions', () => {
    for (const bad of [
      '',
      'not-json',
      'null',
      '[]',
      '{"version":1,"days":[',
      JSON.stringify({ version: 1, days: [day, day] }),
      JSON.stringify({ version: 2, days: [day] }),
      JSON.stringify({ version: 1, days: {} }),
    ])
      expect(parseFleetSpend(bad)).toEqual({ status: 'report unreadable' });
    expect(parseFleetSpend('{"version":1,"days":[]}')).toEqual({
      status: 'published',
      days: new Map(),
    });
  });
});

describe('reading and rendering project-owned spend', () => {
  test('missing declaration, file or day is not published, including when the file exists but is undeclared', () => {
    const root = testTempDir('fleet-spend-');
    expect(fleetSpendStatusLine(root, now, declaration)).toBe(
      '  AWS spot fleet today (UTC): not published',
    );
    expect(linesFor(root, [day.day])).toBe(
      '## AWS spot fleet\n\nnot published\n',
    );
    writeReport(root, [previousDay]);
    expect(fleetSpendStatusLine(root, now, declaration)).toBe(
      '  AWS spot fleet today (UTC): not published',
    );
    expect(linesFor(root, [day.day])).toContain(
      'AWS spot fleet on 2026-12-18 (UTC): not published',
    );
    expect(readFleetSpend(root, undefined)).toEqual({
      status: 'not published',
    });
    expect(
      fleetSpendStatusLine(root, new Date('2026-12-17T12:00:00Z'), undefined),
    ).toBe('  AWS spot fleet today (UTC): not published');
  });

  test('malformed reports are an ordinary report diagnostic without echoing raw input', () => {
    const root = testTempDir('fleet-spend-');
    mkdirSync(join(root, 'fleet'));
    writeFileSync(
      join(root, declaration),
      'invalid report with arbitrary text',
    );
    expect(fleetSpendStatusLine(root, now, declaration)).toBe(
      '  AWS spot fleet today (UTC): report unreadable',
    );
    expect(linesFor(root, [day.day])).toBe(
      '## AWS spot fleet\n\nreport unreadable\n',
    );
  });

  test('rejects a symlinked report and a symlinked fleet directory', () => {
    const outside = testTempDir('fleet-outside-');
    writeReport(outside, [day]);
    const linkedFile = testTempDir('fleet-file-link-');
    mkdirSync(join(linkedFile, 'fleet'));
    symlinkSync(join(outside, declaration), join(linkedFile, declaration));
    expect(readFleetSpend(linkedFile, declaration)).toEqual({
      status: 'report unreadable',
    });
    const linkedDir = testTempDir('fleet-dir-link-');
    symlinkSync(join(outside, 'fleet'), join(linkedDir, 'fleet'));
    expect(readFleetSpend(linkedDir, declaration)).toEqual({
      status: 'report unreadable',
    });
  });

  test('rejects non-regular and oversized report files', () => {
    const directory = testTempDir('fleet-directory-');
    mkdirSync(join(directory, declaration), { recursive: true });
    expect(readFleetSpend(directory, declaration)).toEqual({
      status: 'report unreadable',
    });
    const oversized = testTempDir('fleet-oversized-');
    mkdirSync(join(oversized, 'fleet'));
    writeFileSync(join(oversized, declaration), ' '.repeat(1024 * 1024 + 1));
    expect(readFleetSpend(oversized, declaration)).toEqual({
      status: 'report unreadable',
    });
  });

  test('renders the published row with the controller total, split amounts, cap and as-of time', () => {
    const root = testTempDir('fleet-spend-');
    writeReport(root, [previousDay, day]);
    const line = fleetSpendStatusLine(root, now, declaration);
    expect(line).toBe(
      '  AWS spot fleet today (UTC): $5.18 ($0.56 spent, $0.62 reserved, $4.00 other spend; 3 launches) / $20.00 cap, as of 2026-12-18T11:55:00Z',
    );
    const status = statusLines({
      state: emptyState(),
      now,
      watch: [],
      capacity: [],
      cost: null,
      costAt: null,
      factoryMerge: null,
      fleetSpend: line,
    });
    expect(status).toContain(line);
    expect(linesFor(root, [day.day])).toContain(
      'AWS spot fleet on 2026-12-18 (UTC): $5.18 ($0.56 spent, $0.62 reserved, $4.00 other spend; 3 launches) / $20.00 cap, as of 2026-12-18T11:55:00Z',
    );
    const days = ['2026-12-16', previousDay.day, day.day];
    const multi = fleetSpendReportLines(
      readFleetSpend(root, declaration),
      days,
    );
    const rendered = render(
      days.map((date) => dayReport([], emptyState(), date)),
      'Cost',
      undefined,
      [],
      multi,
    );
    expect(rendered).toContain('## AWS spot fleet');
    expect(rendered).toContain(
      'Total $5.55 counted against daily caps across 2 of 3 days published.',
    );
    expect(rendered).toContain(
      '| 2026-12-16 | not published | - | - | - | - | - | - |',
    );
    expect(rendered).toContain(
      '| 2026-12-17 | $0.37 | $0.37 | $0.00 | $0.00 | $45.00 | 1 | 2026-12-18T00:05:00Z |',
    );
    expect(rendered).toContain(
      '| 2026-12-18 | $5.18 | $0.56 | $0.62 | $4.00 | $20.00 | 3 | 2026-12-18T11:55:00Z |',
    );
  });

  test('the status command reads a published report using the committed example project declaration', () => {
    const root = testTempDir('fleet-spend-');
    const today = new Date().toISOString().slice(0, 10);
    writeReport(root, [{ ...day, day: today, asOf: `${today}T00:00:00Z` }]);
    expect(OPS_HOOKS.fleetSpendReport).toBe(declaration);
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        join(import.meta.dirname, '../factory.ts'),
        'status',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, FACTORY_HOME: root, FACTORY_DATA: root },
        timeout: 10_000,
      },
    );
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(result.stdout).toContain(
      'AWS spot fleet today (UTC): $5.18 ($0.56 spent, $0.62 reserved, $4.00 other spend; 3 launches) / $20.00 cap',
    );
  });
});

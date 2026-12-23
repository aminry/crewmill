// The project's versioned daily AWS spot fleet report. Only the publisher
// knows how to account for spend and reserves against the fleet's budget.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ProjectFile } from './project-types.ts';

type Declaration = ProjectFile['ops']['fleetSpendReport'];

export interface FleetSpendDay {
  day: string;
  asOf: string;
  spent: number;
  reserved: number;
  otherSpend: number;
  cap: number;
  launches: number;
}

type PublishedSpend =
  | { status: 'published'; days: Map<string, FleetSpendDay> }
  | { status: 'not published' | 'report unreadable' };

const reportPath = 'fleet/spend.json';
const maxReportBytes = 1024 * 1024;
const heading = '## AWS spot fleet';

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const dollars = (value: number) => `$${value.toFixed(2)}`;
const amount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function calendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

function utcTime(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  )
    return false;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  const iso = date.toISOString();
  return value === iso || value === iso.replace(/\.000Z$/, 'Z');
}

function spendDay(value: unknown): FleetSpendDay | undefined {
  if (!object(value)) return undefined;
  const { day, asOf, spent, reserved, otherSpend, cap, launches } = value;
  if (
    !calendarDay(day) ||
    !utcTime(asOf) ||
    asOf.slice(0, 10) < day ||
    !amount(spent) ||
    !amount(reserved) ||
    !amount(otherSpend) ||
    !amount(cap) ||
    !Number.isFinite(spent + reserved + otherSpend) ||
    typeof launches !== 'number' ||
    !Number.isSafeInteger(launches) ||
    launches < 0
  )
    return undefined;
  return { day, asOf, spent, reserved, otherSpend, cap, launches };
}

/** A report is a snapshot: one invalid row makes its totals unreadable. */
export function parseFleetSpend(text: string): PublishedSpend {
  try {
    const report: unknown = JSON.parse(text);
    if (!object(report) || report.version !== 1 || !Array.isArray(report.days))
      return { status: 'report unreadable' };
    const days = new Map<string, FleetSpendDay>();
    for (const input of report.days) {
      const row = spendDay(input);
      if (!row || days.has(row.day)) return { status: 'report unreadable' };
      days.set(row.day, row);
    }
    return { status: 'published', days };
  } catch {
    return { status: 'report unreadable' };
  }
}

/** Read just the declared, fixed file under this project's home. */
export function readFleetSpend(
  root: string,
  declaration: Declaration,
): PublishedSpend {
  if (declaration === undefined) return { status: 'not published' };
  if (declaration !== reportPath) return { status: 'report unreadable' };
  try {
    // A changed producer must never direct the reader through a symlink or
    // leave it blocked on a pipe. The producer atomically replaces a regular file.
    if (!lstatSync(join(root, 'fleet')).isDirectory())
      return { status: 'report unreadable' };
    const fd = openSync(
      join(root, reportPath),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxReportBytes)
        return { status: 'report unreadable' };
      const bytes = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const read = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (read === 0) break;
        offset += read;
      }
      if (offset !== stat.size) return { status: 'report unreadable' };
      return parseFleetSpend(
        new TextDecoder('utf-8', { fatal: true }).decode(
          bytes.subarray(0, offset),
        ),
      );
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return {
      status:
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'not published'
          : 'report unreadable',
    };
  }
}

const total = (row: FleetSpendDay) => row.spent + row.reserved + row.otherSpend;

function detail(row: FleetSpendDay): string {
  return `${dollars(total(row))} (${dollars(row.spent)} spent, ${dollars(row.reserved)} reserved, ${dollars(row.otherSpend)} other spend; ${row.launches} ${row.launches === 1 ? 'launch' : 'launches'}) / ${dollars(row.cap)} cap, as of ${row.asOf}`;
}

export function fleetSpendStatusLine(
  root: string,
  now: Date,
  declaration: Declaration,
): string {
  const report = readFleetSpend(root, declaration);
  const row =
    report.status === 'published'
      ? report.days.get(now.toISOString().slice(0, 10))
      : undefined;
  return `  AWS spot fleet today (UTC): ${row ? detail(row) : report.status === 'report unreadable' ? report.status : 'not published'}`;
}

/** Markdown section for daily and weekly cost reports. Absent days stay visible. */
export function fleetSpendReportLines(
  report: PublishedSpend,
  days: string[],
): string[] {
  if (report.status !== 'published') return [heading, '', report.status, ''];
  if (days.length === 1) {
    const day = days[0]!;
    const row = report.days.get(day);
    return [
      heading,
      '',
      `AWS spot fleet on ${day} (UTC): ${row ? detail(row) : 'not published'}`,
      '',
    ];
  }
  const rows = days.map((day) => report.days.get(day));
  const published = rows.filter(
    (row): row is FleetSpendDay => row !== undefined,
  );
  if (!published.length) return [heading, '', 'not published', ''];
  const spent = published.reduce((sum, row) => sum + total(row), 0);
  const totalText = Number.isFinite(spent) ? dollars(spent) : 'unavailable';
  return [
    heading,
    '',
    `Total ${totalText} counted against daily caps across ${published.length} of ${days.length} days published.`,
    '',
    '| Day | Total | Spent | Reserved | Other spend | Cap | Launches | As of (UTC) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...days.map((day, index) => {
      const row = rows[index];
      return row
        ? `| ${day} | ${dollars(total(row))} | ${dollars(row.spent)} | ${dollars(row.reserved)} | ${dollars(row.otherSpend)} | ${dollars(row.cap)} | ${row.launches} | ${row.asOf} |`
        : `| ${day} | not published | - | - | - | - | - | - |`;
    }),
    '',
  ];
}

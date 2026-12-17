/**
 * Writes the test fixture's `state.json` and `events.jsonl` into a directory,
 * to look at the dashboard before Platform's collectors run, and for the
 * browser checks.
 *
 *   node --experimental-strip-types scripts/factory/dashboard/fixture.ts <dir> [--live] [--variant=<name>]
 *
 * With `--live`, every time moves by the same amount so the fixture's "now"
 * is the real now; without it, the times are the fixture's own, and the
 * server should run with `FACTORY_DASHBOARD_NOW` set to the printed time.
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOW } from './test/fixtures/tonight.ts';
import { VARIANTS, variant, type Variant } from './test/fixtures/variants.ts';
import { logIdOf } from './src/log.ts';
import { isEntryPoint } from '../entry-point.ts';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;

/** Moves every ISO time by `ms`, and every plain date by whole days. */
export function shift<T>(value: T, ms: number): T {
  if (typeof value === 'string') {
    if (ISO.test(value))
      return new Date(Date.parse(value) + ms)
        .toISOString()
        .replace(/\.000Z$/, 'Z') as T;
    if (DATE.test(value))
      return new Date(
        Date.parse(`${value}T12:00:00Z`) + Math.round(ms / DAY) * DAY,
      )
        .toISOString()
        .slice(0, 10) as T;
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => shift(item, ms)) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, shift(item, ms)]),
    ) as T;
  return value;
}

export function writeFixture(
  dir: string,
  live = false,
  name: Variant = 'tonight',
) {
  const delta = live ? Date.now() - NOW : 0;
  mkdirSync(dir, { recursive: true });
  const fixture = variant(name);
  if (!fixture) return new Date(NOW + delta).toISOString();
  const { state, log } = fixture;
  const logText = live
    ? log
        .trimEnd()
        .split('\n')
        .map((line) => JSON.stringify(shift(JSON.parse(line), delta)))
        .join('\n') + '\n'
    : log;
  const logPath = join(dir, 'events.jsonl');
  writeFileSync(logPath, logText);
  const shifted = shift(state, delta);
  shifted.log_offset = Buffer.byteLength(logText);
  shifted.log_id = logIdOf(statSync(logPath).ino);
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify(shifted, null, 2) + '\n',
  );
  return new Date(NOW + delta).toISOString();
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  const dir = args.find((arg) => !arg.startsWith('--'));
  const name = (args.find((arg) => arg.startsWith('--variant='))?.slice(10) ??
    'tonight') as Variant;
  if (!dir || !VARIANTS.includes(name)) {
    console.error(
      `Usage: fixture.ts <dir> [--live] [--variant=${VARIANTS.join('|')}]`,
    );
    process.exit(2);
  }
  const now = writeFixture(dir, args.includes('--live'), name);
  console.log(`Wrote the fixture to ${dir}; its now is ${now}`);
}

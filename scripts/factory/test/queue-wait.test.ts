import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import {
  judgeQueueWait,
  recordQueueWait,
  sendQueueGateAlerts,
} from '../queue-wait.ts';

const NOW = new Date('2026-12-12T12:00:00Z');
const HOUR_MS = 60 * 60_000;

function waits(rows: [minutes: number, hoursAgo: number][]) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
  rows.forEach(([minutes, hoursAgo], number) =>
    recordQueueWait(paths, {
      at: new Date(NOW.getTime() - hoursAgo * HOUR_MS).toISOString(),
      number,
      head: 'a'.repeat(40),
      minutes,
    }),
  );
  return { paths, off: join(paths.root, 'queue-gate.off') };
}
const many = (
  count: number,
  minutes: number,
  hoursAgo = 1,
): [number, number][] => Array(count).fill([minutes, hoursAgo]);

describe('the wait that turns the queue gate off', () => {
  test.each([
    ['a median exactly at the limit', [...many(5, 14), ...many(5, 16)]],
    ['waits older than a day', many(10, 60, 25)],
    ['fewer than ten waits', many(9, 60)],
  ])('leaves the gate on with %s', (_case, rows) => {
    const { paths, off } = waits(rows);
    judgeQueueWait(paths, [], NOW);
    expect(existsSync(off)).toBe(false);
  });

  test('turns it off above the limit', () => {
    const { paths, off } = waits([...many(5, 14), ...many(5, 18)]);
    judgeQueueWait(paths, [], NOW);
    expect(existsSync(off)).toBe(true);
    const sent: string[] = [];
    expect(
      sendQueueGateAlerts(paths, (message) => sent.push(message) > 0),
    ).toBe(true);
    expect(sent).toEqual([expect.stringContaining('16 min')]);
  });
});

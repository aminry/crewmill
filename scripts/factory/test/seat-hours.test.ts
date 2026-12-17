import { describe, expect, test } from 'vitest';
import { emptyState, foldLines } from '../fold.ts';
import { seatHours, seatHoursReport } from '../seat-hours.ts';

const at = (hour: number) => Date.UTC(2026, 11, 20, hour);
// The log's times carry whole seconds.
const ts = (hour: number) =>
  new Date(at(hour)).toISOString().replace('.000', '');
const set = (role: string, state: string, hour: number) =>
  JSON.stringify({
    v: 1,
    ts: ts(hour),
    by: 'collector:paseo',
    op: 'set',
    subject: `agent:${role}`,
    state,
  });
const archived = (role: string, hour: number) =>
  JSON.stringify({
    v: 1,
    ts: ts(hour),
    by: 'collector:recycle',
    op: 'note',
    subject: `agent:${role}`,
    note: 'archived 1f3dcc2a: its task is finished: issue 1 is closed',
  });
const seats = [{ seat: 'platform', second: 'platform-2' }];

describe('a seat’s hours (issue 4838)', () => {
  test('a seat works while either session works, and an archived second session adds nothing', () => {
    const hours = seatHours(
      [
        set('platform', 'working', 0),
        set('platform', 'idle', 2),
        set('platform-2', 'working', 3),
        set('platform-2', 'idle', 6),
        archived('platform-2', 7),
        set('platform', 'gone', 8),
      ],
      seats,
      at(0),
      at(10),
    );
    // Works 0-2 and 3-6, idles 2-3 and 6-8, gone 8-10.
    expect(hours.get('platform')).toEqual({ working: 5, idle: 3, gone: 2 });
  });

  test('a session’s state from before the window holds at its start, and nothing before a first reading counts', () => {
    const lines = [set('platform', 'idle', 0)];
    expect(seatHours(lines, seats, at(2), at(5)).get('platform')).toEqual({
      working: 0,
      idle: 3,
      gone: 0,
    });
    expect(
      seatHours([set('platform', 'idle', 4)], seats, at(2), at(5)).get(
        'platform',
      ),
    ).toEqual({ working: 0, idle: 1, gone: 0 });
  });

  test('an archive note leaves a first session’s state, as the baseline was measured', () => {
    expect(
      seatHours(
        [set('platform', 'idle', 0), archived('platform', 1)],
        seats,
        at(0),
        at(4),
      ).get('platform'),
    ).toEqual({ working: 0, idle: 4, gone: 0 });
  });

  test('the report gives idle builder-hours and landed pull requests per day', () => {
    const state = emptyState();
    const landed = (number: number, hour: number) =>
      JSON.stringify({
        v: 1,
        ts: ts(hour),
        by: 'collector:github',
        op: 'set',
        subject: `pr:${number}`,
        state: 'landed',
      });
    foldLines(state, [landed(1, 1), landed(2, 2), landed(3, 30)]);
    const report = seatHoursReport({
      lines: [set('platform', 'idle', 0)],
      state,
      seats,
      from: at(0),
      to: at(12),
      factoryMerged: 3,
    });
    expect(report).toContain('(0.5 days)');
    expect(report).toContain('| platform | 0.0 | 12.0 | 0.0 |');
    expect(report).toContain('Idle builder-hours per day: 24.0');
    expect(report).toContain('- product: 2, 4.0 per day');
    expect(report).toContain('- factory: 3, 6.0 per day');
  });
});

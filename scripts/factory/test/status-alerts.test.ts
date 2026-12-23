import { describe, expect, test } from 'vitest';
import { statusLines, type StatusInput } from '../status.ts';
import { NOW, subject, world, input } from './status-fixture.ts';

test('status reports a stuck desk and its replacement', () => {
  const state = world();
  const desk = subject('agent:lead', 'waiting')[1];
  const incident = {
    session: '12345678',
    account: 'antigravity-claude',
    until: '2026-12-10T13:30:00.000Z',
    observedAt: NOW.toISOString(),
  };
  state.subjects['agent:lead'] = desk;
  const input: StatusInput = {
    state,
    now: NOW,
    watch: [],
    capacity: [],
    cost: null,
    costAt: null,
    factoryMerge: null,
  };
  desk.fields.desk_limit = incident;
  expect(statusLines(input)).toContain(
    'Desk: stopped at the antigravity-claude usage limit until 2026-12-10T13:30:00.000Z.',
  );
  desk.fields.desk_limit = {
    ...incident,
    movedTo: 'claude',
    movedAt: NOW.toISOString(),
  };
  expect(statusLines(input)).toContain(
    'Desk: switched from antigravity-claude to claude at 2026-12-10T08:30:00.000Z after a usage limit.',
  );
});

describe('crewmill status', () => {
  test('shows the quarantine list, an open Actions budget incident and acknowledged alerts (issues 4922 and 4952)', () => {
    const entries = Array.from(
      { length: 12 },
      (_, n) =>
        `\`local-webkit › apps/web/e2e/local/s${n}.spec.ts › t\`: issue #${n + 1}, owner frontend-a, expires 2026-12-2${n % 10}`,
    );
    const lines = statusLines(
      input({
        mainHealth: 'Main health: green',
        quarantine: [
          'Quarantine list: 12 tests, 1 expired or expiring within 24 h',
          ...entries,
        ],
        actionsBudget:
          'Actions budget incident: open since 2026-12-17T05:45:00.000Z: Actions budget (last refused 2026-12-17T05:40:13Z); 3 per-run alerts held; one owner step',
        acks: ['review-gates-red until 2026-12-18T06:00:00.000Z: known'],
      }),
    );
    const at = lines.indexOf('Main health: green');
    expect(lines.slice(at, at + 12)).toEqual([
      'Main health: green',
      'Quarantine list: 12 tests, 1 expired or expiring within 24 h',
      ...entries.slice(0, 7).map((entry) => `  ${entry}`),
      '  ... and 5 more quarantined tests',
      'Actions budget incident: open since 2026-12-17T05:45:00.000Z: Actions budget (last refused 2026-12-17T05:40:13Z); 3 per-run alerts held; one owner step',
      'Acknowledged alerts: review-gates-red until 2026-12-18T06:00:00.000Z: known',
    ]);
  });
});

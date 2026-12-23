import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { appendLines, factoryPaths } from '../log.ts';
import {
  judgeQueueWait,
  recordQueueWait,
  sendQueueGateAlerts,
} from '../queue-wait.ts';
import { current, recordBatch, writeSnapshot } from '../state.ts';

const NOW = new Date('2026-12-12T12:00:00Z');
const HOUR_MS = 60 * 60_000;

function waits(rows: [minutes: number, hoursAgo: number][], now = NOW) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
  rows.forEach(([minutes, hoursAgo], number) =>
    recordQueueWait(paths, {
      at: new Date(now.getTime() - hoursAgo * HOUR_MS).toISOString(),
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
    expect(sent).toEqual([
      expect.stringMatching(/16 min.*No heads are mid-gate/),
    ]);
  });
});

test('a 60 minute limit leaves a 40 minute median enabled', () => {
  const { paths, off } = waits(many(10, 40));
  judgeQueueWait(paths, [], NOW, 60);
  expect(existsSync(off)).toBe(false);
});

const windows = [
  ['actions-budget-quota', '2026-12-17T04:40:00Z', '2026-12-17T07:16:00Z'],
  ['remote-test-line', '2026-12-17T10:53:00Z', '2026-12-17T11:36:00Z'],
] as const;

test.each(windows)(
  'discounts only the overlapping minutes of the recorded %s outage',
  (slug, detected, resolved) => {
    // The approval arrives five minutes before the outage starts. Queueing
    // occurs eleven minutes after recovery, so the adjusted wait is 16 minutes.
    const start = Date.parse(detected);
    const end = Date.parse(resolved);
    const queued = end + 11 * 60_000;
    const now = new Date(queued + 60_000);
    const rawMinutes = (queued - start) / 60_000 + 5;
    const { paths, off } = waits(many(10, rawMinutes, 1 / 60), now);
    expect(
      recordBatch(paths, () => ({
        drafts: [
          {
            by: 'lead:69d7e7e6',
            op: 'set',
            subject: `incident:${slug}-20261217`,
            title: 'Queue proof outage',
            state: 'resolved',
            fields: { severity: 'ci', detected, resolved_at: resolved },
          },
        ],
      })).written,
    ).toBe(true);
    judgeQueueWait(paths, [], now, 16);
    expect(existsSync(off)).toBe(false);
    judgeQueueWait(paths, [], now, 15);
    const alerts: string[] = [];
    expect(sendQueueGateAlerts(paths, (line) => alerts.push(line) > 0)).toBe(
      true,
    );
    expect(alerts).toEqual([expect.stringContaining('is 16 min')]);
  },
);

test('an open Actions budget incident discounts both completed and pending waits', () => {
  const now = new Date('2026-12-17T07:00:00Z');
  const { paths, off } = waits(many(10, 90, 1 / 60), now);
  expect(
    recordBatch(paths, () => ({
      drafts: [
        {
          by: 'lead:69d7e7e6',
          op: 'set',
          subject: 'incident:actions-budget-quota',
          title: 'Actions budget or artifact quota',
          state: 'open',
          fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
        },
      ],
    })).written,
  ).toBe(true);
  judgeQueueWait(
    paths,
    [
      {
        number: 10,
        head: 'a'.repeat(40),
        since: Date.parse('2026-12-17T05:00:00Z'),
      },
    ],
    now,
  );
  expect(existsSync(off)).toBe(false);
});

test.each(['open', 'resolved'])(
  'discounts the %s automatically recorded Actions budget incident',
  (state) => {
    const now = new Date('2026-12-17T07:30:00Z');
    const { paths, off } = waits(many(10, 90, 1 / 60), now);
    const since = '2026-12-17T04:40:00Z';
    const until = '2026-12-17T07:16:00Z';
    const budget =
      state === 'open'
        ? {
            incident: { since, blocked: { budget: since }, count: 1, held: [] },
          }
        : { recovered: until, outages: [{ since, until }] };
    writeFileSync(
      join(paths.root, 'actions-budget.json'),
      JSON.stringify({ runs: {}, ...budget }),
    );
    judgeQueueWait(paths, [], now);
    expect(existsSync(off)).toBe(false);
  },
);

test('an approval entirely inside an open outage does not add the tenth sample', () => {
  const now = new Date('2026-12-17T07:00:00Z');
  const { paths, off } = waits(many(9, 40, 3), now);
  const incident = recordBatch(paths, () => ({
    drafts: [
      {
        by: 'lead:69d7e7e6',
        op: 'set',
        subject: 'incident:actions-budget-quota',
        title: 'Actions budget or artifact quota',
        state: 'open',
        fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
      },
    ],
  }));
  expect(incident).toMatchObject({ written: true });
  judgeQueueWait(
    paths,
    [
      {
        number: 10,
        head: 'a'.repeat(40),
        since: Date.parse('2026-12-17T05:00:00Z'),
      },
    ],
    now,
  );
  expect(existsSync(off)).toBe(false);
});

test('an unrelated incident does not discount a wait', () => {
  const now = new Date('2026-12-17T07:00:00Z');
  const { paths, off } = waits(many(10, 40, 1 / 60), now);
  const incident = recordBatch(paths, () => ({
    drafts: [
      {
        by: 'lead:69d7e7e6',
        op: 'set',
        subject: 'incident:unrelated-ci-attribution',
        title: 'CI failure attributed to a landing',
        state: 'open',
        fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
      },
    ],
  }));
  expect(incident).toMatchObject({ written: true });
  judgeQueueWait(paths, [], now);
  expect(existsSync(off)).toBe(true);
});

describe('project-ledger replay enforces outage writer authority', () => {
  test('discounts authorized collector:actions-budget open and resolved incidents from events.jsonl alone', () => {
    const detected = '2026-12-17T04:40:00Z';
    const resolved = '2026-12-17T07:16:00Z';
    const queued = Date.parse(resolved) + 11 * 60_000;
    const now = new Date(queued + 60_000);
    const rawMinutes = (queued - Date.parse(detected)) / 60_000 + 5;
    const { paths, off } = waits(many(10, rawMinutes, 1 / 60), now);

    // Open event from collector:actions-budget (no actions-budget.json present).
    expect(
      recordBatch(paths, () => ({
        drafts: [
          {
            by: 'collector:actions-budget',
            op: 'set',
            subject: 'incident:actions-budget-quota-20261217t044000z',
            title: 'Actions budget or artifact quota',
            state: 'open',
            fields: { severity: 'ci', detected },
          },
        ],
      })).written,
    ).toBe(true);
    judgeQueueWait(paths, [], new Date('2026-12-17T07:00:00Z'));
    expect(existsSync(off)).toBe(false);

    // Resolve event from collector:actions-budget leaves 16 minutes outside the window.
    expect(
      recordBatch(paths, () => ({
        drafts: [
          {
            by: 'collector:actions-budget',
            op: 'set',
            subject: 'incident:actions-budget-quota-20261217t044000z',
            state: 'resolved',
            fields: { severity: 'ci', detected, resolved_at: resolved },
          },
        ],
      })).written,
    ).toBe(true);
    judgeQueueWait(paths, [], now, 16);
    expect(existsSync(off)).toBe(false);
    judgeQueueWait(paths, [], now, 15);
    expect(existsSync(off)).toBe(true);
  });

  test.each([
    ['platform:b1b75648', 'incident:actions-budget-quota-20261217'],
    ['backend-a:12345678', 'incident:remote-test-line-20261217'],
    ['rm:ce9fc68e', 'incident:actions-budget-quota-20261217'],
    ['collector:github', 'incident:actions-budget-quota-20261217'],
    ['collector:actions-budget', 'incident:remote-test-line-20261217'],
  ])(
    'ignores unauthorized %s event on %s appended to events.jsonl during replay',
    (by, subject) => {
      const now = new Date('2026-12-17T07:00:00Z');
      const { paths, off } = waits(many(10, 40, 1 / 60), now);
      appendLines(paths, [
        JSON.stringify({
          v: 1,
          ts: '2026-12-17T04:41:00Z',
          by,
          op: 'set',
          subject,
          title: 'Forged outage',
          state: 'open',
          fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
        }),
      ]);
      // Refused on write path too.
      expect(
        recordBatch(paths, () => ({
          drafts: [
            {
              by,
              op: 'set',
              subject,
              state: 'open',
              fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
            },
          ],
        })),
      ).toMatchObject({ written: false, refused: true });
      judgeQueueWait(paths, [], now);
      expect(existsSync(off)).toBe(true);
    },
  );

  test('re-folds a pre-migration snapshot without outage_by: keeps lead outage and drops builder outage', () => {
    const now = new Date('2026-12-17T07:00:00Z');
    // Case 1: pre-migration snapshot has a legitimate lead outage without outage_by.
    const leadCase = waits(many(10, 90, 1 / 60), now);
    appendLines(leadCase.paths, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-17T04:41:00Z',
        by: 'lead:69d7e7e6',
        op: 'set',
        subject: 'incident:actions-budget-quota-20261217',
        state: 'open',
        fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
      }),
    ]);
    writeSnapshot(leadCase.paths, now);
    const leadSnap = JSON.parse(readFileSync(leadCase.paths.state, 'utf8'));
    delete leadSnap.subjects['incident:actions-budget-quota-20261217'].fields
      .outage_by;
    writeFileSync(leadCase.paths.state, JSON.stringify(leadSnap));
    judgeQueueWait(leadCase.paths, [], now);
    expect(existsSync(leadCase.off)).toBe(false);
    expect(
      current(leadCase.paths).subjects['incident:actions-budget-quota-20261217']
        ?.fields.outage_by,
    ).toBe('lead:69d7e7e6');

    // Case 2: pre-migration snapshot has an unauthorized builder outage without outage_by.
    const builderCase = waits(many(10, 90, 1 / 60), now);
    appendLines(builderCase.paths, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-17T04:41:00Z',
        by: 'platform:b1b75648',
        op: 'set',
        subject: 'incident:actions-budget-quota-20261217',
        state: 'open',
        fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
      }),
    ]);
    writeSnapshot(builderCase.paths, now);
    const builderSnap = JSON.parse(
      readFileSync(builderCase.paths.state, 'utf8'),
    );
    builderSnap.subjects['incident:actions-budget-quota-20261217'] = {
      kind: 'incident',
      id: 'actions-budget-quota-20261217',
      title: 'Forged before migration',
      state: 'open',
      since: '2026-12-17T04:41:00Z',
      updated: '2026-12-17T04:41:00Z',
      sha: null,
      role: null,
      eta: null,
      eta_by: null,
      fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
      links: [],
      notes: 0,
    };
    writeFileSync(builderCase.paths.state, JSON.stringify(builderSnap));
    judgeQueueWait(builderCase.paths, [], now);
    expect(existsSync(builderCase.off)).toBe(true);
    expect(
      current(builderCase.paths).subjects[
        'incident:actions-budget-quota-20261217'
      ],
    ).toBeUndefined();
  });

  test('an unauthorized resolve appended after a lead open incident leaves the outage open', () => {
    const now = new Date('2026-12-17T07:00:00Z');
    const { paths, off } = waits(many(10, 90, 1 / 60), now);
    appendLines(paths, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-17T04:41:00Z',
        by: 'lead:69d7e7e6',
        op: 'set',
        subject: 'incident:actions-budget-quota-20261217',
        state: 'open',
        fields: { severity: 'ci', detected: '2026-12-17T04:40:00Z' },
      }),
      JSON.stringify({
        v: 1,
        ts: '2026-12-17T04:42:00Z',
        by: 'platform:b1b75648',
        op: 'set',
        subject: 'incident:actions-budget-quota-20261217',
        state: 'resolved',
        fields: { resolved_at: '2026-12-17T04:42:00Z' },
      }),
    ]);
    judgeQueueWait(paths, [], now);
    expect(existsSync(off)).toBe(false);
  });
});

describe('capacity waits versus gate faults (issue 318)', () => {
  test('a long capacity wait does not trip the gate', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    const atMs = NOW.getTime();
    for (let number = 1; number <= 10; number++) {
      const end = atMs - 5 * 60_000;
      const start = end - 90 * 60_000;
      recordQueueWait(paths, {
        at: new Date(end).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 90,
        approvedAt: start,
        excluded: [{ start, end }],
      });
    }
    judgeQueueWait(paths, [], NOW, 15);
    expect(existsSync(off)).toBe(false);
  });

  test('a pending head queued for capacity past the limit does not add a trip sample', () => {
    const { paths, off } = waits(many(9, 40));
    const since = NOW.getTime() - 90 * 60_000;
    judgeQueueWait(
      paths,
      [
        {
          number: 10,
          head: 'a'.repeat(40),
          since,
          excluded: [{ start: since, end: NOW.getTime() }],
        },
      ],
      NOW,
      15,
    );
    expect(existsSync(off)).toBe(false);
  });

  test('a gate fault after a long capacity wait still trips at the limit', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    const atMs = NOW.getTime();
    // 90 minutes waiting on capacity, then 16 minutes in a gate fault.
    for (let number = 1; number <= 10; number++) {
      const end = atMs - 5 * 60_000;
      const faultStart = end - 16 * 60_000;
      const approvedAt = faultStart - 90 * 60_000;
      recordQueueWait(paths, {
        at: new Date(end).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 106,
        approvedAt,
        excluded: [{ start: approvedAt, end: faultStart }],
      });
    }
    judgeQueueWait(paths, [], NOW, 16);
    expect(existsSync(off)).toBe(false);
    judgeQueueWait(paths, [], NOW, 15);
    expect(existsSync(off)).toBe(true);
    const alerts: string[] = [];
    sendQueueGateAlerts(paths, (line) => alerts.push(line) > 0);
    expect(alerts).toEqual([expect.stringContaining('is 16 min')]);
  });

  test('overlapping outage and capacity intervals are clipped once', () => {
    const detected = '2026-12-17T04:00:00Z';
    const resolved = '2026-12-17T04:30:00Z';
    const approvedAt = Date.parse('2026-12-17T04:00:00Z');
    const capStart = Date.parse('2026-12-17T04:15:00Z');
    const capEnd = Date.parse('2026-12-17T04:40:00Z');
    const queuedAt = Date.parse('2026-12-17T05:00:00Z');
    const now = new Date(queuedAt + 60_000);
    // Total 60 min: outage covers 04:00-04:30, capacity covers 04:15-04:40
    // (union = 40 min), leaving 20 fault minutes (04:40-05:00).
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    for (let number = 1; number <= 10; number++) {
      recordQueueWait(paths, {
        at: new Date(queuedAt).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 60,
        approvedAt,
        excluded: [{ start: capStart, end: capEnd }],
      });
    }
    expect(
      recordBatch(paths, () => ({
        drafts: [
          {
            by: 'lead:69d7e7e6',
            op: 'set',
            subject: 'incident:actions-budget-quota-overlap',
            title: 'Actions budget',
            state: 'resolved',
            fields: { severity: 'ci', detected, resolved_at: resolved },
          },
        ],
      })).written,
    ).toBe(true);
    judgeQueueWait(paths, [], now, 20);
    expect(existsSync(off)).toBe(false);
    judgeQueueWait(paths, [], now, 19);
    expect(existsSync(off)).toBe(true);
  });
});

describe('bounded capacity waits and fault reasons (issue 381)', () => {
  test('excuses capacity wait up to maxCapacityWaitMinutes and counts time past the bound', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    const atMs = NOW.getTime();
    // Each head waited 136 min on capacity: with a 120 min bound, 16 min count
    // against the 15 min wait limit.
    for (let number = 1; number <= 10; number++) {
      const end = atMs - 5 * 60_000;
      const start = end - 136 * 60_000;
      recordQueueWait(paths, {
        at: new Date(end).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 136,
        approvedAt: start,
        capacity: [{ start, end }],
      });
    }
    // Within a 140 min bound, 0 min count -> stays on.
    judgeQueueWait(paths, [], NOW, 15, 140);
    expect(existsSync(off)).toBe(false);
    // With a 121 min bound, 15 min count (at the 15 min limit) -> stays on.
    judgeQueueWait(paths, [], NOW, 15, 121);
    expect(existsSync(off)).toBe(false);
    // With the default 120 min bound, 16 min count -> trips.
    judgeQueueWait(paths, [], NOW, 15, 120);
    expect(existsSync(off)).toBe(true);
    const alerts: string[] = [];
    sendQueueGateAlerts(paths, (line) => alerts.push(line) > 0);
    expect(alerts).toEqual([expect.stringContaining('is 16 min')]);
  });

  test('a pending capacity wait stays excused under the bound and trips past it', () => {
    const { paths, off } = waits(many(9, 40));
    const head = 'a'.repeat(40);
    const atMs = NOW.getTime();
    // 130 min capacity wait with 120 min bound = 10 min fault (<= 15 min limit).
    const since130 = atMs - 130 * 60_000;
    judgeQueueWait(
      paths,
      [
        {
          number: 10,
          head,
          since: since130,
          capacity: [{ start: since130, end: atMs }],
        },
      ],
      NOW,
      15,
      120,
    );
    expect(existsSync(off)).toBe(false);
    // 136 min capacity wait with 120 min bound = 16 min fault (> 15 min limit) -> trips.
    const since136 = atMs - 136 * 60_000;
    judgeQueueWait(
      paths,
      [
        {
          number: 10,
          head,
          since: since136,
          capacity: [{ start: since136, end: atMs }],
        },
      ],
      NOW,
      15,
      120,
    );
    expect(existsSync(off)).toBe(true);
  });

  test('running proofs stay excused even when combined with capacity wait past the bound', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    const atMs = NOW.getTime();
    // 100 min capacity + 50 min running = 150 min total, but only 100 min of
    // capacity wait (under the 120 min bound) -> 0 fault minutes.
    for (let number = 1; number <= 10; number++) {
      const end = atMs - 5 * 60_000;
      const runStart = end - 50 * 60_000;
      const capStart = runStart - 100 * 60_000;
      recordQueueWait(paths, {
        at: new Date(end).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 150,
        approvedAt: capStart,
        capacity: [{ start: capStart, end: runStart }],
        excluded: [{ start: runStart, end }],
      });
    }
    judgeQueueWait(paths, [], NOW, 15, 120);
    expect(existsSync(off)).toBe(false);
  });

  test('pre-approval capacity wait consumes the capacity bound without charging pre-approval time', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    const atMs = NOW.getTime();
    // Gate started waiting on capacity 40 min before approval and stayed on
    // capacity 96 min after approval (136 min total capacity, 16 min past 120).
    for (let number = 1; number <= 10; number++) {
      const end = atMs - 5 * 60_000;
      const approvedAt = end - 96 * 60_000;
      const capStart = approvedAt - 40 * 60_000;
      recordQueueWait(paths, {
        at: new Date(end).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 96,
        approvedAt,
        capacity: [{ start: capStart, end }],
      });
    }
    judgeQueueWait(paths, [], NOW, 16, 120);
    expect(existsSync(off)).toBe(false);
    judgeQueueWait(paths, [], NOW, 15, 120);
    expect(existsSync(off)).toBe(true);
  });

  test('outage minutes do not consume maxCapacityWaitMinutes', () => {
    const detected = '2026-12-17T04:00:00Z';
    const resolved = '2026-12-17T05:30:00Z';
    const approvedAt = Date.parse('2026-12-17T04:00:00Z');
    const queuedAt = Date.parse('2026-12-17T07:00:00Z');
    const now = new Date(queuedAt + 60_000);
    // 180 min total on capacity, 90 min inside an outage -> 90 min of capacity
    // wait outside the outage (under the 120 min bound) -> 0 fault minutes.
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    for (let number = 1; number <= 10; number++) {
      recordQueueWait(paths, {
        at: new Date(queuedAt).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 180,
        approvedAt,
        capacity: [{ start: approvedAt, end: queuedAt }],
      });
    }
    expect(
      recordBatch(paths, () => ({
        drafts: [
          {
            by: 'lead:69d7e7e6',
            op: 'set',
            subject: 'incident:actions-budget-quota-cap-bound',
            title: 'Actions budget',
            state: 'resolved',
            fields: { severity: 'ci', detected, resolved_at: resolved },
          },
        ],
      })).written,
    ).toBe(true);
    judgeQueueWait(paths, [], now, 15, 120);
    expect(existsSync(off)).toBe(false);
  });

  test('maxCapacityWaitMinutes of 0 excuses no capacity wait', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-wait-') });
    const off = join(paths.root, 'queue-gate.off');
    const atMs = NOW.getTime();
    for (let number = 1; number <= 10; number++) {
      const end = atMs - 5 * 60_000;
      const start = end - 20 * 60_000;
      recordQueueWait(paths, {
        at: new Date(end).toISOString(),
        number,
        head: 'a'.repeat(40),
        minutes: 20,
        approvedAt: start,
        capacity: [{ start, end }],
      });
    }
    judgeQueueWait(paths, [], NOW, 15, 0);
    expect(existsSync(off)).toBe(true);
  });

  test('includes a validated fault reason in the trip alert and drops invalid reasons', () => {
    const { paths, off } = waits(many(9, 40));
    const head = 'a'.repeat(40);
    const since = NOW.getTime() - 20 * 60_000;
    judgeQueueWait(
      paths,
      [
        { number: 10, head, since, reason: 'no-online-runner' },
        { number: 11, head, since, reason: 'QUOTED untrusted text' },
      ],
      NOW,
      15,
    );
    expect(existsSync(off)).toBe(true);
    const alerts: string[] = [];
    sendQueueGateAlerts(paths, (line) => alerts.push(line) > 0);
    expect(alerts[0]).toContain(`#10 at ${head} (no-online-runner)`);
    expect(alerts[0]).toContain(`#11 at ${head}.`);
    expect(alerts[0]).not.toContain('QUOTED');
  });
});

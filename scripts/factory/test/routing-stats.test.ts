import { expect, it } from 'vitest';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { foldLines, emptyState } from '../fold.ts';
import {
  routingFacts,
  routingReport,
  routingSession,
} from '../routing-stats.ts';
it('counts each observed head once and reports the archived outcome', () => {
  const root = testTempDir('routing-');
  try {
    const log = join(root, 'events.jsonl');
    const session = 'abcdef123456';
    const at = '2026-01-01T00:00:00Z';
    const event = {
      by: 'collector:github',
      subject: 'pr:2',
      sha: 'a',
      ts: at,
      fields: {
        owner: session,
        ci: 'failure',
        g5Head: 'a',
        routingPaths: ['src'],
      },
    };
    writeFileSync(
      log,
      [event, event, { ...event, fields: { g6Head: 'b', merged: true } }]
        .map((e) => JSON.stringify(e) + '\n')
        .join(''),
    );
    const facts = routingFacts(
      { root, log, state: '', lock: '' },
      emptyState(),
      '1',
      session,
      'backend',
      0,
      Date.parse(at),
    );
    expect(facts).toMatchObject({
      rounds: { g5: 1, g6: 1 },
      ciFailures: 1,
      landedAt: at,
      paths: ['src'],
    });
    const recorded = emptyState();
    const move = {
      v: 1,
      by: 'collector:repository',
      ts: at,
      op: 'repository',
      subject: 'collector:repository',
      fields: { id: 42, slug: 'example/after', cut: at },
    };
    const after = {
      ...event,
      ts: '2026-01-02T00:00:00Z',
      fields: { ...event.fields, routingPaths: ['later'] },
    };
    const rows = [{ ...event, v: 1, op: 'set' }, move, after].map((row) =>
      JSON.stringify(row),
    );
    const separate = join(root, 'periods.jsonl');
    writeFileSync(separate, rows.join('\n') + '\n');
    foldLines(recorded, rows);
    expect(
      routingFacts(
        { root, log: separate, state: '', lock: '' },
        recorded,
        '1',
        session,
        'platform',
        0,
        Date.parse(after.ts),
      ).paths,
    ).toEqual(['src']);
    const task = {
      slot: 'backend',
      issue: '1',
      provider: 'codex',
      model: 'm',
      cost: 2,
      tokens: null,
      at,
      routing: { ...facts, startedAt: at, account: 'codex', effort: 'high' },
    };
    writeFileSync(
      join(root, 'task-costs.json'),
      JSON.stringify({ finished: { [session]: task }, told: {} }),
    );
    expect(
      JSON.parse(routingReport([{ home: root, id: 'example' }])),
    ).toMatchObject([
      {
        model: 'm',
        tasks: [{ session, outcome: 'landed', timeToLandMs: 0, cost: 2 }],
      },
    ]);
  } finally {
    rmSync(root, { recursive: true });
  }
});

import { collectRoutingPaths } from '../collectors/github.ts';
import { COLLECTOR_FIELDS } from '../schema.ts';
import { parseCostBook } from '../task-runner.ts';
import { modelsCommand, realModelsDeps } from '../models-command.ts';
import { mkdirSync } from 'node:fs';

const ts = '2026-01-01T00:00:00Z';
const sessionId = 'abcdef123456';
const base = {
  by: 'collector:github',
  subject: 'pr:7',
  ts,
  sha: 'head',
  fields: { owner: sessionId, ci: 'pending' },
};
function replay(events: object[], start = 0) {
  const root = testTempDir('routing-replay-');
  const log = join(root, 'events.jsonl');
  writeFileSync(
    log,
    events.map((event) => JSON.stringify(event) + '\n').join(''),
  );
  return routingFacts(
    { root, log, state: '', lock: '' },
    emptyState(),
    '1',
    sessionId,
    'backend',
    start,
    Date.parse(ts),
  );
}
it('retains the head for CI deltas and counts G6 changes', () => {
  const delta = {
    ...base,
    sha: undefined,
    fields: {
      ci: 'failure',
      headReviews: [{ reviewer: 'G6', word: 'CHANGES', head: 'head' }],
    },
  };
  const facts = replay([base, delta, delta]);
  expect(facts.ciFailures).toBe(1);
  expect(facts.rounds.g6).toBe(1);
});
it.each([
  { owner: 'another-session' },
  { foreign_head: true, owner: sessionId },
])('isolates other owners and forks across landing deltas %o', (fields) => {
  expect(
    replay([
      { ...base, fields },
      { ...base, fields: { fixedIssues: [1], merged: true } },
    ]).landedAt,
  ).toBeNull();
});
it('ignores agent observations and invalid session windows', () => {
  expect(
    replay([
      { ...base, by: 'backend', fields: { owner: sessionId, merged: true } },
    ]).landedAt,
  ).toBeNull();
  expect(
    replay([base, { ...base, fields: { merged: true } }], NaN).landedAt,
  ).toBeNull();
  expect(
    replay([
      base,
      {
        ...base,
        by: 'collector:history',
        fields: { merged: true, landed_at: 'invalid' },
      },
    ]).landedAt,
  ).toBe(ts);
});
it('bounds collector-only path labels and omits unsafe names', () => {
  const paths = new Set<string>();
  collectRoutingPaths(paths, [
    'src/file',
    'a'.repeat(501),
    'ghp_' + 'a'.repeat(24),
  ]);
  expect([...paths]).toEqual(['src']);
  collectRoutingPaths(
    paths,
    Array.from({ length: 120 }, (_, i) => String(i)),
  );
  expect(paths.size).toBe(100);
  expect(COLLECTOR_FIELDS.has('routingPaths')).toBe(true);
});
const routing = {
  ...replay([]),
  account: 'codex',
  effort: null,
  startedAt: ts,
};
const archived = {
  slot: 'backend',
  issue: '1',
  provider: 'codex',
  model: 'm',
  cost: null,
  at: ts,
  routing,
};
it.each([
  { project: 'override' },
  { landedAt: 'bad' },
  { rounds: { g5: -1, g6: 0 } },
  { paths: ['a/b'] },
  { ciFailures: -1 },
  { startedAt: 'bad' },
  { account: 1 },
  { effort: {} },
  { role: [] },
  { size: null },
])('rejects invalid routing %o', (patch) => {
  expect(
    parseCostBook({
      finished: { session: { ...archived, routing: { ...routing, ...patch } } },
      told: {},
    }),
  ).toBeNull();
});
it('limits abandoned outcomes to the selected registered project', () => {
  const root = testTempDir('routing-projects-');
  const projects = ['alpha', 'beta'].map((id) => ({
    id,
    repo: 'example/' + id,
    home: id === 'alpha' ? '.' : 'projects/beta',
    enabled: true,
  }));
  writeFileSync(
    join(root, 'projects.json'),
    JSON.stringify({ version: 1, projects }),
  );
  for (const project of projects) {
    const home = join(root, project.home);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'task-costs.json'),
      JSON.stringify({ finished: { [project.id]: archived }, told: {} }),
    );
  }
  const warnings: string[] = [];
  let output = '';
  const deps = {
    ...realModelsDeps(),
    err: (message: string) => warnings.push(message),
    root,
    out: (text: string) => {
      output = text;
    },
  };
  expect(modelsCommand(['--project=beta'], deps, true)).toBe(0);
  expect(JSON.parse(output)[0].tasks).toEqual([
    expect.objectContaining({
      project: 'beta',
      session: 'beta',
      outcome: 'abandoned',
      timeToLandMs: null,
    }),
  ]);
  expect(modelsCommand([], deps, true)).toBe(0);
  expect(JSON.parse(output)[0].tasks).toHaveLength(2);
  writeFileSync(join(root, 'task-costs.json'), '{}');
  expect(modelsCommand([], deps, true)).toBe(0);
  expect(warnings).toEqual([expect.stringContaining('task-costs.json')]);
  expect(JSON.parse(output)[0].tasks).toHaveLength(1);
});

it.each(['', 'x'.repeat(501)])(
  'round trips an archive with invalid labels and future creation time',
  (label) => {
    const root = testTempDir('routing-book-');
    const log = join(root, 'events.jsonl');
    writeFileSync(
      log,
      JSON.stringify({
        ...base,
        fields: { owner: sessionId, routingPaths: ['src', 'src/file'] },
      }) + '\n',
    );
    const state = emptyState();
    state.subjects['issue:1'] = {
      ...state.subjects['issue:1']!,
      fields: { task_role: label, size: label },
    };
    const end = Date.parse(ts);
    const record = {
      ...routingSession(
        'codex',
        label,
        new Date(end + 1000).toISOString(),
        end,
      ),
      ...routingFacts(
        { root, log, state: '', lock: '' },
        state,
        '1',
        sessionId,
        'backend',
        end,
        end,
      ),
    };
    const book = {
      finished: {
        old: { ...archived, routing: undefined },
        session: { ...archived, routing: record },
      },
      told: {},
      active: {},
    };
    const parsed = parseCostBook(JSON.parse(JSON.stringify(book)));
    expect(parsed?.finished.old?.slot).toBe('backend');
    expect(parsed?.finished.session?.routing).toEqual({
      ...routing,
      startedAt: new Date(end).toISOString(),
      paths: ['src'],
    });
  },
);
it.each([true, 42, 'bad', []])(
  'skips malformed fields %o without aborting the archive',
  (fields) => {
    expect(
      replay([{ ...base, fields }, base, { ...base, fields: { merged: true } }])
        .landedAt,
    ).toBe(ts);
  },
);
it.each(['closes', 'fixedIssues'])(
  'keeps the unchanged %s link across partial updates',
  (key) => {
    const other = key === 'closes' ? 'fixedIssues' : 'closes';
    const initial = { ...base, fields: { [key]: [1] } };
    const delta = {
      ...base,
      fields: { [other]: [], ci: 'failure', merged: true },
    };
    expect(replay([initial, delta])).toMatchObject({
      landedAt: ts,
      ciFailures: 1,
    });
    expect(
      replay([initial, { ...base, fields: { [key]: null } }, delta]).landedAt,
    ).toBeNull();
  },
);
it('requires a nonempty observed review head', () => {
  const event = {
    ...base,
    sha: undefined,
    fields: {
      owner: sessionId,
      headReviews: [{ reviewer: 'G6', word: 'CHANGES' }],
    },
  };
  expect(replay([event]).rounds.g6).toBe(0);
});

it('excludes withdrawn G5 heads until a new verdict arrives', () => {
  const withdrawn = {
    ...base,
    fields: { owner: sessionId, g5Verdict: 'WITHDRAWN', g5Head: 'head' },
  };
  const next = { ...base, fields: { g5Head: 'next' } };
  expect(replay([withdrawn, next]).rounds.g5).toBe(0);
  expect(
    replay([
      withdrawn,
      next,
      { ...base, fields: { g5Verdict: 'APPROVE', g5Head: 'third' } },
    ]).rounds.g5,
  ).toBe(1);
});

import { expect, it } from 'vitest';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { emptyState } from '../fold.ts';
import { routingFacts, routingReport } from '../routing-stats.ts';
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
  let output = '';
  const deps = {
    ...realModelsDeps(),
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
});

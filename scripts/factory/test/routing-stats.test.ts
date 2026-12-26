import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emptyState } from '../fold.ts';
import { routingFacts, routingReport } from '../routing-stats.ts';
it('counts each observed head once and reports the archived outcome', () => {
  const root = mkdtempSync(join(tmpdir(), 'routing-'));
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

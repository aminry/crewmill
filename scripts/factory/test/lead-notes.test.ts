import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  latestLeadNote,
  leadNoteNotice,
  issuePull,
  queueLeadNote,
  readBook,
  retryLeadNotes,
  tellLeadNote,
  unsentLeadNote,
} from '../lead-notes.ts';
import { factoryPaths } from '../log.ts';
import type { Roster } from '../product.ts';
import { PRODUCT, PROJECT } from '../project.ts';
import type { Runner } from '../runner.ts';

const LEAD = '9cf01db2-b5de-49f5-8044-3d6fb5e0b665';
const roster: Roster = { lead: LEAD };

interface Fake {
  author?: string;
  body: string;
  at?: string;
}

function setup(
  comments: Fake[],
  tracker: number | null = 3878,
  measurementSelfPost = false,
) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('lead-notes-') });
  const calls: string[][] = [];
  let sendCode = 0;
  const listed = comments.map((comment, i) => ({
    id: 100 + i,
    body: comment.body,
    author_association: comment.author ?? 'OWNER',
    created_at: comment.at ?? '2026-12-12T10:00:00Z',
    html_url: `https://github.com/${PRODUCT.repo}/issues/4112#issuecomment-${100 + i}`,
  }));
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    const ok = (body: unknown) => ({
      code: 0,
      stdout: JSON.stringify(body),
      stderr: '',
    });
    if (command === 'paseo' && args[0] === 'ls')
      return ok([{ id: LEAD, status: 'idle', labels: { team: PROJECT.team } }]);
    if (command === 'paseo' && args[0] === 'send')
      return { code: sendCode, stdout: '', stderr: sendCode ? 'down' : '' };
    const path = args[1] ?? '';
    if (path.includes('/comments?'))
      return ok(listed.slice(Number(/&page=(\d+)/.exec(path)![1]) * 30 - 30));
    if (path === `repos/${PRODUCT.repo}/issues/4112`)
      return ok({
        number: 4112,
        state: 'closed',
        title: 'Measurement path',
        comments: listed.length,
        labels: [],
        body: '',
      });
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  const deps = {
    run,
    paths,
    roster,
    out: () => {},
    tracker,
    measurementSelfPost,
  };
  const sends = () => calls.filter((call) => call[1] === 'send');
  return {
    add: (comment: Fake) => {
      const i = listed.length;
      listed.push({
        id: 100 + i,
        body: comment.body,
        author_association: comment.author ?? 'OWNER',
        created_at: comment.at ?? '2026-12-12T10:00:00Z',
        html_url: `https://github.com/${PRODUCT.repo}/issues/4112#issuecomment-${100 + i}`,
      });
    },
    deps,
    paths,
    sends,
    failSends: (fail: boolean) => (sendCode = fail ? 1 : 0),
  };
}

const MEASUREMENT =
  '### Measurement for the lead\n\nMeasure: landed tasks that end without a desk hold.\nWindow: 7 days.';
const HANDOFF =
  '### Handoff to the lead\n\nBlocked reason: run the staging check after deploy\n';

describe('latestLeadNote', () => {
  test('reads the newest handoff or measurement from the owner, past the factory comment after it', () => {
    const t = setup([
      { body: HANDOFF },
      { body: MEASUREMENT },
      { body: 'The builder pull request landed. The issue is held.' },
    ]);
    expect(latestLeadNote(t.deps.run, '4112', 3)).toMatchObject({
      kind: 'measurement',
      id: 101,
      detail: 'Measure: landed tasks that end without a desk hold.',
    });
  });

  test('a handoff takes its Blocked reason line, and a stranger or another heading counts for nothing', () => {
    const t = setup([
      { body: HANDOFF },
      { body: MEASUREMENT, author: 'CONTRIBUTOR' },
      { body: '### Notes\n\nnothing' },
    ]);
    expect(latestLeadNote(t.deps.run, '4112', 3)).toMatchObject({
      kind: 'handoff',
      id: 100,
      detail: 'run the staging check after deploy',
    });
  });

  test('a measurement is ignored when the caller asks for handoffs only', () => {
    const t = setup([{ body: MEASUREMENT }]);
    expect(
      latestLeadNote(t.deps.run, '4112', 1, { kinds: ['handoff'] }),
    ).toBeNull();
    expect(latestLeadNote(t.deps.run, '4112', 0)).toBeNull();
  });
});

describe('the notice text', () => {
  const measurement = {
    kind: 'measurement' as const,
    id: 1,
    url: 'https://example.test/c/1',
    detail: 'Measure it',
  };
  test('a measurement names the tracker and says no hold is needed', () => {
    const text = leadNoteNotice(
      measurement,
      {
        slot: 'backend-b',
        issue: '4112',
        pr: { number: '4120', head: 'abcdef0123456789' },
      },
      3878,
    );
    expect(text).toBe(
      'MEASUREMENT: backend-b finished issue #4112 (PR #4120 at abcdef012) with a measurement left. Copy its "Measurement for the lead" comment into the verification tracker #3878: Measure it. Comment: https://example.test/c/1 No desk hold is needed.',
    );
  });

  test('a handoff gives the issue, the PR, the head and the next step', () => {
    const text = leadNoteNotice(
      { ...measurement, kind: 'handoff', detail: 'Run G5' },
      {
        slot: 'frontend-a',
        issue: '4007',
        pr: { number: '3294', head: '1234567890abc' },
      },
      null,
    );
    expect(text).toBe(
      'BLOCKED: frontend-a handed issue #4007 (PR #3294 at 123456789) to the lead. Next step: Run G5. Comment: https://example.test/c/1 Accept it with crewmill-task blocked issue:4007 "<reason>", or release it.',
    );
  });
});

describe('telling the lead', () => {
  const context = { slot: 'backend-b', issue: '4112' };

  test('sends one notice per comment, and again for a newer one', () => {
    const t = setup([{ body: MEASUREMENT }]);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toHaveLength(1);
    expect(t.sends()[0]![3]).toContain('MEASUREMENT: backend-b');
    t.add({ body: HANDOFF });
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toHaveLength(2);
    expect(t.sends()[1]![3]).toContain('BLOCKED: backend-b handed issue #4112');
  });

  test('says nothing when the builder left no note', () => {
    const t = setup([{ body: 'Fixed in the PR.' }]);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toEqual([]);
  });

  test('a project with no tracker tells handoffs only', () => {
    const t = setup([{ body: MEASUREMENT }], null);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toEqual([]);
    const h = setup([{ body: HANDOFF }], null);
    expect(tellLeadNote(h.deps, context)).toBe(true);
    expect(h.sends()).toHaveLength(1);
  });

  test('measurementSelfPost defaults on and drops MEASUREMENT notices while keeping handoffs', () => {
    const t = setup([{ body: MEASUREMENT }], 3878, true);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toEqual([]);
    expect(
      unsentLeadNote(
        { run: t.deps.run, paths: t.paths, tracker: 3878 },
        context,
      ).note,
    ).toBeNull();
    t.add({ body: HANDOFF });
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toHaveLength(1);
    expect(t.sends()[0]![3]).toContain('BLOCKED: backend-b handed issue #4112');
  });

  test('a failed send is kept and retried on a later tick without a second notice', () => {
    const t = setup([{ body: HANDOFF }]);
    t.failSends(true);
    expect(tellLeadNote(t.deps, context)).toBe(false);
    expect(
      JSON.parse(readFileSync(join(t.paths.root, 'lead-notes.json'), 'utf8')),
    ).toMatchObject({ pending: { '4112': context }, sent: {} });
    t.failSends(false);
    retryLeadNotes(t.deps);
    retryLeadNotes(t.deps);
    // One refused send, then one delivered; the second retry finds nothing pending.
    expect(t.sends()).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(join(t.paths.root, 'lead-notes.json'), 'utf8')),
    ).toEqual({ pending: {}, sent: { '4112': 100 } });
  });

  test('a note already sent is not offered for the hard-stop message', () => {
    const t = setup([{ body: HANDOFF }]);
    expect(unsentLeadNote(t.deps, context)).toMatchObject({
      note: { id: 100 },
      failed: false,
    });
    tellLeadNote(t.deps, context);
    expect(unsentLeadNote(t.deps, context)).toEqual({
      note: null,
      failed: false,
    });
  });
});

describe('the review findings', () => {
  const context = { slot: 'backend-b', issue: '4112' };
  const filler = (n: number): Fake[] =>
    Array.from({ length: n }, (_, i) => ({ body: `comment ${i}` }));

  test('a note at comment 30 is found when a factory comment makes 31', () => {
    const t = setup([
      ...filler(29),
      { body: HANDOFF },
      { body: 'The builder pull request landed. The issue is held.' },
    ]);
    expect(latestLeadNote(t.deps.run, '4112', 31)).toMatchObject({ id: 129 });
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toHaveLength(1);
  });

  test('a comment before the session started is not its note', () => {
    const t = setup([
      { body: HANDOFF, at: '2026-12-10T10:00:00Z' },
      { body: 'Fixed by the next session.', at: '2026-12-12T10:00:00Z' },
    ]);
    const since = Date.parse('2026-12-12T09:00:00Z');
    expect(tellLeadNote(t.deps, { ...context, since })).toBe(true);
    expect(t.sends()).toEqual([]);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toHaveLength(1);
  });

  test('a handoff the lead already answered with a Lead comment is not told again', () => {
    const t = setup([
      { body: HANDOFF },
      { body: 'Lead: accepted the run handoff. The lead takes it.' },
      { body: 'The pull request landed. The issue is held.' },
    ]);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toEqual([]);
  });

  test('a lead that holds the issue already needs no handoff notice, but a measurement still goes', () => {
    const t = setup([{ body: HANDOFF }]);
    expect(tellLeadNote(t.deps, { ...context, accepted: true })).toBe(true);
    expect(t.sends()).toEqual([]);
    t.add({ body: MEASUREMENT });
    expect(tellLeadNote(t.deps, { ...context, accepted: true })).toBe(true);
    expect(t.sends()).toHaveLength(1);
  });

  test('an older comment never replaces a newer one that was told', () => {
    const t = setup([{ body: HANDOFF }, { body: MEASUREMENT }]);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(t.sends()).toHaveLength(1);
    expect(readBook(t.paths).sent['4112']).toBe(101);
    // The tracker is unset later: the older handoff must not be sent again.
    const off = { ...t.deps, tracker: null };
    expect(tellLeadNote(off, context)).toBe(true);
    expect(t.sends()).toHaveLength(1);
    expect(readBook(t.paths).sent['4112']).toBe(101);
  });

  test('a whitespace-only Blocked reason falls back to the first line after the heading', () => {
    const t = setup([
      { body: '### Handoff to the lead\n\nBlocked reason:   \nRun the check.' },
    ]);
    expect(latestLeadNote(t.deps.run, '4112', 1)?.detail).toBe(
      'Run the check.',
    );
  });

  test('a measurement takes the first line after the heading that is not a Blocked reason line', () => {
    const t = setup([
      {
        body: '### Measurement for the lead\n\nBlocked reason: not me\nMeasure x.',
      },
    ]);
    expect(latestLeadNote(t.deps.run, '4112', 1)?.detail).toBe('Measure x.');
  });

  test('an invalid issue number is refused before any request', () => {
    const t = setup([{ body: HANDOFF }]);
    expect(() => latestLeadNote(t.deps.run, '../4112', 1)).toThrow();
  });

  test('a corrupted book entry is dropped and cannot stop the other retries', () => {
    const t = setup([{ body: HANDOFF }]);
    writeFileSync(
      join(t.paths.root, 'lead-notes.json'),
      JSON.stringify({
        sent: { '4112': 'x', __proto__: 1 },
        pending: { '4112': { slot: 7 }, '9': null },
      }),
    );
    expect(readBook(t.paths)).toEqual({ sent: {}, pending: {} });
    expect(() => retryLeadNotes(t.deps)).not.toThrow();
  });

  test('nothing is written when there is nothing to record', () => {
    const t = setup([{ body: 'Fixed in the PR.' }]);
    expect(tellLeadNote(t.deps, context)).toBe(true);
    expect(existsSync(join(t.paths.root, 'lead-notes.json'))).toBe(false);
  });

  test('a failed read is reported, and a queued notice is delivered by the retry', () => {
    const t = setup([{ body: HANDOFF }]);
    const broken = {
      ...t.deps,
      run: ((command, args) =>
        command === 'gh'
          ? { code: 1, stdout: '', stderr: 'rate limited' }
          : t.deps.run(command, args)) as Runner,
    };
    expect(unsentLeadNote(broken, context)).toEqual({
      note: null,
      failed: true,
    });
    queueLeadNote(t.paths, context);
    retryLeadNotes(t.deps);
    retryLeadNotes(t.deps);
    expect(t.sends()).toHaveLength(1);
    expect(readBook(t.paths).pending).toEqual({});
  });
});

describe('issuePull', () => {
  const pr = (id: string, fields: Record<string, unknown>) => ({
    kind: 'pr',
    id,
    sha: `sha${id}`,
    fields,
  });
  const state = (subjects: unknown[]) =>
    ({
      subjects: Object.fromEntries(
        (subjects as { kind: string; id: string }[]).map((one) => [
          `${one.kind}:${one.id}`,
          one,
        ]),
      ),
    }) as never;

  test('takes the newest pull request that names the issue, never another issue of the slot', () => {
    const found = issuePull(
      state([
        pr('4100', { fixedIssues: [4000], owner_role: 'backend-b' }),
        pr('3950', { refs: ['issue:4112'] }),
        pr('4090', { fixedIssues: [4112] }),
        pr('4110', { handoff_refs: ['4112'], foreign_head: true }),
      ]),
      '4112',
    );
    expect(found).toEqual({ number: '4090', head: 'sha4090' });
  });

  test('is empty when no pull request names the issue', () => {
    expect(
      issuePull(
        state([pr('4100', { fixedIssues: [4000], owner_role: 'backend-b' })]),
        '4112',
      ),
    ).toBeUndefined();
  });
});

test('provider notices are capped without evicting issue notes and retries keep failed deliveries', () => {
  const t = setup([]);
  const events: string[] = [];
  const paths = t.paths;
  queueLeadNote(paths, { issue: '4112', slot: 'backend-a' });
  for (let i = 0; i < 65; i++) {
    const id = '10000000-0000-4000-8000-' + String(i).padStart(12, '0');
    queueLeadNote(
      paths,
      { kind: 'provider-exit', at: i, agents: [id] },
      (line) => events.push(line),
    );
  }
  const saved = readBook(paths).pending;
  expect(Object.keys(saved)).toHaveLength(65);
  expect(saved['4112']).toBeDefined();
  expect(saved['exit:10000000-0000-4000-8000-000000000000']).toBeUndefined();
  expect(events.join(' ')).toContain('at capacity');
  retryLeadNotes({ paths, provider: () => [] });
  expect(readBook(paths).pending).toEqual(saved);
  retryLeadNotes({ paths, provider: (notices) => notices });
  expect(Object.keys(readBook(paths).pending)).toEqual(['4112']);
});

test('a primitive between valid pending notes is logged and skipped independently', () => {
  const { paths } = setup([]);
  const file = join(paths.root, 'lead-notes.json');
  const good = {
    '1': { issue: '1', slot: 'backend-a' },
    '3': { issue: '3', slot: 'backend-b' },
  };
  writeFileSync(
    file,
    JSON.stringify({ sent: { '4': 99 }, pending: { ...good, '2': 42 } }),
  );
  const lines: string[] = [];
  expect(readBook(paths, (line) => lines.push(line))).toEqual({
    sent: { '4': 99 },
    pending: good,
  });
  expect(lines).toHaveLength(1);
  queueLeadNote(paths, { issue: '5', slot: 'backend-a' }, (line) =>
    lines.push(line),
  );
  expect(readBook(paths).pending).toEqual({
    ...good,
    '5': { issue: '5', slot: 'backend-a' },
  });
});

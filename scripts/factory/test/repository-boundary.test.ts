import { retireReviewSession, retiredReviewLines } from '../retired-reviews.ts';
import * as retirement from '../retired-reviews.ts';
import command from '../commands/retire-review.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { realRunner } from '../runner.ts';
import * as idleTasks from '../task-idle.ts';
import { TASK_LABEL } from '../task-runner.ts';
import releaseBuilder from '../commands/release-builder.ts';
import { rosterPath } from '../seat-state.ts';
import { SESSION_ID_VARIABLES } from '../runtime/runtime.ts';

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTaskCosts, taskCostsPath } from '../task-runner.ts';
import {
  FACTORY,
  REVIEW_ROLES,
  TASK_PROJECT,
  PRODUCT_REPO,
} from '../project.ts';
import { readFactoryMerge } from '../status.ts';
import {
  appendReviewArchive,
  reviewArchiveMonthFile,
} from '../review-archive.ts';
import {
  storedReviews,
  REVIEW_LABEL,
  readAllReviews,
  readReviews,
  withReviews,
  compactReviews,
} from '../review-request.ts';
import { readRoundGrants, writeRoundGrants } from '../review-grants.ts';
import { pullRecords, savedRepository } from '../repository-name.ts';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths, appendLines } from '../log.ts';
import { dayReport } from '../cost.ts';
import { collect } from '../collect.ts';
import { current, writeSnapshot } from '../state.ts';
import { emptyState, foldLines } from '../fold.ts';
import {
  collectRepository,
  boundaryCommand,
  requireVerifiedRepository,
  ensureRepository,
  preview,
} from '../repository-boundary.ts';
import { stamp } from '../schema.ts';
import { decisionIssue } from '../issue-decisions.ts';

const pathsOf = () => factoryPaths({ FACTORY_HOME: testTempDir('boundary-') });
const old = '2025-01-01T00:00:00Z';
const fresh = '2025-02-01T00:00:00Z';
const now = new Date('2025-03-01T00:00:00Z');
const row = (n: number, ts = old) =>
  JSON.stringify({
    v: 1,
    ts,
    by: 'collector:backlog',
    op: 'set',
    subject: 'issue:' + n,
    state: 'open',
    fields: { labels: ['hold'] },
  });
const item = (number: number, created_at = fresh) => ({
  number,
  created_at,
  state: 'open',
});
const reply = (body: unknown) => ({
  code: 0,
  stderr: '',
  stdout: JSON.stringify(body),
});
const api = (id: number, items: unknown = []) =>
  vi.fn((_cmd: string, args: string[]) =>
    reply(args[1]?.includes('?') ? items : { id }),
  );
const offline = () => ({ code: 1, stdout: '', stderr: 'offline' });
const slug = 'example/one';

test('a single high number leaves collection and dispatch available with one lead notice', () => {
  const paths = pathsOf();
  appendLines(paths, [row(1), row(99)]);
  const message = vi.fn<(line: string) => boolean>(() => true);
  const run = api(101, [item(1, old)]);
  const before = readFileSync(paths.log, 'utf8');
  const passes: string[] = [];
  for (let i = 0; i < 2; i++) {
    collectRepository(paths, run, message, slug);
    if (!i) expect(readFileSync(paths.log, 'utf8')).toBe(before);
    const reports = collect(
      ['github', 'backlog', 'history'].map((name) => ({
        name,
        collect: () => ({ observations: [] }),
      })),
      { paths, run },
    );
    expect(reports.every((r) => r.ok)).toBe(true);
    requireVerifiedRepository(paths, slug);
    passes.push('collected');
  }
  expect(passes).toHaveLength(2);
  expect(current(paths).boundary).toBeUndefined();
  expect(current(paths).subjects['issue:99'].fields.labels).toContain('hold');
  expect(message).toHaveBeenCalledTimes(1);
  expect(message.mock.calls[0]?.[0]).toContain('unmoved');
});

test('a later hold or landing on a previous high number needs a decision, once per installation', () => {
  const paths = pathsOf();
  const later = '2025-02-01T12:00:00Z';
  appendLines(paths, [
    row(1),
    row(90, later),
    JSON.stringify({
      v: 1,
      ts: later,
      by: 'collector:history',
      op: 'set',
      subject: 'pr:91',
      state: 'landed',
    }),
  ]);
  const run = api(101, [item(1, '2025-02-01T10:00:00Z')]);
  const message = vi.fn(() => true);
  const before = readFileSync(paths.log, 'utf8');
  for (let pass = 0; pass < 5; pass++)
    collectRepository(paths, run, message, slug);
  expect(readFileSync(paths.log, 'utf8')).toBe(before);
  expect(current(paths).boundary).toBeUndefined();
  expect(message).toHaveBeenCalledTimes(1);
  expect(message).toHaveBeenCalledWith(expect.stringContaining(later));
  expect(run).toHaveBeenCalledTimes(2);
  requireVerifiedRepository(paths, slug);
});

test('a late reused-number proof can fall within the clock margin of the earliest creation', () => {
  const paths = pathsOf();
  const proof = '2025-02-01T10:00:00Z';
  appendLines(paths, [row(1), row(5, proof)]);
  ensureRepository(
    paths,
    api(101, [
      item(1, '2025-02-01T10:02:00Z'),
      item(5, '2025-02-01T10:10:00Z'),
    ]),
    slug,
    now,
  );
  expect(current(paths).boundary?.cut).toBe(proof);
  expect(current(paths).subjects['issue:5']).toBeUndefined();
});

test('the listing maximum is applied only to log lines already there at the start of pagination', () => {
  const paths = pathsOf();
  appendLines(paths, [row(1)]);
  const run = api(101)
    .mockImplementationOnce(() => reply({ id: 101 }))
    .mockImplementationOnce(() => {
      appendLines(paths, [row(55, '2025-02-02T12:00:00Z')]);
      return reply([item(1)]);
    });
  ensureRepository(paths, run, slug, now);
  expect(current(paths).boundary?.cut).toBe(old);
  expect(current(paths).subjects['issue:55'].fields.labels).toContain('hold');
});

test('a later title change does not hide an old active block in the preview', () => {
  const paths = pathsOf();
  appendLines(paths, [
    row(4),
    JSON.stringify({
      v: 1,
      ts: old,
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:4',
      fields: { blocked_label: true },
    }),
    row(4, fresh),
  ]);
  expect(current(paths).subjects['issue:4'].updated).toBe(fresh);
  expect(preview(paths, old)).toContain('issue:4 blocked');
});
test('a proved move retires higher numbers through the last old write, including an append while paging', () => {
  const paths = pathsOf();
  appendLines(paths, [row(1)]);
  const late = '2025-01-23T00:00:00Z';
  const run = api(101)
    .mockImplementationOnce(() => reply({ id: 101 }))
    .mockImplementationOnce(() => {
      appendLines(paths, [
        row(90, late),
        JSON.stringify({
          v: 1,
          ts: late,
          by: 'collector:history',
          op: 'set',
          subject: 'pr:91',
          state: 'landed',
        }),
      ]);
      return reply([item(1)]);
    });
  ensureRepository(paths, run, slug, now);
  expect(current(paths).boundary).toMatchObject({
    cut: late,
    recorded: stamp(now),
  });
  expect(current(paths).subjects['pr:91']).toBeUndefined();
  expect(current(paths).subjects['issue:90']).toBeUndefined();
  expect(run).toHaveBeenCalledTimes(2);
});

test('only the owner shell and roster lead may confirm and the boundary names the writer', () => {
  const lead = () => 'live-lead';
  for (const role of ['builder', 'g6', 'lead']) {
    const paths = pathsOf();
    const env = { FACTORY_AGENT_ROLE: role, PASEO_AGENT_ID: 'other' };
    expect(() =>
      boundaryCommand(
        paths,
        offline,
        ['unmoved', '--confirm'],
        env,
        lead,
        () => {},
      ),
    ).toThrow('current lead');
    expect(current(paths).log_lines).toBe(0);
  }
  for (const author of ['lead', 'owner']) {
    const paths = pathsOf();
    const env =
      author === 'owner'
        ? {}
        : { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: 'live-lead' };
    appendLines(paths, [row(99)]);
    const before = readFileSync(paths.log, 'utf8');
    const out = vi.fn();
    expect(boundaryCommand(paths, offline, ['unmoved'], env, lead, out)).toBe(
      0,
    );
    expect(out).toHaveBeenCalled();
    expect(readFileSync(paths.log, 'utf8')).toBe(before);
    expect(
      boundaryCommand(
        paths,
        api(101),
        ['unmoved', '--confirm'],
        env,
        lead,
        out,
      ),
    ).toBe(0);
    const event = JSON.parse(
      readFileSync(paths.log, 'utf8').trim().split('\n').at(-1)!,
    );
    expect(event.fields.author).toBe(author);
    expect(event.fields.cut).toBeUndefined();
    expect(current(paths).subjects['issue:99'].fields.labels).toContain('hold');
  }
});

test('the preview preserves the original owner hold time through later label refreshes', () => {
  const paths = pathsOf();
  const hold = (issue: number, fields: Record<string, unknown>) =>
    JSON.stringify({
      v: 1,
      by: 'lead:12345678',
      ts: old,
      op: 'set',
      subject: `issue:${issue}`,
      fields,
    });
  appendLines(paths, [
    row(6),
    hold(6, { desk_handoff: 'Waiting for owner', handoff_for: 'owner' }),
    row(6, fresh),
    row(7),
    hold(7, { desk_handoff: 'after owner approval' }),
  ]);
  writeSnapshot(paths);
  const snapshot = JSON.parse(readFileSync(paths.state, 'utf8'));
  delete snapshot.subjects['issue:6'].fields.desk_handoff_since;
  writeFileSync(paths.state, JSON.stringify(snapshot));
  expect(preview(paths, old)).toContain('issue:6 held for owner');
  expect(preview(paths, old)).not.toContain('issue:7 held for owner');
  ensureRepository(paths, api(101, [item(6)]), slug, now);
  expect(
    current(paths).subjects['issue:6'].fields.desk_handoff,
  ).toBeUndefined();
});

test('the cutoff preview excludes a closed block with or without the label', () => {
  const paths = pathsOf();
  for (const n of [17, 18, 19]) {
    const subject = 'issue:' + n;
    const set = (ts: string, fields: Record<string, unknown>, state: string) =>
      JSON.stringify({
        v: 1,
        ts,
        by: 'collector:backlog',
        op: 'set',
        subject,
        state,
        fields,
      });
    appendLines(paths, [
      set(old, { blocked_label: true }, 'open'),
      set(
        fresh,
        n === 18 ? { blocked_label: null } : {},
        n === 19 ? 'open' : 'closed',
      ),
    ]);
  }
  const before = current(paths);
  expect(before.subjects['issue:17'].state).toBe('closed');
  expect(before.subjects['issue:17'].fields.blocked_label).toBe(true);
  expect(before.subjects['issue:18'].state).toBe('closed');
  expect(
    preview(paths, old).filter((line) => line.endsWith(' blocked')),
  ).toEqual(['issue:19 blocked']);
});

test('a quiet upgrade keeps the entire working projection and retries are local', () => {
  const paths = pathsOf();
  const lines = Array.from({ length: 100 }, (_, i) => row(i + 1, fresh));
  appendLines(paths, lines);
  const before = emptyState();
  foldLines(before, lines);
  const run = api(101);
  run
    .mockImplementationOnce(() => reply({ id: 101 }))
    .mockImplementationOnce(() => reply(lines.map((_, i) => item(i + 1, old))))
    .mockImplementationOnce(() => reply([]));
  ensureRepository(paths, run, slug, now);
  expect(run).toHaveBeenCalledTimes(3);
  const { boundary, log_offset, log_id, log_lines, owner_log_scope, ...after } =
    current(paths);
  expect({ ...after, log_offset: 0, log_id: '', log_lines: 100 }).toEqual(
    before,
  );
  expect(boundary).toEqual({ id: 101, slug });
  expect(log_lines).toBe(101);
  expect(log_offset).toBeGreaterThan(0);
  expect(log_id).toBeTruthy();
  expect(owner_log_scope).toBeTruthy();
  ensureRepository(paths, offline, slug);
  expect(current(paths).log_lines).toBe(log_lines);
});

test('replay retires the last old row inclusively and retains later claims, even with a snapshot', () => {
  const paths = pathsOf();
  appendLines(paths, [
    row(1),
    JSON.stringify({
      v: 1,
      by: 'collector:history',
      ts: old,
      op: 'set',
      subject: 'pr:2',
      state: 'landed',
    }),
    row(3, fresh),
  ]);
  writeSnapshot(paths);
  const original = readFileSync(paths.log, 'utf8');
  ensureRepository(paths, api(101, [item(1), item(2), item(3)]), slug, now);
  const state = current(paths);
  expect(state.boundary?.cut).toBe(old);
  expect(state.subjects['issue:1']).toBeUndefined();
  expect(state.subjects['pr:2']).toBeUndefined();
  expect(state.archives?.[0].subjects?.['pr:2'].state).toBe('landed');
  expect(dayReport([], state, old.slice(0, 10)).landed).toBe(1);
  expect(state.subjects['issue:3'].fields.labels).toEqual(['hold']);
  expect(readFileSync(paths.log, 'utf8').startsWith(original)).toBe(true);
});

test('move then rename then move retains the prior cut until the next move', () => {
  const paths = pathsOf();
  ensureRepository(paths, api(101), slug, now);
  appendLines(paths, [row(4)]);
  ensureRepository(paths, api(102), 'example/two', now);
  appendLines(paths, [row(4, stamp(now))]);
  ensureRepository(paths, api(102), 'example/renamed', now);
  expect(current(paths).boundary).toMatchObject({
    id: 102,
    cut: stamp(now),
    slug: 'example/renamed',
  });
  expect(current(paths).subjects['issue:4'].fields.labels).toEqual(['hold']);
  ensureRepository(
    paths,
    api(103),
    'example/three',
    new Date(now.getTime() + 10000),
  );
  expect(current(paths).boundary?.id).toBe(103);
  expect(
    current(paths).archives?.map(
      (period) => period.subjects['issue:4'].updated,
    ),
  ).toEqual([old, stamp(now)]);
  expect(current(paths).subjects['issue:4']).toBeUndefined();
});

test('overlap and a higher number alone need the lead, gaps and clock skew do not', () => {
  for (const items of [[item(3), item(8, '2024-01-01T00:00:00Z')], [item(2)]]) {
    const paths = pathsOf();
    appendLines(paths, [row(3)]);
    const before = readFileSync(paths.log, 'utf8');
    expect(() => ensureRepository(paths, api(101, items), slug, now)).toThrow(
      '--repository-boundary',
    );
    expect(preview(paths, old).join(' ')).toContain('1 numbered');
    expect(readFileSync(paths.log, 'utf8')).toBe(before);
    ensureRepository(paths, api(101), slug, now, old);
    expect(current(paths).subjects['issue:3']).toBeUndefined();
  }
  const paths = pathsOf();
  appendLines(paths, [row(1), row(3)]);
  ensureRepository(
    paths,
    api(101, [item(3, '2025-01-01T00:02:10Z')]),
    slug,
    now,
  );
  expect(current(paths).boundary?.cut).toBeUndefined();
});

test('failed identification, listing and rename preserve both the log and the active state', () => {
  const paths = pathsOf();
  appendLines(paths, [row(1)]);
  const before = readFileSync(paths.log, 'utf8');
  for (const run of [
    offline,
    api(101, [{}]),
    api(101)
      .mockImplementationOnce(() => reply({ id: 101 }))
      .mockImplementationOnce(offline),
  ]) {
    expect(() => ensureRepository(paths, run, slug, now)).toThrow();
    expect(readFileSync(paths.log, 'utf8')).toBe(before);
  }
  ensureRepository(paths, api(101, [item(1, old)]), slug, now);
  const healthy = current(paths);
  expect(() =>
    collectRepository(paths, offline, () => true, 'example/next'),
  ).toThrow('paused');
  expect(() => ensureRepository(paths, offline, 'example/next', now)).toThrow();
  expect(current(paths)).toEqual(healthy);
  expect(() => requireVerifiedRepository(paths, slug)).not.toThrow();
  expect(() => requireVerifiedRepository(paths, 'example/next')).toThrow(
    'paused',
  );
});

test('a retired decision cannot hold a reused issue', () => {
  const paths = pathsOf();
  const by = 'platform:b1b75648';
  appendLines(paths, [
    row(8),
    JSON.stringify({
      v: 1,
      by,
      ts: old,
      op: 'set',
      subject: 'issue:8',
      fields: { claimed_by: by, claimed_at: old },
    }),
    JSON.stringify({
      v: 1,
      by,
      ts: old,
      op: 'ask',
      subject: 'ask:waiting',
      links: ['issue:8'],
      fields: { for: 'owner', question: 'Proceed?', answer_kind: 'ack' },
    }),
  ]);
  const ask = 'ask:waiting';
  expect(decisionIssue(current(paths).subjects[ask])).toBe('8');
  expect(preview(paths, old).join(' ')).toContain('claimed by ' + by);
  expect(preview(paths, old).join(' ')).toContain('holds issue:8');
  ensureRepository(paths, api(101, [item(8)]), slug, now);
  appendLines(paths, [row(8, fresh)]);
  expect(decisionIssue(current(paths).subjects[ask])).toBeNull();
  expect(current(paths).subjects['issue:8'].fields.claimed_by).toBeUndefined();
});

test('a grant, running review and recorded task head follow the repository ID across renames only', () => {
  const paths = pathsOf();
  const head = 'b'.repeat(40);
  const id = '10000000-0000-4000-8000-000000000000';
  const target = { repo: slug, number: 42, head, reviewer: 'g5' as const, id };
  const at = now.toISOString();
  const costs = taskCostsPath(paths.root);
  const heads = { [`${slug}#42`]: head };
  const book = JSON.stringify({
    finished: {},
    told: {},
    backstops: {
      [id]: {
        slot: 'backend-a',
        issue: '42',
        startedAt: at,
        checkedAt: at,
        heads,
      },
    },
  });
  writeFileSync(costs, book);
  const sessions = join(paths.root, 'review-sessions.json');
  writeFileSync(
    sessions,
    JSON.stringify([
      {
        ...target,
        proofPlan: false,
        requestedAt: at,
        status: 'active',
        attempts: 1,
      },
    ]),
  );
  writeRoundGrants(
    paths,
    [
      {
        ...target,
        reason: 'Review the new head',
        by: 'lead:eeeeeeee',
        grantedAt: at,
      },
    ],
    now,
  );
  const retired = {
    ...target,
    id: '20000000-0000-4000-8000-000000000000',
    proofPlan: false,
    requestedAt: at,
    status: 'finished',
    attempts: 1,
    archivedAt: at,
  };
  appendReviewArchive(paths.root, [retired], now, () => {});
  const history = () =>
    readAllReviews(paths, { pulls: { repo: PRODUCT_REPO, from: 42 } });
  const check = (matches: boolean) => {
    const expected = matches
      ? [expect.objectContaining({ repo: PRODUCT_REPO, id })]
      : [];
    expect(readRoundGrants(paths)).toEqual(expected);
    expect(readReviews(paths)).toEqual(expected);
    expect(history().map((row) => row.repo)).toEqual(
      matches ? [PRODUCT_REPO, PRODUCT_REPO] : [],
    );
    const notice = readTaskCosts(paths.root).backstops?.[id];
    expect(notice?.heads).toEqual(heads);
    expect(pullRecords(current(paths), notice!.heads!)).toEqual(
      matches ? { [`${PRODUCT_REPO}#42`]: head } : {},
    );
  };
  expect(savedRepository(paths)(PRODUCT_REPO)).toBe(PRODUCT_REPO);
  expect(savedRepository(paths)(slug)).toBeUndefined();
  check(false);
  ensureRepository(paths, api(101, [item(1)]), slug, now);
  check(false);
  ensureRepository(paths, api(101), 'example/two', now);
  writeSnapshot(paths, now);
  ensureRepository(paths, api(101), PRODUCT_REPO, now);
  check(true);
  withReviews(paths, (_, save) => save());
  expect(JSON.parse(readFileSync(sessions, 'utf8'))[0].repo).toBe(slug);
  ensureRepository(paths, api(102), 'example/next', now);
  check(false);
  expect(savedRepository(paths)(slug)).toBeUndefined();
  expect(savedRepository(paths)(PRODUCT_REPO)).toBeUndefined();
  expect(readFileSync(costs, 'utf8')).toBe(book);
  withReviews(paths, (_, save) => save());
  ensureRepository(paths, api(101), PRODUCT_REPO, now);
  check(true);
});

test('merge receipts follow a verified rename and stay out of a different repository', () => {
  const paths = pathsOf();
  const file = join(paths.root, 'factory-merge.json');
  const receipt = {
    repo: slug,
    said: { '42': 'a receipt' },
    unowned: { '42': 'builder/head' },
  };
  writeFileSync(file, JSON.stringify(receipt));
  ensureRepository(paths, api(101), slug, now);
  expect(readFactoryMerge(paths.root)).toBeNull();
  ensureRepository(paths, api(101), PRODUCT_REPO, now);
  expect(readFactoryMerge(paths.root)).toEqual({
    ...receipt,
    repo: PRODUCT_REPO,
  });
  ensureRepository(paths, api(102), 'example/next', now);
  expect(readFactoryMerge(paths.root)).toBeNull();
  expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(receipt));
});

test('a name that is reused does not transfer grants or sessions of the earlier ID', () => {
  const paths = pathsOf();
  const oldTime = new Date(now.getTime() + 300);
  const newer = new Date('2025-03-02T12:00:00Z');
  const first = '30000000-0000-4000-8000-000000000000';
  const second = '40000000-0000-4000-8000-000000000000';
  const target = {
    repo: PRODUCT_REPO,
    number: 42,
    head: 'a'.repeat(40),
    reviewer: 'g5' as const,
  };
  ensureRepository(paths, api(101), PRODUCT_REPO, oldTime);
  const grants = [
    {
      ...target,
      id: first,
      reason: 'Another round',
      by: 'lead:eeeeeeee',
      grantedAt: oldTime.toISOString(),
    },
  ];
  writeRoundGrants(paths, grants, oldTime);
  const live = join(paths.root, 'review-sessions.json');
  const active = { ...target, proofPlan: false, status: 'active', attempts: 1 };
  writeFileSync(
    live,
    JSON.stringify([
      { ...active, id: first, requestedAt: oldTime.toISOString() },
    ]),
  );
  expect(readReviews(paths)).toHaveLength(1);
  ensureRepository(paths, api(102), 'example/new', now);
  expect(readReviews(paths)).toEqual([]);
  ensureRepository(paths, api(102), PRODUCT_REPO, newer);
  expect(readRoundGrants(paths)).toEqual([]);
  expect(readReviews(paths)).toEqual([]);
  const latest = new Date(newer.getTime() + 1000).toISOString();
  withReviews(paths, (rows, save) => {
    rows.push({ ...active, status: 'active', id: second, requestedAt: latest });
    save();
  });
  expect(readReviews(paths).map((row) => row.id)).toEqual([second]);
  expect(savedRepository(paths)(PRODUCT_REPO)).toBeUndefined();
  expect(
    savedRepository(paths)(PRODUCT_REPO, oldTime.toISOString()),
  ).toBeUndefined();
  expect(savedRepository(paths)(PRODUCT_REPO, latest)).toBe(PRODUCT_REPO);
});

test('compacting a renamed session retains the original archive key', () => {
  const paths = pathsOf();
  ensureRepository(paths, api(101), slug, now);
  ensureRepository(paths, api(101), PRODUCT_REPO, now);
  const at = now.toISOString();
  const archived = {
    repo: slug,
    number: 42,
    reviewer: 'g5',
    head: 'a'.repeat(40),
    proofPlan: false,
    status: 'finished',
    attempts: 1,
    id: '50000000-0000-4000-8000-000000000000',
    requestedAt: at,
    archivedAt: at,
  };
  writeFileSync(
    join(paths.root, 'review-sessions.json'),
    JSON.stringify([archived]),
  );
  expect(
    compactReviews(paths, new Date(now.getTime() + 1000), { olderThanMs: 0 }),
  ).toBe(1);
  expect(
    readFileSync(
      join(paths.root, reviewArchiveMonthFile(at.slice(0, 7))),
      'utf8',
    ),
  ).toBe(JSON.stringify(archived) + '\n');
  expect(
    readAllReviews(paths, { pulls: { repo: PRODUCT_REPO, from: 42 } })[0]?.repo,
  ).toBe(PRODUCT_REPO);
});

test('status before a move accepts a seat listing without review request details', () => {
  const paths = pathsOf();
  const list = vi.fn(() => []);
  writeFileSync(
    join(paths.root, 'review-sessions.json'),
    JSON.stringify([
      { agent: '40000000-0000-4000-8000-000000000000', status: 'active' },
    ]),
  );
  expect(retiredReviewLines(paths, list)).toEqual([]);
  ensureRepository(paths, api(101), slug, new Date(old));
  ensureRepository(paths, api(101), PRODUCT_REPO, new Date(fresh));
  expect(retiredReviewLines(paths, list)).toEqual([]);
  expect(list).not.toHaveBeenCalled();
});

test('only the explicitly selected idle session of a proven retired repository is archived once', () => {
  const paths = pathsOf();
  const id = '30000000-0000-4000-8000-000000000000';
  const agent = '40000000-0000-4000-8000-000000000000';
  const workspace = 'wks_abcdef';
  const row = {
    repo: slug,
    number: 42,
    head: 'a'.repeat(40),
    reviewer: 'g5',
    id,
    agent,
    workspace,
    proofPlan: false,
    requestedAt: old,
    status: 'finished',
    attempts: 1,
    finishedAt: fresh,
  };
  const file = join(paths.root, 'review-sessions.json');
  const session = {
    id: agent,
    status: 'idle',
    workspaceId: workspace,
    host: 'local',
    updatedAt: old,
    labels: {
      team: TASK_PROJECT.team,
      role: REVIEW_ROLES.g5.label,
      [REVIEW_LABEL]: id,
    },
    backgroundWork: { count: 0 },
  };
  const detail = { id: agent, archived: false, cost: 1.25, status: 'idle' };
  const runtime = {
    list: () => [session],
    inspect: () => detail,
    archive: vi.fn(),
  };
  const retire = () => retireReviewSession(paths, agent, runtime);
  writeFileSync(file, JSON.stringify([row]));
  expect(retire).toThrow(/retired repository/);
  expect(runtime.archive).not.toHaveBeenCalled();
  expect(storedReviews(paths)).toEqual([row]);
  ensureRepository(paths, api(101), FACTORY.repo, new Date(old));
  ensureRepository(paths, api(101), slug, new Date(old));
  ensureRepository(paths, api(101), PRODUCT_REPO, new Date(fresh));
  writeFileSync(file, JSON.stringify([row]));
  expect(retiredReviewLines(paths, runtime.list)).toEqual([]);
  expect(retire).toThrow(/retired repository/);
  ensureRepository(paths, api(102), 'example/new', now);
  expect(retire).toThrow(/retired repository/);
  ensureRepository(
    paths,
    api(102),
    PRODUCT_REPO,
    new Date(now.getTime() + 1000),
  );
  writeFileSync(file, JSON.stringify([{ ...row, repo: FACTORY.repo }]));
  expect(retire).toThrow(/retired repository/);
  writeFileSync(file, JSON.stringify([{ ...row, repo: 'example/unknown' }]));
  expect(retire).toThrow(/retired repository/);
  writeFileSync(file, JSON.stringify([row]));
  expect(retiredReviewLines(paths, runtime.list)).toEqual([
    `Retired repository: G5 ${slug}#42 session ${agent} last activity ${old}`,
  ]);
  detail.status = 'running';
  expect(retire).toThrow(/idle/);
  detail.status = 'idle';
  session.host = 'remote';
  expect(retire).toThrow(/ownership/);
  session.host = 'local';
  session.status = 'running';
  expect(retire).toThrow(/idle/);
  session.status = 'idle';
  session.backgroundWork.count = 1;
  expect(retire).toThrow(/background/);
  session.backgroundWork.count = 0;
  session.labels.role = 'lead';
  expect(retire).toThrow(/ownership/);
  session.labels.role = REVIEW_ROLES.g5.label;
  expect(runtime.archive).not.toHaveBeenCalled();
  expect(storedReviews(paths)).toEqual([row]);
  expect(() =>
    retireReviewSession(paths, agent, {
      ...runtime,
      archive: () => {
        throw new Error('archive refused');
      },
    }),
  ).toThrow(/archive refused/);
  expect(storedReviews(paths)).toEqual([row]);
  expect(retire()).toBe('Archived');
  expect(retiredReviewLines(paths, runtime.list)).toEqual([]);
  const saved = readFileSync(file, 'utf8');
  expect(retire()).toBe('Already archived');
  expect(readFileSync(file, 'utf8')).toBe(saved);
  expect(runtime.archive).toHaveBeenCalledExactlyOnceWith(agent, {
    keepWorkspace: true,
  });
  expect(storedReviews(paths)).toEqual([
    {
      ...row,
      archivedAt: expect.any(String),
      cost: expect.objectContaining({ amount: 1.25 }),
    },
  ]);

  // An interrupted archive already reached the runtime. Only its queue stamp is owed.
  const original = {
    ...row,
    verdict: { word: 'APPROVE', id: 1 },
    cost: { amount: 2.5, model: 'original', at: fresh, created: old },
  };
  writeFileSync(file, JSON.stringify([original]));
  detail.archived = true;
  expect(retire()).toBe('Archived');
  expect(runtime.archive).toHaveBeenCalledTimes(1);
  expect(storedReviews(paths)).toEqual([
    { ...original, archivedAt: expect.any(String) },
  ]);
});

test('release-builder checks the current lead before accessing a runner', async () => {
  const paths = pathsOf();
  const lead = '50000000-0000-4000-8000-000000000000';
  const id = '60000000-0000-4000-8000-000000000000';
  writeFileSync(
    rosterPath(paths.root),
    `## Roster

| Role | Agent ID |
| --- | --- |
| Lead | ${lead} |
`,
  );
  try {
    vi.stubEnv('FACTORY_HOME', paths.root);
    vi.stubEnv('FACTORY_INSTALLATION_HOME', paths.root);
    for (const key of SESSION_ID_VARIABLES) vi.stubEnv(key, undefined);
    const args = [id, '--reason', 'removed', '--accept-loss'];
    expect(await releaseBuilder.run([id])).toBe(2);
    await expect(releaseBuilder.run(args)).rejects.toThrow(
      'only the current lead',
    );
    vi.stubEnv('PASEO_AGENT_ID', lead);
    vi.stubEnv('FACTORY_AGENT_ROLE', 'builder');
    await expect(releaseBuilder.run(args)).rejects.toThrow(
      'only the current lead',
    );
    vi.stubEnv('PASEO_AGENT_ID', id);
    vi.stubEnv('FACTORY_AGENT_ROLE', 'lead');
    await expect(releaseBuilder.run(args)).rejects.toThrow(
      'only the current lead',
    );
    vi.stubEnv('PASEO_AGENT_ID', lead);
    writeInstallationSettings(paths.root, { runtime: 'standalone', hosts: [] });
    const sessions = createSessionStore({ home: paths.root });
    const runtime = createStandaloneRuntime({
      home: paths.root,
      run: realRunner,
    });
    // A removed host has no transport. Exercise the real roster, archive and claim log.
    const at = new Date().toISOString();
    const labels = {
      team: TASK_PROJECT.team,
      role: 'backend-a',
      [TASK_LABEL]: '8',
    };
    sessions.create({
      version: 1,
      id,
      role: 'backend-a',
      labels,
      host: 'gone',
      cwd: '/runner/build',
      entry: { provider: 'claude' },
      env: {},
      provider: { sessionId: id, started: true },
      turns: 1,
      status: 'idle',
      costUsd: 0,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    });
    const holder = 'backend-a:60000000';
    appendLines(paths, [
      row(8),
      JSON.stringify({
        v: 1,
        by: holder,
        ts: fresh,
        op: 'set',
        subject: 'issue:8',
        fields: { claimed_by: holder, claimed_at: fresh },
      }),
    ]);
    expect(current(paths).subjects['issue:8'].fields.claimed_by).toBe(holder);
    runtime.checkBuilder!(id, '8', () => true);
    for (const wrong of [{ team: 'other' }, { role: REVIEW_ROLES.g5.label }]) {
      sessions.update(id, (one) => ({
        ...one,
        labels: { ...labels, ...wrong },
      }));
      await expect(releaseBuilder.run(args)).rejects.toThrow(
        'builder of this project',
      );
      expect(sessions.read(id).status).toBe('idle');
    }
    sessions.update(id, (one) => ({ ...one, labels }));
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const refuse = vi
      .spyOn(idleTasks, 'releaseArchivedClaim')
      .mockReturnValueOnce({
        written: false,
        refused: true,
        reason: 'fixture refusal',
      });
    try {
      await expect(releaseBuilder.run(args)).rejects.toThrow('fixture refusal');
      expect(sessions.read(id).status).toBe('archived');
      expect(current(paths).subjects['issue:8'].fields.claimed_by).toBe(holder);
      expect(await releaseBuilder.run(args)).toBe(0);
      expect(
        current(paths).subjects['issue:8'].fields.claimed_by,
      ).toBeUndefined();
      expect(current(paths).subjects['issue:8'].fields.released_claim).toBe(
        holder,
      );
      expect(await releaseBuilder.run(args)).toBe(0);
      expect(
        readFileSync(sessions.logPath(id), 'utf8').match(
          /released by lead: removed/g,
        ),
      ).toHaveLength(1);
    } finally {
      stdout.mockRestore();
      refuse.mockRestore();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

test('retire-review requires one full session ID and the owner shell or current lead', async () => {
  const paths = pathsOf();
  const lead = '50000000-0000-4000-8000-000000000000';
  const agent = '60000000-0000-4000-8000-000000000000';
  writeFileSync(
    rosterPath(paths.root),
    `## Roster

| Role | Agent ID |
| --- | --- |
| Lead | ${lead} |
`,
  );
  const file = join(paths.root, 'review-sessions.json');
  writeFileSync(file, '[]');
  const retire = vi
    .spyOn(retirement, 'retireReviewSession')
    .mockReturnValue('Archived');
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    vi.stubEnv('FACTORY_HOME', paths.root);
    vi.stubEnv('FACTORY_INSTALLATION_HOME', paths.root);
    for (const key of SESSION_ID_VARIABLES) vi.stubEnv(key, undefined);
    vi.stubEnv('FACTORY_AGENT_ROLE', undefined);
    expect(await command.run([])).toBe(2);
    expect(await command.run([agent, lead])).toBe(2);
    expect(await command.run(['invalid'])).toBe(2);
    vi.stubEnv('PASEO_AGENT_ID', lead);
    vi.stubEnv('FACTORY_AGENT_ROLE', 'builder');
    expect(await command.run([agent])).toBe(1);
    vi.stubEnv('PASEO_AGENT_ID', agent);
    vi.stubEnv('FACTORY_AGENT_ROLE', 'lead');
    expect(await command.run([agent])).toBe(1);
    expect(retire).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe('[]');
    vi.stubEnv('PASEO_AGENT_ID', lead);
    expect(await command.run([agent])).toBe(0);
    expect(retire).toHaveBeenCalledExactlyOnceWith(
      paths,
      agent,
      expect.anything(),
    );
    vi.stubEnv('PASEO_AGENT_ID', undefined);
    vi.stubEnv('FACTORY_AGENT_ROLE', undefined);
    expect(await command.run([agent])).toBe(0);
    expect(retire).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
    retire.mockRestore();
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

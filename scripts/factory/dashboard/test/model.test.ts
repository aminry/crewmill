import { ownerRequests } from '../src/views.ts';
import { describe, expect, test } from 'vitest';
import {
  buildModel,
  isPointer,
  ownerAsks,
  prNumbers,
  sameSha,
  showsInLog,
} from '../src/model.ts';
import type { FactoryState } from '../src/types.ts';
import type { Ticket } from '../src/model.ts';
import { NOW, tonight } from './fixtures/tonight.ts';
import { withFollowUps } from './fixtures/follow-ups.ts';
import { variant } from './fixtures/variants.ts';

const MINUTE = 60_000;

const ticketName = (ticket: Ticket) =>
  ticket.type === 'pr'
    ? ticket.pr.n
    : ticket.type === 'train'
      ? `T${ticket.train.n}`
      : ticket.type === 'gate'
        ? ticket.gate.key
        : ticket.type === 'build'
          ? `build:${ticket.sha?.slice(0, 8)}`
          : ticket.type === 'head'
            ? `head:${ticket.sha?.slice(0, 8)}`
            : ticket.type === 'more'
              ? `more:${ticket.count}`
              : ticket.deploy.id;
const stationsOf = (state: FactoryState) => {
  const model = buildModel(state, NOW);
  return (station: string) =>
    model.rail
      .find((item) => item.station === station)!
      .tickets.map(ticketName);
};

describe('Needs you', () => {
  test('shows only open asks addressed to the owner, oldest first', () => {
    const { state } = tonight();
    expect(ownerAsks(state).map((ask) => ask.key)).toEqual([
      'ask:outlook-sign-in',
      'ask:staging-reset',
      'ask:dashboard-push',
    ]);
  });

  test('marks asks overdue after 24 hours and puts them first', () => {
    const { state } = tonight();
    state.subjects!['ask:dashboard-push']!.since = new Date(
      NOW - 24 * 60 * MINUTE - 1,
    ).toISOString();
    state.subjects!['ask:outlook-sign-in']!.since = new Date(
      NOW - 24 * 60 * MINUTE,
    ).toISOString();
    expect(ownerAsks(state, NOW).slice(0, 2)).toMatchObject([
      { key: 'ask:dashboard-push', overdue: true },
      { key: 'ask:outlook-sign-in', overdue: false },
    ]);
  });

  test('leaves out a resolved ask even when its subject remains', () => {
    const { state } = tonight();
    state.asks_open = ['ask:outlook-sign-in'];
    expect(ownerAsks(state).map((ask) => ask.key)).toEqual([
      'ask:outlook-sign-in',
    ]);
  });

  test('gates an ask tagged with an approval class (G6 condition 6)', () => {
    const asks = ownerAsks(tonight().state);
    expect(asks.find((ask) => ask.key === 'ask:staging-reset')?.gated).toBe(
      'Standing-approval exception',
    );
    expect(
      asks.find((ask) => ask.key === 'ask:dashboard-push')?.gated,
    ).toBeUndefined();
  });

  test('treats an approval class it does not know as gated', () => {
    const { state } = tonight();
    state.subjects!['ask:dashboard-push']!.fields!.approval = 'new-kind';
    expect(
      ownerAsks(state).find((ask) => ask.key === 'ask:dashboard-push')?.gated,
    ).toBe('Needs the lead');
  });

  test('marks production asks for individual passkey confirmation instead of gating them', () => {
    const { state } = tonight();
    state.subjects!['ask:dashboard-push']!.fields!.approval = 'production';
    const ask = ownerAsks(state).find(
      (item) => item.key === 'ask:dashboard-push',
    );
    expect(ask?.production).toBe(true);
    expect(ask?.gated).toBeUndefined();
  });

  test('carries the options and the recommended one', () => {
    const ask = ownerAsks(tonight().state).find(
      (item) => item.key === 'ask:dashboard-push',
    )!;
    expect(ask.options.map((option) => option.id)).toEqual(['yes', 'no']);
    expect(ask.recommend?.label).toBe('Turn them on');
    expect(ask.from).toBe('lead');
  });

  test('drops malformed options instead of failing', () => {
    const { state } = tonight();
    state.subjects!['ask:outlook-sign-in']!.fields!.options = [
      { id: 'ok', label: 'Looks right' },
      { id: '', label: 'Empty' },
      null,
      'text',
    ];
    const ask = ownerAsks(state).find(
      (item) => item.key === 'ask:outlook-sign-in',
    )!;
    expect(ask.options).toEqual([{ id: 'ok', label: 'Looks right' }]);
  });

  test('carries summary without title fallback, collector body, recommendWhy and GitHub-only links', () => {
    const { state } = tonight();
    state.repository = 'acme/shop';
    const legacy = ownerAsks(state, NOW).find(
      (item) => item.key === 'ask:dashboard-push',
    )!;
    // Never falls back to title when fields.summary is absent.
    expect(legacy.summary).toBeUndefined();

    state.subjects!['ask:packages-cut'] = {
      kind: 'ask',
      id: 'packages-cut',
      title: 'Cut shared packages before release?',
      state: 'open',
      since: '2026-12-01T10:52:00Z',
      role: 'lead',
      links: [
        'issue:3621',
        'pr:3640',
        'url:https://evil.example/phish',
        'url:https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      ],
      fields: {
        for: 'owner',
        question: 'Cut shared packages before release?',
        summary:
          'We need to decide whether to split the shared packages before the release cut. Waiting keeps the cut smaller, while splitting now unblocks two follow-up PRs.',
        options: [
          { id: '1', label: 'Split now' },
          { id: '2', label: 'Wait until after release' },
        ],
        recommend: '1',
        recommend_why: 'Unblocks both pending PRs with low migration risk.',
        answer_kind: 'choice',
        context:
          'url:https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      },
    };
    state.asks_open!.push('ask:packages-cut');
    state.ask_bodies = {
      'ask:packages-cut': {
        comment_id: '7869187002',
        body: '## Context\n\nFull explanation in the comment.',
        url: 'https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
        issue: '3621',
        repo: 'acme/shop',
        fetched_at: '2026-12-01T10:54:00Z',
      },
    };
    const rich = ownerAsks(state, NOW).find(
      (item) => item.key === 'ask:packages-cut',
    )!;
    expect(rich.summary).toContain('split the shared packages');
    expect(rich.body).toBe('## Context\n\nFull explanation in the comment.');
    expect(rich.recommendWhy).toBe(
      'Unblocks both pending PRs with low migration risk.',
    );
    expect(rich.links).toEqual([
      {
        kind: 'issue',
        label: 'Issue #3621',
        url: 'https://github.com/acme/shop/issues/3621',
      },
      {
        kind: 'comment',
        label: 'Comment',
        url: 'https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      },
      {
        kind: 'pr',
        label: 'PR #3640',
        url: 'https://github.com/acme/shop/pull/3640',
      },
    ]);

    // Bare comment:<id> pointing to a PR comment derives pull kind from bodyMeta.url without duplicating links.
    state.subjects!['ask:pr-comment-bare'] = {
      kind: 'ask',
      id: 'pr-comment-bare',
      title: 'Accept PR comment change?',
      state: 'open',
      since: '2026-12-01T10:53:00Z',
      role: 'lead',
      links: ['comment:9001'],
      fields: {
        for: 'owner',
        question: 'Accept PR comment change?',
        summary: 'Summary for a bare PR comment ask.',
        answer_kind: 'ack',
      },
    };
    state.asks_open!.push('ask:pr-comment-bare');
    state.ask_bodies['ask:pr-comment-bare'] = {
      comment_id: '9001',
      body: 'Details on the PR.',
      url: 'https://github.com/acme/shop/pull/42#issuecomment-9001',
      issue: '42',
      repo: 'acme/shop',
      fetched_at: '2026-12-01T10:54:00Z',
    };
    const prAsk = ownerAsks(state, NOW).find(
      (item) => item.key === 'ask:pr-comment-bare',
    )!;
    expect(prAsk.links).toEqual([
      {
        kind: 'comment',
        label: 'Comment',
        url: 'https://github.com/acme/shop/pull/42#issuecomment-9001',
      },
      {
        kind: 'pr',
        label: 'PR #42',
        url: 'https://github.com/acme/shop/pull/42',
      },
    ]);
  });
});

describe('Landing', () => {
  test('lists open trains, the queue by landing time, and the blocked', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.openTrains.map((train) => train.n)).toEqual(['232']);
    expect(model.openTrains[0]!.members).toHaveLength(6);
    // Equal landing times: the one waiting longest first.
    expect(model.queue.slice(0, 4).map((pr) => pr.n)).toEqual([
      '1386',
      '1398',
      '1399',
      '1390',
    ]);
    expect(model.blocked.map((pr) => [pr.n, pr.reason])).toEqual([
      ['1357', 'Breakpoint short at 1181 px'],
      ['1397', 'Repeats wait for the remote queue'],
    ]);
  });

  test('keeps PRs riding a train out of the queue', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.queue.map((pr) => pr.n)).not.toContain('1378');
  });

  test('shows what landed in the last day, newest first', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.landed.map((train) => train.n)).toEqual([
      '231',
      '228',
      '227',
      '226',
    ]);
  });

  test('puts each PR at its station by what has happened to it', () => {
    const at = stationsOf(tonight().state);
    expect(at('review')).toEqual(['1357', '1381', '1405']);
    // A blocked PR G5 approved waits at Approved, before the others.
    expect(at('approved')).toEqual(['1397', '1398', '1399']);
    expect(at('checks')).toEqual(['1386', '1390']);
    // The members of train 232 ride on its ticket.
    expect(at('train')).toEqual(['T232']);
    // Main's head is train 231's commit, which production doesn't run yet.
    expect(at('main')).toEqual(['head:efd055fa']);
    // Staging: the build it runs, then the gate on that build.
    expect(at('staging')).toEqual(['build:efd055fa', 'gate:46628001']);
    expect(at('production')).toEqual(['4j', '4i', '4h']);
  });

  test('places drafts by their evidence, not by being drafts', () => {
    const { state } = tonight();
    const subjects = state.subjects!;
    subjects['pr:1381']!.state = 'draft';
    subjects['pr:1381']!.fields = { draft: true };
    subjects['pr:1398']!.state = 'draft';
    subjects['pr:1398']!.fields = { draft: true, g5Verdict: 'APPROVE' };
    subjects['pr:1386']!.state = 'draft';
    subjects['pr:1386']!.fields = {
      draft: true,
      g5Verdict: 'APPROVE',
      blockResult: 'PASS',
    };
    const model = buildModel(state, NOW);
    const at = stationsOf(state);
    expect(at('review')).toContain('1381');
    expect(at('approved')).toContain('1398');
    expect(at('checks')).toContain('1386');
    expect(model.queue.find((pr) => pr.n === '1381')?.draft).toBe(true);
    expect(model.queue.find((pr) => pr.n === '1399')?.draft).toBe(false);
  });

  // A queue batch stacked on another's pull request keeps it in its title, and
  // stays open after that one has landed.
  test('a member that has landed no longer rides an open train', () => {
    const { state } = tonight();
    const before = buildModel(state, NOW).openTrains[0]!;
    const [gone, ...left] = before.members;
    state.subjects![`pr:${gone}`] = {
      kind: 'pr',
      id: String(gone),
      state: 'landed',
      since: new Date(NOW).toISOString(),
    };
    const model = buildModel(state, NOW);
    const train = model.openTrains.find((item) => item.n === before.n)!;
    expect(train.members).toEqual(left);
    const ticket = model.rail
      .flatMap((station) => station.tickets)
      .find((item) => item.type === 'train' && item.train.n === before.n);
    expect(ticket).toMatchObject({ train: { members: left } });
  });

  test('a PR marked ready is no draft, whatever state it first showed', () => {
    const { state } = tonight();
    const subjects = state.subjects!;
    // The collector keeps `draft` as the state of a PR that was once a draft.
    subjects['pr:1381']!.state = 'draft';
    subjects['pr:1381']!.fields = { draft: false, labels: ['no-task'] };
    subjects['pr:1398']!.state = 'draft';
    subjects['pr:1398']!.fields = { draft: false, labels: ['queued'] };
    subjects['pr:1386']!.state = 'draft';
    subjects['pr:1386']!.fields = { draft: true, labels: ['queued'] };
    const model = buildModel(state, NOW);
    const pr = (n: string) => model.queue.find((one) => one.n === n);
    expect(pr('1381')).toMatchObject({ draft: false, queue: 'ready' });
    expect(pr('1398')).toMatchObject({ draft: false, queue: 'queued' });
    // A draft is no candidate for the queue, label or not.
    expect(pr('1386')?.draft).toBe(true);
    expect(pr('1386')?.queue).toBeUndefined();
  });

  test('shows a PR riding a train the state does not hold on its own', () => {
    const { state } = tonight();
    delete state.subjects!['train:232'];
    expect(stationsOf(state)('train')).toEqual([
      '1378',
      '908',
      '985',
      '992',
      '1092',
      '993',
    ]);
  });

  test('Main shows its head, then what production does not run yet', () => {
    const { state } = tonight();
    state.production!.deploy = 'deploy:4h';
    state.production!.at = '2026-12-01T08:02:00Z';
    // Production is 4h (08:02Z): trains 227, 228 and 231 landed after it;
    // 231 is the head.
    const at = stationsOf(state);
    expect(at('main')).toEqual(['head:efd055fa', 'T228', 'T227']);
  });

  test('takes main’s head from the state when the collector records it', () => {
    const { state } = tonight();
    state.main = {
      sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
      at: '2026-12-01T10:54:00Z',
      train: '241',
    };
    const model = buildModel(state, NOW);
    expect(model.main).toEqual(state.main);
    expect(stationsOf(state)('main')[0]).toBe('head:47196754');
  });
});

describe('what the live collector writes', () => {
  const live = () => variant('live')!.state;

  test('a landed train’s time is when it landed, not the day the collector backfilled it', () => {
    const model = buildModel(live(), NOW);
    // Trains 1, 2 and 3 landed in November; the collector set their state today.
    // After them come the twelve of the busy morning, newest first.
    expect(model.landed.map((train) => train.n)).toEqual([
      '231',
      '228',
      '227',
      '226',
      '225',
      '224',
      '223',
      ...Array.from({ length: 12 }, (_, n) => String(210 + n)),
    ]);
    expect(model.landed[0]!.since).toBe('2026-12-01T10:23:13Z');
  });

  test('Main lists the trains the collector says production does not run, and counts the rest', () => {
    const at = stationsOf(live());
    // The head is train 231; the other six wait, four shown and two counted.
    expect(at('main')).toEqual([
      'head:efd055fa',
      'T228',
      'T227',
      'T226',
      'T225',
      'more:2',
    ]);
  });

  test('keeps a gate’s `confirmed` and a wave’s finish', () => {
    const state = live();
    state.subjects!['wave:0']!.fields!.finished = '2026-11-30T20:00:00Z';
    const model = buildModel(state, NOW);
    expect(model.staging?.gate?.confirmed).toBe(false);
    expect(model.waves.find((wave) => wave.id === '0')?.finished).toBe(
      '2026-11-30T20:00:00Z',
    );
  });
});

describe('smoke and slots', () => {
  test('reads the latest production smoke run when the collector records it', () => {
    const { state } = tonight();
    state.subjects!['smoke:production'] = {
      kind: 'smoke',
      id: 'production',
      state: 'passed',
      since: '2026-12-01T06:13:50Z',
      fields: { at: '2026-12-01T06:13:50Z', event: 'schedule' },
    };
    expect(buildModel(state, NOW).smoke).toEqual({
      state: 'passed',
      at: '2026-12-01T06:13:50Z',
      event: 'schedule',
    });
    expect(buildModel(tonight().state, NOW).smoke).toBeUndefined();
  });

  test('counts the heavy slots held', () => {
    expect(buildModel(tonight().state, NOW).slots).toEqual({
      held: 1,
      total: 1,
    });
  });
});

describe('Production', () => {
  test('skips the collector’s pointer subjects, so no deploy shows twice', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.production?.id).toBe('4j');
    expect(model.previousDeploys.map((deploy) => deploy.id)).not.toContain(
      'production',
    );
    expect(
      isPointer({ kind: 'deploy', id: '5', fields: { deploy: 'x' } }),
    ).toBe(true);
    expect(isPointer({ kind: 'deploy', id: '5', fields: {} })).toBe(false);
  });

  test('shows the build production serves when no ledger deploy names it', () => {
    // The ledger's newest deploy is not what runs: the health endpoint says a
    // later build does, and the collector's pointer is the only record of it
    // (2026-12-09: the Brief kept showing b2c11d9b while 3912a000 served).
    const { state } = tonight();
    const served = '3912a0004dfba1b01adec1667947e8a6493c6a5d';
    state.subjects!['deploy:production'] = {
      kind: 'deploy',
      id: 'production',
      title: 'Production runs 3912a000 (no ledger line)',
      state: 'done',
      since: '2026-12-01T18:02:50Z',
      sha: served,
      fields: {
        env: 'production',
        build: served,
        finished: '2026-12-02T06:11:16Z',
      },
    };
    state.production = {
      deploy: 'deploy:production',
      sha: served,
      at: '2026-12-02T06:11:16Z',
    };
    const model = buildModel(state, NOW);
    expect(model.production?.sha).toBe(served);
    expect(model.production?.at).toBe('2026-12-02T06:11:16Z');
    // The ledger's deploys stay in the list, behind it, and it shows once.
    expect(model.previousDeploys.map((deploy) => deploy.id)).toContain('4j');
    expect(model.previousDeploys.map((deploy) => deploy.sha)).not.toContain(
      served,
    );
    const rail = model.rail.find((item) => item.station === 'production')!;
    expect(rail.tickets[0]).toMatchObject({ type: 'deploy', current: true });
  });

  test('a pointer that names a deploy of the ledger shows that deploy, as before', () => {
    const { state } = tonight();
    state.subjects!['deploy:production'] = {
      kind: 'deploy',
      id: 'production',
      state: 'done',
      since: '2026-12-01T18:02:50Z',
      fields: { env: 'production', deploy: 'deploy:4i' },
    };
    state.production = { deploy: 'deploy:4i' };
    expect(buildModel(state, NOW).production?.id).toBe('4i');
  });

  test('gives staging only a gate that ran on the build staging runs', () => {
    const fixture = variant('collector')!;
    const model = buildModel(fixture.state, NOW);
    expect(model.staging?.sha).toBe('471967544eaf284eecc21cc6931f0f1d22da3294');
    expect(model.staging?.gate).toBeUndefined();
    const station = model.rail.find((item) => item.station === 'staging')!;
    expect(station.tickets).toEqual([
      {
        type: 'build',
        sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
        at: '2026-12-01T10:40:00Z',
      },
    ]);
  });

  test('matches a gate to staging by SHA, either abbreviated', () => {
    expect(sameSha('efd055fa', 'efd055fa4c3b2a19')).toBe(true);
    expect(sameSha('efd055fa4c3b2a19', 'efd055fb4c3b2a19')).toBe(false);
    expect(sameSha('efd05', 'efd055fa')).toBe(false);
    expect(sameSha(undefined, 'efd055fa')).toBe(false);
  });

  test('names the deploy state.json points at, with its smoke', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.production?.id).toBe('4j');
    expect(model.production?.smoke).toBe('13/13');
    expect(model.production?.smokeOk).toBe(true);
    expect(model.previousDeploys.map((deploy) => deploy.id)).toEqual([
      '4i',
      '4h',
    ]);
    expect(model.staging?.gate?.state).toBe('running');
  });

  test('reads a partial smoke as failed', () => {
    const { state } = tonight();
    state.subjects!['deploy:4j']!.fields!.smoke = '12/13';
    expect(buildModel(state, NOW).production?.smokeOk).toBe(false);
  });
});

describe('Plan', () => {
  test('orders waves by target, with epics counted from their tasks', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.waves.map((wave) => wave.id)).toEqual(['0', '2a', '2b']);
    const wave = model.waves[1]!;
    expect([wave.done, wave.total]).toEqual([97, 109]);
    expect(wave.epics.map((epic) => [epic.id, epic.done, epic.total])).toEqual([
      ['E1', 25, 25],
      ['E2', 31, 34],
      ['E7', 30, 36],
      ['X1', 7, 8],
      ['OPS', 4, 6],
    ]);
  });

  test('leaves dropped tasks out of an epic', () => {
    const { state } = tonight();
    state.subjects!['task:2a-OPS-06']!.state = 'dropped';
    const ops = buildModel(state, NOW).waves[1]!.epics.find(
      (epic) => epic.id === 'OPS',
    )!;
    expect([ops.done, ops.total]).toEqual([4, 5]);
  });
});

describe('Plan with follow-up issues', () => {
  const waves = () => buildModel(withFollowUps(), NOW).waves;
  const wave = (id: string) => waves().find((one) => one.id === id)!;
  const epic = (id: string, key: string) =>
    wave(id).epics.find((one) => one.id === key)!;

  test("a wave counts its plan tasks plus its issues, a task's own issue once", () => {
    expect(wave('2a')).toMatchObject({
      done: 99,
      total: 114,
      plan: { done: 97, total: 109 },
      followUps: { open: 3, closed: 2 },
    });
  });

  test('so does each epic, and an issue with no epic is under Other', () => {
    expect(epic('2a', 'E7')).toMatchObject({
      done: 31,
      total: 39,
      plan: { done: 30, total: 36 },
      followUps: { open: 2, closed: 1 },
    });
    expect(epic('2a', 'OPS')).toMatchObject({
      done: 4,
      total: 7,
      followUps: { open: 1, closed: 0 },
    });
    expect(wave('2a').epics.at(-1)).toMatchObject({
      id: 'Other',
      done: 1,
      total: 1,
      plan: null,
    });
    // A plan epic without follow-ups reads as before.
    expect(epic('2a', 'E1')).toMatchObject({
      done: 25,
      total: 25,
      followUps: { open: 0, closed: 0 },
    });
  });

  test("epics keep the plan's order, then follow-up-only ones, and Other last", () => {
    const state = withFollowUps();
    state.subjects!['issue:940'] = {
      kind: 'issue',
      id: '940',
      title: 'an epic the wave has no task in',
      state: 'open',
      fields: { backlog: true, wave: '2a', epic: 'E0' },
    };
    expect(
      buildModel(state, NOW)
        .waves.find((one) => one.id === '2a')!
        .epics.map((one) => one.id),
    ).toEqual(['E1', 'E2', 'E7', 'X1', 'OPS', 'E0', 'Other']);
  });

  test('a wave that exists only as a label has a lane and an epic, with no dates', () => {
    expect(waves().map((one) => one.id)).toEqual(['0', '2a', '2b', 'ci-v2']);
    expect(wave('ci-v2')).toEqual({
      key: 'wave:ci-v2',
      id: 'ci-v2',
      title: 'CI v2',
      state: 'running',
      total: 3,
      done: 1,
      plan: null,
      followUps: { open: 2, closed: 1 },
      epics: [
        {
          id: 'INF',
          title: 'CI v2 - faster, cheaper CI',
          total: 3,
          done: 1,
          plan: null,
          followUps: { open: 2, closed: 1 },
        },
      ],
    });
  });

  test('the factory wave is named Factory, and its epic takes its epic issue title', () => {
    const state = withFollowUps();
    state.subjects!['issue:959'] = {
      kind: 'issue',
      id: '959',
      title: 'alpha work',
      state: 'open',
      fields: { backlog: true, wave: 'alpha', epic: 'E7' },
    };
    const item = (id: string, open: boolean) => ({
      kind: 'issue' as const,
      id,
      title: `factory work ${id}`,
      state: open ? 'open' : 'closed',
      fields: {
        backlog: true,
        wave: 'factory',
        epic: 'FAC',
        epic_title: 'Factory and process',
      },
    });
    state.subjects!['issue:960'] = item('960', true);
    state.subjects!['issue:961'] = item('961', false);
    state.subjects!['issue:962'] = item('962', false);
    expect(
      buildModel(state, NOW).waves.find((one) => one.id === 'factory'),
    ).toMatchObject({
      title: 'Factory',
      state: 'running',
      done: 2,
      total: 3,
      epics: [{ id: 'FAC', title: 'Factory and process', done: 2, total: 3 }],
    });
    expect(
      buildModel(state, NOW).waves.find((one) => one.id === 'alpha')!.title,
    ).toBe('Alpha');
  });

  test('a label-only wave with nothing closed is not-started, and done when all are closed', () => {
    const state = withFollowUps();
    state.subjects!['issue:950'] = {
      kind: 'issue',
      id: '950',
      title: 'queued work',
      state: 'open',
      fields: { backlog: true, wave: '3', epic: 'E1' },
    };
    state.subjects!['issue:951'] = {
      kind: 'issue',
      id: '951',
      title: 'more queued work',
      state: 'open',
      fields: { backlog: true, wave: '3', epic: 'E1' },
    };
    state.subjects!['issue:952'] = {
      kind: 'issue',
      id: '952',
      title: 'finished label-only work',
      state: 'closed',
      fields: { backlog: true, wave: 'old', epic: 'E9' },
    };
    const all = buildModel(state, NOW).waves;
    const unstarted = all.find((one) => one.id === '3')!;
    expect(unstarted).toMatchObject({
      state: 'not-started',
      done: 0,
      total: 2,
      plan: null,
      followUps: { open: 2, closed: 0 },
    });
    expect(unstarted.started).toBeUndefined();
    expect(unstarted.finished).toBeUndefined();
    expect(unstarted.target).toBeUndefined();
    const finished = all.find((one) => one.id === 'old')!;
    expect(finished).toMatchObject({
      state: 'done',
      done: 1,
      total: 1,
      followUps: { open: 0, closed: 1 },
    });
  });

  test('an epic title drops its own key', () => {
    const state = withFollowUps();
    state.subjects!['issue:910']!.fields!.epic_title = 'INF - Foundations';
    expect(buildModel(state, NOW).waves.at(-1)!.epics[0]!.title).toBe(
      'Foundations',
    );
  });

  test('a finished plan with follow-ups open is still running, and unfinished', () => {
    const state = withFollowUps();
    const subject = state.subjects!['wave:0']!;
    expect(subject.state).toBe('done');
    subject.fields!.finished = '2026-11-30T20:00:00Z';
    state.subjects!['issue:920'] = {
      kind: 'issue',
      id: '920',
      title: 'late finding',
      state: 'open',
      fields: { backlog: true, wave: '0' },
    };
    const found = buildModel(state, NOW).waves.find((one) => one.id === '0')!;
    expect(found.state).toBe('running');
    expect(found.finished).toBeUndefined();
  });

  test('an issue the backlog does not hold, or with no wave, counts nowhere', () => {
    const state = withFollowUps();
    state.subjects!['issue:930'] = {
      kind: 'issue',
      id: '930',
      title: 'seen by another collector',
      state: 'open',
      fields: { wave: '2a' },
    };
    state.subjects!['issue:931'] = {
      kind: 'issue',
      id: '931',
      title: 'unfiled',
      state: 'open',
      fields: { backlog: true },
    };
    expect(
      buildModel(state, NOW).waves.find((one) => one.id === '2a')!.total,
    ).toBe(114);
  });
});

describe('Incidents', () => {
  test('shows open ones first, then those resolved in the last day', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.incidents.map((incident) => incident.key)).toEqual([
      'incident:visual-drift',
      'incident:email-assets',
      'incident:ci-host-power',
    ]);
    expect(model.incidents[0]!.fix).toEqual([1396, 1397]);
  });
});

describe('Freshness', () => {
  test('is fresh when every collector wrote in the last 10 minutes', () => {
    const model = buildModel(tonight().state, NOW);
    expect(model.freshness.stale).toEqual([]);
    expect(model.staleSections).toEqual({});
    expect(model.freshness.snapshotStale).toBe(false);
  });

  test('marks a collector stale after 10 minutes, with its section', () => {
    const { state } = tonight();
    state.collectors!.plan = { ts: '2026-12-01T10:40:00Z', ok: true };
    const model = buildModel(state, NOW);
    expect(model.freshness.stale.map((item) => item.name)).toEqual(['plan']);
    expect(model.staleSections).toEqual({ plan: 'plan' });
  });

  test('marks a failing collector stale whatever its age', () => {
    const { state } = tonight();
    state.collectors!.github = {
      ts: '2026-12-01T10:54:10Z',
      ok: false,
      error: 'rate limit',
    };
    const model = buildModel(state, NOW);
    expect(model.staleSections.landing).toBe('github');
    expect(model.freshness.stale[0]).toMatchObject({ error: 'rate limit' });
  });

  test('marks the snapshot stale when the collect run stopped', () => {
    const model = buildModel(tonight().state, NOW + 30 * MINUTE);
    expect(model.freshness.snapshotStale).toBe(true);
  });
});

test('renders an empty or partial state without throwing', () => {
  for (const state of [
    { v: 1 },
    { v: 1, subjects: {}, asks_open: ['ask:gone'] },
    {
      v: 1,
      subjects: {
        'pr:1': { kind: 'pr', id: '1' },
        'train:2': { kind: 'train', id: '2', state: 'ci' },
        'deploy:x': { kind: 'deploy', id: 'x' },
        'wave:w': { kind: 'wave', id: 'w' },
        'incident:i': { kind: 'incident', id: 'i' },
        'ask:a': { kind: 'ask', id: 'a', fields: { for: 'owner' } },
      },
      asks_open: ['ask:a'],
    },
  ] as FactoryState[])
    expect(() => buildModel(state, NOW)).not.toThrow();
});

test('reads PR numbers from typed links and bare numbers', () => {
  expect(prNumbers(['pr:acme/shop#1366', 1374, 'run:5', 'x'])).toEqual([
    1366, 1374,
  ]);
});

describe('the Log', () => {
  const event = (subject: string, op = 'set', state?: string) => ({
    ts: '2026-12-01T10:00:00Z',
    op,
    subject,
    state,
  });

  test('shows what lands, deploys, breaks or asks', () => {
    for (const subject of [
      'pr:1',
      'train:2',
      'gate:3',
      'deploy:4',
      'ask:a',
      'incident:b',
      'decision:c',
      'wave:2a',
      'counter:r2',
    ])
      expect(showsInLog(event(subject)), subject).toBe(true);
  });

  test('shows a task only when it is done', () => {
    expect(showsInLog(event('task:2a-E1-01', 'set', 'next'))).toBe(false);
    expect(showsInLog(event('task:2a-E1-01', 'set', 'done'))).toBe(true);
  });

  test('leaves out heartbeats, agents and slots', () => {
    expect(showsInLog(event('collector:github', 'collect'))).toBe(false);
    expect(showsInLog(event('agent:design', 'set', 'idle'))).toBe(false);
    expect(showsInLog(event('slot:1', 'set', 'held'))).toBe(false);
  });
});

test('answeredOwnerAsks formats other-answer free text for choice asks', () => {
  const state: FactoryState = {
    v: 1,
    subjects: {
      'ask:other-choice': {
        kind: 'ask',
        id: 'other-choice',
        title: 'Choose package split',
        state: 'resolved',
        since: '2026-12-01T11:00:00Z',
        fields: {
          for: 'owner',
          question: 'Choose package split',
          answer_kind: 'choice',
          options: [
            { id: '1', label: 'Keep separate' },
            { id: '2', label: 'Merge' },
          ],
          answer: 'other',
          answer_text: 'Keep separate until after freeze',
          answered_by: 'owner:phone',
          answered_at: '2026-12-01T11:00:00Z',
          answered_via: 'passkey',
        },
      },
    },
  };
  const model = buildModel(state, NOW);
  expect(model.answeredAsks).toHaveLength(1);
  expect(model.answeredAsks[0]).toMatchObject({
    slug: 'other-choice',
    answer: 'other',
    answerText: 'Keep separate until after freeze',
    answerLabel: 'Other: Keep separate until after freeze',
    relayed: false,
  });
});

test('owner requests have stable alert targets and only a label for the lock screen', () => {
  const updated = new Date(NOW).toISOString();
  const state: FactoryState = {
    v: 1,
    subjects: {
      'issue:2': {
        kind: 'issue',
        id: '2',
        state: 'open',
        since: new Date(NOW - 10 * 86400000).toISOString(),
        updated: new Date(NOW + 60000).toISOString(),
        fields: {
          desk_handoff_for: 'owner',
          desk_handoff_since: updated,
          desk_handoff: 'Owner must review',
        },
      },
      'ref:inbox-abc': {
        kind: 'ref',
        id: 'inbox-abc',
        updated,
        fields: {
          inbox: {
            kind: 'signin',
            question: 'Private request',
            preview: [],
            blocks: [],
            command: 'private',
          },
        },
      },
    },
  };
  expect(ownerRequests(state)).toMatchObject([
    {
      key: 'issue:2',
      slug: 'issue-2',
      since: updated,
      title: 'Owner hold issue:2',
    },
    {
      key: 'ref:inbox-abc',
      slug: 'ref-inbox-abc',
      since: updated,
      title: 'Provider sign-in',
      question: 'Private request',
    },
  ]);
});

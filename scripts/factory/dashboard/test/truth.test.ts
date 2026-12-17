import { describe, expect, test } from 'vitest';
import { buildModel } from '../src/model.ts';
import { renderViews } from '../src/render.ts';
import {
  checkWithRecheck,
  compare,
  gatherTruth,
  mergedSince,
  openPulls,
  type Truth,
} from '../src/truth.ts';
import { NOW, tonight } from './fixtures/tonight.ts';
import { PRODUCT_REPO } from '../../project.ts';

const clock = { now: NOW, timeZone: 'America/Los_Angeles' };

/** What GitHub, production and Actions said at the fixture's moment. */
function truthOfTonight(): Truth {
  return {
    at: new Date(NOW).toISOString(),
    openPrs: [
      1357, 1381, 1405, 1397, 1398, 1399, 1386, 1390, 1378, 908, 985, 992, 1092,
      993,
    ].map((n) => ({
      n,
      draft: [1381, 1405, 1390].includes(n),
    })),
    mergedPulls: [],
    landedTrains: [
      {
        n: '231',
        sha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
        at: '2026-12-01T10:23:13Z',
      },
      {
        n: '228',
        sha: '209388c61aa3d2b8e3f1c0b6f4d5e2a1b3c4d5e6',
        at: '2026-12-01T08:48:14Z',
      },
      {
        n: '227',
        sha: 'cea3803e7b2b1f4f5a6b7c8d9e0f1a2b3c4d5e6f',
        at: '2026-12-01T08:33:11Z',
      },
      {
        n: '226',
        sha: 'c2be0f63a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4',
        at: '2026-12-01T07:27:29Z',
      },
    ],
    mainSha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
    productionSha: '209388c61aa3d2b8e3f1c0b6f4d5e2a1b3c4d5e6',
    stagingSha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
    stagingGate: { conclusion: 'in_progress', at: '2026-12-01T10:31:00Z' },
    smoke: { conclusion: 'success', at: '2026-12-01T09:45:00Z' },
  };
}

const model = () => buildModel(tonight().state, NOW);

describe('compare', () => {
  test('finds nothing when the dashboard shows the truth', () => {
    expect(compare(model(), truthOfTonight())).toEqual([]);
  });

  test("an open train's own pull request is the train, not a missing PR", () => {
    const state = tonight().state;
    // The collector links the train to the PR that carries it.
    state.subjects!['train:232']!.links = ['pr:1500'];
    const truth = truthOfTonight();
    truth.openPrs.push({
      n: 1500,
      draft: false,
      createdAt: '2026-12-01T10:30:40Z',
    });
    expect(compare(buildModel(state, NOW), truth)).toEqual([]);
    // The train is open, but its pull request is not: that is a finding.
    truth.openPrs = truth.openPrs.filter((pr) => pr.n !== 1500);
    expect(compare(buildModel(state, NOW), truth)).toContainEqual(
      expect.objectContaining({
        check: 'open PRs on the rail',
        truth: 'not open',
        shown: '#1500',
      }),
    );
  });

  test('finds an open PR missing from the rail, and one shown that is closed', () => {
    const truth = truthOfTonight();
    truth.openPrs = truth.openPrs.filter((pr) => pr.n !== 1381);
    truth.openPrs.push({ n: 1433, draft: true });
    const found = compare(model(), truth);
    expect(found).toContainEqual(
      expect.objectContaining({
        check: 'open PRs on the rail',
        shown: 'missing #1433',
      }),
    );
    expect(found).toContainEqual(
      expect.objectContaining({
        check: 'open PRs on the rail',
        shown: '#1381',
      }),
    );
  });

  test('finds a missing draft badge', () => {
    const truth = truthOfTonight();
    truth.openPrs.find((pr) => pr.n === 1399)!.draft = true;
    expect(compare(model(), truth)).toEqual([
      expect.objectContaining({
        check: 'draft badges',
        shown: 'wrong on #1399',
      }),
    ]);
  });

  test('finds a queue badge that disagrees with the queued label', () => {
    const state = tonight().state;
    // Ready for Mergify: the page says `ready` until Mergify's label is there.
    state.subjects!['pr:1399']!.fields = { draft: false, labels: [] };
    const truth = truthOfTonight();
    const open = truth.openPrs.find((pr) => pr.n === 1399)!;
    open.queued = false;
    expect(compare(buildModel(state, NOW), truth)).toEqual([]);
    open.queued = true;
    expect(compare(buildModel(state, NOW), truth)).toEqual([
      expect.objectContaining({
        check: 'queue badges',
        shown: 'wrong on #1399',
      }),
    ]);
    // A snapshot that did not read the labels says nothing about them.
    delete open.queued;
    expect(compare(buildModel(state, NOW), truth)).toEqual([]);
  });

  test('a PR marked ready after it was a draft is no wrong draft badge', () => {
    const state = tonight().state;
    state.subjects!['pr:1399']!.state = 'draft';
    state.subjects!['pr:1399']!.fields = { draft: false, labels: ['queued'] };
    const truth = truthOfTonight();
    truth.openPrs.find((pr) => pr.n === 1399)!.queued = true;
    expect(compare(buildModel(state, NOW), truth)).toEqual([]);
  });

  test('finds a train that landed today but is not shown', () => {
    const truth = truthOfTonight();
    truth.landedTrains.push({
      n: '230',
      sha: 'aaaaaaaaaaaa',
      at: '2026-12-01T09:30:00Z',
    });
    expect(compare(model(), truth)).toEqual([
      expect.objectContaining({
        check: 'trains landed in the last day',
        shown: 'missing Train 230',
      }),
    ]);
  });

  test('finds a train shown as landed in the last day that did not land in it', () => {
    // The page showed Train 1, 2 and 3 from November as landed minutes ago:
    // their time was the day the collector backfilled them.
    const bad = tonight().state;
    for (const n of ['1', '2', '3'])
      bad.subjects![`train:${n}`] = {
        kind: 'train',
        id: n,
        state: 'landed',
        since: '2026-12-01T10:50:00Z',
        fields: { members: [Number(n)] },
      };
    const found = compare(buildModel(bad, NOW), truthOfTonight());
    expect(found).toContainEqual(
      expect.objectContaining({
        check: 'trains landed in the last day',
        shown: expect.stringContaining(
          'Train 1, Train 2, Train 3 as landed, though they did not',
        ),
      }),
    );
    // Given their real landing times, the page is right again.
    for (const n of ['1', '2', '3'])
      bad.subjects![`train:${n}`]!.fields!.landed_at = '2026-11-03T09:00:00Z';
    expect(compare(buildModel(bad, NOW), truthOfTonight())).toEqual([]);
  });

  const queued = (number: number, at: string) => ({
    kind: 'train' as const,
    id: `pr-${number}`,
    state: 'landed',
    sha: String(number).padStart(40, '0'),
    since: at,
    fields: { members: [number], landed_at: at },
  });
  const merged = (number: number, at: string) => ({
    n: number,
    sha: String(number).padStart(40, '0'),
    at,
  });

  test("finds a pull request GitHub merged into main that has no landing row (the parser's check)", () => {
    const at = '2026-12-01T09:30:00Z';
    const state = tonight().state;
    state.subjects!['train:pr-2001'] = queued(2001, at);
    const truth = truthOfTonight();
    truth.mergedPulls = [merged(2001, at), merged(2002, at)];
    expect(compare(buildModel(state, NOW), truth)).toEqual([
      {
        view: 'Landing',
        check: 'pull requests merged into main in the last day',
        truth: '2 merged',
        shown: 'no landing for #2002',
      },
    ]);
  });

  test("finds a pull request's landing shown that GitHub did not merge in the day", () => {
    const at = '2026-12-01T09:30:00Z';
    const state = tonight().state;
    state.subjects!['train:pr-2001'] = queued(2001, at);
    const truth = truthOfTonight();
    expect(compare(buildModel(state, NOW), truth)).toEqual([
      expect.objectContaining({
        check: 'pull requests merged into main in the last day',
        shown: '#2001 as landed, though it was not',
      }),
    ]);
  });

  test("a train's own pull request is matched by its commit", () => {
    const truth = truthOfTonight();
    truth.mergedPulls = [
      {
        n: 1700,
        sha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
        at: '2026-12-01T10:23:13Z',
      },
    ];
    expect(compare(model(), truth)).toEqual([]);
  });

  test('leaves a landing at the very edge of the day alone', () => {
    const truth = truthOfTonight();
    truth.landedTrains.push({
      n: '200',
      sha: 'b',
      at: new Date(NOW - 24 * 3_600_000 + 60_000).toISOString(),
    });
    expect(compare(model(), truth)).toEqual([]);
  });

  test('finds the wrong main head, production build, staging build, gate or smoke', () => {
    const truth = truthOfTonight();
    truth.mainSha = '471967544eaf284eecc21cc6931f0f1d22da3294';
    truth.productionSha = '0b23b5405f6aef1d3d94502b990ba6a2e745b475';
    truth.stagingSha = '471967544eaf284eecc21cc6931f0f1d22da3294';
    truth.stagingGate = { conclusion: 'failure', at: '2026-12-01T10:41:00Z' };
    truth.smoke = { conclusion: 'failure', at: '2026-12-01T10:40:00Z' };
    expect(
      compare(model(), truth).map((finding) => [
        finding.check,
        finding.truth,
        finding.shown,
      ]),
    ).toEqual([
      ['main’s head', '47196754', 'efd055fa'],
      ['the build production runs', '0b23b540', '209388c6'],
      ['the build staging runs', '47196754', 'efd055fa'],
      ['the gate on the staging build', 'failed', 'running'],
      ['the production smoke', 'failed at 2026-12-01T10:40:00Z', 'passed'],
    ]);
  });

  test('leaves alone what changed around the snapshot (the collector writes every 2 minutes)', () => {
    const truth = truthOfTonight();
    const after = new Date(NOW).toISOString();
    // Opened, closed, landed and moved main just after the snapshot (10:54:30Z).
    truth.openPrs.push({ n: 1440, draft: true, createdAt: after });
    truth.openPrs = truth.openPrs.filter((pr) => pr.n !== 1381);
    truth.recentlyClosed = [{ n: 1381, closedAt: after }];
    truth.landedTrains.push({ n: '233', sha: 'b67f1227aaaa', at: after });
    truth.mainSha = 'b67f1227aaaaaaaa';
    truth.mainAt = after;
    expect(compare(model(), truth)).toEqual([]);
    // Long settled, the same differences are findings.
    const old = '2026-12-01T09:00:00Z';
    truth.openPrs.find((pr) => pr.n === 1440)!.createdAt = old;
    truth.recentlyClosed = [{ n: 1381, closedAt: old }];
    truth.mainAt = old;
    expect(compare(model(), truth).map((finding) => finding.check)).toEqual([
      'open PRs on the rail',
      'open PRs on the rail',
      'main’s head',
    ]);
  });

  test('says when staging has a gate the truth has none of', () => {
    const truth = truthOfTonight();
    truth.stagingGate = null;
    expect(compare(model(), truth)).toEqual([
      expect.objectContaining({
        check: 'the gate on the staging build',
        truth: 'none',
        shown: 'running',
      }),
    ]);
  });
});

describe('reading the truth', () => {
  test('reads gh, git and the health endpoints', async () => {
    const outputs: Record<string, string> = {
      'gh api closed': JSON.stringify([
        { number: 1427, closed_at: '2026-12-01T18:40:00Z' },
        { number: 1428, closed_at: null },
      ]),
      // Closed pull requests by update time, a page each.
      'gh api merged 1': JSON.stringify([
        {
          number: 1440,
          merged_at: '2026-12-01T18:02:00Z',
          merge_commit_sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
          updated_at: '2026-12-01T18:02:00Z',
        },
        // Closed without a merge, and one GitHub names no commit for: left out.
        {
          number: 1439,
          merged_at: null,
          merge_commit_sha: 'b'.repeat(40),
          updated_at: '2026-12-01T18:01:00Z',
        },
        {
          number: 1201,
          merged_at: '2026-12-01T18:00:00Z',
          merge_commit_sha: null,
          updated_at: '2026-12-01T18:00:00Z',
        },
        ...Array.from({ length: 97 }, (_, at) => ({
          number: 1300 + at,
          merged_at: null,
          merge_commit_sha: null,
          updated_at: '2026-12-01T17:00:00Z',
        })),
      ]),
      'gh api merged 2': JSON.stringify([
        // An old number merged today: a list by number does not reach it.
        {
          number: 932,
          merged_at: '2026-12-01T09:09:00Z',
          merge_commit_sha: 'f'.repeat(40),
          updated_at: '2026-12-01T09:09:00Z',
        },
        // Older than the day, though touched today: left out.
        {
          number: 1200,
          merged_at: '2026-11-28T10:00:00Z',
          merge_commit_sha: 'a'.repeat(40),
          updated_at: '2026-12-01T09:00:00Z',
        },
        // Updated before the day: nothing further can have merged in it.
        ...Array.from({ length: 98 }, (_, at) => ({
          number: 1000 + at,
          merged_at: '2026-11-28T10:00:00Z',
          merge_commit_sha: 'c'.repeat(40),
          updated_at: '2026-11-28T10:00:00Z',
        })),
      ]),
      'git head':
        '471967544eaf284eecc21cc6931f0f1d22da3294\t2026-12-01T10:02:00-08:00\n',
      'gh api open 1': JSON.stringify([
        { number: 1435, draft: true, created_at: '2026-12-01T18:20:00Z' },
        {
          number: 1430,
          draft: false,
          created_at: '2026-12-01T16:00:00Z',
          labels: [{ name: 'no-task' }, { name: 'queued' }],
        },
      ]),
      'git log': [
        '471967544eaf284eecc21cc6931f0f1d22da3294\t2026-12-01T10:02:00-08:00\tHand Train 241: #1412, #1413, #1414',
        'abcdef0123456789\t2026-12-01T09:00:00-08:00\tMerge something else',
        '24b8a4afe30bb16afcc401581f88881ac127678d\t2026-12-01T09:25:00-08:00\tTrain 240: #1424',
      ].join('\n'),

      'gh run list production-smoke.yml': JSON.stringify([
        { conclusion: 'success', createdAt: '2026-12-01T14:13:50Z' },
      ]),
      'gh run list staging.yml': JSON.stringify([
        {
          headSha: '471967544eaf284eecc21cc6931f0f1d22da3294',
          event: 'workflow_dispatch',
          conclusion: 'failure',
          status: 'completed',
          createdAt: '2026-12-01T18:01:32Z',
        },
        {
          headSha: '471967544eaf284eecc21cc6931f0f1d22da3294',
          event: 'workflow_dispatch',
          conclusion: 'failure',
          status: 'completed',
          createdAt: '2026-12-01T18:02:52Z',
        },
        {
          headSha: '471967544eaf284eecc21cc6931f0f1d22da3294',
          event: 'workflow_run',
          conclusion: 'success',
          status: 'completed',
          createdAt: '2026-12-01T17:58:27Z',
        },
        {
          headSha: '0b23b5405f6aef1d3d94502b990ba6a2e745b475',
          event: 'workflow_dispatch',
          conclusion: 'success',
          status: 'completed',
          createdAt: '2026-12-01T13:58:56Z',
        },
      ]),
    };
    const openCalls: string[] = [];
    const apiCalls: string[] = [];
    const run = async (command: string, args: string[]) => {
      if (command === 'gh' && args[0] === 'pr')
        throw new Error(`unexpected GraphQL gh pr call: ${args.join(' ')}`);
      let key: string;
      if (command === 'gh' && args[0] === 'api') {
        const url = args[1]!;
        const params = new URLSearchParams(url.split('?')[1]);
        if (params.get('state') === 'open') {
          openCalls.push(url);
          key = `gh api open ${params.get('page')}`;
        } else if (params.get('base') === 'main') {
          apiCalls.push(url);
          key = `gh api merged ${params.get('page')}`;
        } else {
          key = 'gh api closed';
        }
      } else if (command === 'gh' && args[0] === 'run') {
        key = `gh run list ${args[3]}`;
      } else {
        key = args[1] === '-1' ? 'git head' : 'git log';
      }
      if (!(key in outputs)) throw new Error(`unexpected ${key}`);
      return outputs[key]!;
    };
    const getJson = async (url: string) =>
      url.includes('staging')
        ? {
            ok: true,
            env: 'staging',
            build: '471967544eaf284eecc21cc6931f0f1d22da3294',
          }
        : {
            ok: true,
            env: 'production',
            build: '0b23b5405f6aef1d3d94502b990ba6a2e745b475',
          };
    const truth = await gatherTruth(
      run,
      getJson,
      Date.parse('2026-12-01T18:45:00Z'),
    );
    expect(truth.openPrs).toEqual([
      {
        n: 1435,
        draft: true,
        queued: false,
        createdAt: '2026-12-01T18:20:00Z',
      },
      {
        n: 1430,
        draft: false,
        queued: true,
        createdAt: '2026-12-01T16:00:00Z',
      },
    ]);
    // Open PRs are read via REST (zero GraphQL cost, issue 1650).
    expect(openCalls).toEqual([
      `repos/${PRODUCT_REPO}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`,
    ]);
    expect(truth.recentlyClosed).toEqual([
      { n: 1427, closedAt: '2026-12-01T18:40:00Z' },
    ]);
    expect(truth.mainAt).toBe('2026-12-01T18:02:00.000Z');
    expect(truth.mergedPulls).toEqual([
      {
        n: 1440,
        sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
        at: '2026-12-01T18:02:00Z',
      },
      { n: 932, sha: 'f'.repeat(40), at: '2026-12-01T09:09:00Z' },
    ]);
    // Newest update first, and no page past the first that reaches back far enough.
    expect(apiCalls).toEqual(
      [1, 2, 1].map(
        (page) =>
          `repos/${PRODUCT_REPO}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=${page}`,
      ),
    );
    expect(truth.landedTrains).toEqual([
      {
        n: '241',
        sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
        at: '2026-12-01T18:02:00.000Z',
      },
      {
        n: '240',
        sha: '24b8a4afe30bb16afcc401581f88881ac127678d',
        at: '2026-12-01T17:25:00.000Z',
      },
    ]);
    expect(truth.mainSha).toBe('471967544eaf284eecc21cc6931f0f1d22da3294');
    expect(truth.productionSha).toBe(
      '0b23b5405f6aef1d3d94502b990ba6a2e745b475',
    );
    // The push deploy is not a gate; the newest gate on the staging build failed.
    expect(truth.stagingGate).toEqual({
      conclusion: 'failure',
      at: '2026-12-01T18:02:52Z',
    });
    expect(truth.smoke).toEqual({
      conclusion: 'success',
      at: '2026-12-01T14:13:50Z',
    });
  });
  test('openPulls paginates REST, deduplicates, and fails closed past 10 pages (issue 1650)', async () => {
    const pages: string[] = [];
    const pr = (n: number, queued = false) => ({
      number: n,
      draft: false,
      created_at: '2026-12-01T16:00:00Z',
      labels: queued ? [{ name: 'queued' }] : [],
    });
    const list = await openPulls(async (_cmd, args) => {
      pages.push(args[1]!);
      if (args[1]!.endsWith('page=1'))
        return JSON.stringify(Array.from({ length: 100 }, (_, i) => pr(i + 1)));
      return JSON.stringify([pr(1), pr(101, true)]);
    });
    expect(pages).toHaveLength(2);
    expect(list).toHaveLength(101);
    expect(list.find((one) => one.n === 101)?.queued).toBe(true);

    await expect(
      openPulls(async () =>
        JSON.stringify(Array.from({ length: 100 }, (_, i) => pr(i + 1))),
      ),
    ).rejects.toThrow('did not fit in 10 REST pages');
  });
});

// A dispatch can succeed without running one hosted test (staging's budgets, or
// a superseded build). The brief shows nothing for it, so the check must not
// expect `passed` either.
describe('the staging gate the check expects', () => {
  const build = 'a'.repeat(40);
  const dispatch = (databaseId: number, conclusion: string, hour: string) => ({
    databaseId,
    headSha: build,
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion,
    createdAt: `2026-12-08T${hour}:00:00Z`,
  });
  const expected = async (
    runs: ReturnType<typeof dispatch>[],
    hosted: Record<number, string>,
    step = 'Run hosted staging suite',
  ) => {
    const truth = await gatherTruth(
      async (command, args) => {
        if (command === 'git') return '';
        if (args[1] === 'view')
          return JSON.stringify({
            jobs: [
              {
                name: 'deploy',
                steps: [
                  {
                    name: step,
                    conclusion: hosted[Number(args[2])],
                  },
                ],
              },
            ],
          });
        return args.includes('staging.yml') ? JSON.stringify(runs) : '[]';
      },
      async () => ({ build }),
      Date.parse('2026-12-08T04:00:00Z'),
    );
    return truth.stagingGate;
  };

  test('is the newest run that ran the hosted suite', async () => {
    const runs = [dispatch(1, 'failure', '01'), dispatch(2, 'success', '02')];
    expect(await expected(runs, { 2: 'success' })).toMatchObject({
      conclusion: 'success',
    });
    expect(await expected(runs, { 2: 'skipped' })).toMatchObject({
      conclusion: 'failure',
    });
  });

  test.each([
    ['failed', 'completed', 'failure', 'failure'],
    ['is running', 'in_progress', '', 'in_progress'],
  ])(
    'is still the newest dispatch when that one %s',
    async (_name, status, conclusion, said) => {
      const runs = [
        dispatch(1, 'success', '01'),
        { ...dispatch(2, conclusion, '02'), status },
      ];
      // Neither is asked whether it tested: its steps would say it did not.
      expect(await expected(runs, { 1: 'success' })).toMatchObject({
        conclusion: said,
      });
    },
  );

  // The step's name lives in the product's workflow. Renamed there, the check
  // must disagree with the page, not fall quiet.
  test('disagrees with the page if the suite’s step is renamed', async () => {
    const gate = await expected(
      [dispatch(2, 'success', '02')],
      { 2: 'success' },
      'Run the hosted suite',
    );
    expect(gate).toBeNull();
    const shown = tonight().state;
    const model = buildModel(
      {
        ...shown,
        staging: { sha: build },
        subjects: {
          ...shown.subjects,
          'gate:2': {
            kind: 'gate',
            id: '2',
            title: 'Gate',
            state: 'passed',
            sha: build,
            since: '2026-12-08T02:00:00Z',
            fields: { ordinary: true },
          },
        },
      } as typeof shown,
      Date.parse('2026-12-08T04:00:00Z'),
    );
    const truth = await gatherTruth(
      async (command) => (command === 'git' ? '' : '[]'),
      async () => ({ build }),
      Date.parse('2026-12-08T04:00:00Z'),
    );
    expect(
      compare(model, { ...truth, stagingGate: gate }).map((f) => f.check),
    ).toContain('the gate on the staging build');
  });

  test('is none when no run on the build tested anything', async () => {
    expect(
      await expected([dispatch(2, 'success', '02')], { 2: 'skipped' }),
    ).toBeNull();
  });
});

describe('the Brief’s line about the truth check', () => {
  const { state } = tonight();
  const finding = {
    view: 'Landing',
    check: 'open PRs on the rail',
    truth: '9 open',
    shown: 'missing #1433',
  };
  const brief = (findings: (typeof finding)[], ageMs: number, now = NOW) =>
    renderViews(
      { status: 'ok', state },
      buildModel(state, now),
      [],
      { ...clock, now },
      { at: new Date(now - ageMs).toISOString(), findings },
    ).brief;

  test('says what it found, in the red pen, while the report is fresh', () => {
    const html = brief([finding], 3_600_000);
    expect(html).toContain(
      'found this page showing one thing differently from GitHub, production or Actions',
    );
    expect(html).toContain(
      'Landing, open PRs on the rail: shows missing #1433; truth 9 open',
    );
  });

  test('says it is clean, with the check’s age, as the proof the page was checked', () => {
    const html = brief([], 12 * 60_000);
    expect(html).toContain('Checked against GitHub, production and Actions');
    expect(html).toContain('no differences.');
    expect(html).toContain('data-rel="ago">12 min ago</time>');
    expect(html).not.toContain('class="truth"');
  });

  test('a report older than two hours is not an answer: it says the check has not run since', () => {
    for (const findings of [[finding], []]) {
      const html = brief(findings, 3 * 3_600_000);
      expect(html).toContain(
        'has not run since, so its answer may be out of date',
      );
      expect(html).not.toContain('Landing, open PRs on the rail');
      expect(html).not.toContain('no differences');
    }
  });
});

describe('the merged pull requests of the day', () => {
  const SINCE = Date.parse('2026-12-01T00:00:00Z');
  const merged = (n: number, at = '2026-12-01T10:00:00Z') => ({
    number: n,
    merged_at: at,
    merge_commit_sha: String(n).padStart(40, '0'),
    updated_at: at,
  });
  const full = (from: number) =>
    Array.from({ length: 100 }, (_, at) => merged(from + at));
  const old = [merged(1, '2026-11-20T10:00:00Z')];

  /** GitHub answering each read in turn by `answer`. */
  function reading(answer: (page: number, nth: number) => unknown[]) {
    const pages: number[] = [];
    const run = async (_command: string, args: string[]) => {
      const page = Number(
        new URL(args[1]!, 'https://x.example/').searchParams.get('page'),
      );
      pages.push(page);
      return JSON.stringify(
        answer(page, pages.filter((one) => one === page).length),
      );
    };
    return { pages, found: mergedSince(run, SINCE) };
  }
  const numbers = async (found: ReturnType<typeof mergedSince>) =>
    (await found).map((pull) => pull.n);

  // Another is updated between two reads, and the list shifts down by one.
  test('one that shifted onto the next page is counted once', async () => {
    const { found } = reading((page) =>
      page === 1 ? full(100) : [merged(199), ...old],
    );
    expect(await numbers(found)).toEqual(full(100).map((pull) => pull.number));
  });

  // One of a later page is updated after page 1 was read: it moves to the front.
  test('one that moved ahead during the reads is found by reading page 1 again', async () => {
    const { pages, found } = reading((page, nth) =>
      page === 2 ? old : nth === 1 ? full(100) : [merged(7), ...full(100)],
    );
    expect(await numbers(found)).toContain(7);
    expect(pages).toEqual([1, 2, 1]);
  });

  test('a day of one page is read once', async () => {
    const { pages, found } = reading(() => [merged(5), ...old]);
    expect(await numbers(found)).toEqual([5]);
    expect(pages).toEqual([1]);
  });

  test('a day that ends on the twentieth page is read', async () => {
    const { found } = reading((page) => (page === 20 ? old : full(page * 100)));
    expect(await numbers(found)).toHaveLength(1900);
  });

  test('more than twenty pages is an error, never a short list', async () => {
    const { pages, found } = reading((page) => full(page * 100));
    await expect(found).rejects.toThrow('were not all read');
    expect(pages).toHaveLength(20);
  });
});

describe('re-checking once after a fresh collect', () => {
  const { state } = tonight();
  const baseModel = buildModel(state, NOW);
  const matchingTruth = truthOfTonight();

  // Toggle PR #1381 from draft -> ready in live truth (simulating a transition
  // that happened after the last 2-minute collect tick).
  const shiftedTruth = (): Truth => ({
    ...matchingTruth,
    openPrs: matchingTruth.openPrs.map((pr) =>
      pr.n === 1381 ? { ...pr, draft: false, queued: true } : pr,
    ),
  });

  const caughtUpState = () => {
    const next = structuredClone(state);
    const pr = next.subjects!['pr:1381']!;
    pr.state = 'ready';
    pr.fields = { ...pr.fields, draft: false, labels: ['queued'] };
    next.generated_at = '2026-12-01T12:01:00Z';
    return next;
  };

  test('does not collect when the first check already agrees', async () => {
    let collects = 0;
    let gathers = 0;
    const result = await checkWithRecheck({
      readState: () => ({ model: baseModel, generatedAt: state.generated_at }),
      gather: async () => {
        gathers += 1;
        return matchingTruth;
      },
      collectFresh: async () => {
        collects += 1;
      },
    });
    expect(result).toMatchObject({
      findings: [],
      rechecked: false,
      stateAt: state.generated_at,
    });
    expect(collects).toBe(0);
    expect(gathers).toBe(1);
  });

  test('clears a stale draft/queue badge mismatch after one fresh collect', async () => {
    let fresh = false;
    let collects = 0;
    let gathers = 0;
    const updated = caughtUpState();
    const updatedModel = buildModel(updated, NOW);
    const result = await checkWithRecheck({
      readState: () =>
        fresh
          ? { model: updatedModel, generatedAt: updated.generated_at }
          : { model: baseModel, generatedAt: state.generated_at },
      gather: async () => {
        gathers += 1;
        return shiftedTruth();
      },
      collectFresh: async () => {
        collects += 1;
        fresh = true;
      },
    });
    expect(collects).toBe(1);
    expect(gathers).toBe(2);
    expect(result).toMatchObject({
      findings: [],
      rechecked: true,
      stateAt: updated.generated_at,
    });
  });

  test('still fails when a mismatch survives the fresh collect', async () => {
    let collects = 0;
    let gathers = 0;
    const result = await checkWithRecheck({
      readState: () => ({ model: baseModel, generatedAt: state.generated_at }),
      gather: async () => {
        gathers += 1;
        return shiftedTruth();
      },
      collectFresh: async () => {
        collects += 1;
      },
    });
    expect(collects).toBe(1);
    expect(gathers).toBe(2);
    expect(result?.rechecked).toBe(true);
    expect(result?.findings.map((f) => f.check)).toContain('draft badges');
  });

  test('keeps the initial findings if the fresh collect throws', async () => {
    const errors: unknown[] = [];
    const result = await checkWithRecheck({
      readState: () => ({ model: baseModel, generatedAt: state.generated_at }),
      gather: async () => shiftedTruth(),
      collectFresh: async () => {
        throw new Error('collect.lock held');
      },
      onCollectError: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(1);
    expect(result?.rechecked).toBe(true);
    expect(result?.findings.map((f) => f.check)).toContain('draft badges');
  });

  test('returns null without gathering or collecting when no state exists', async () => {
    let gathers = 0;
    let collects = 0;
    const result = await checkWithRecheck({
      readState: () => null,
      gather: async () => {
        gathers += 1;
        return matchingTruth;
      },
      collectFresh: async () => {
        collects += 1;
      },
    });
    expect(result).toBeNull();
    expect(gathers).toBe(0);
    expect(collects).toBe(0);
  });
});

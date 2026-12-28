import { vi, describe, expect, test } from 'vitest';
import { join } from 'node:path';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { LockBusyError, withAsyncLock, withLock } from '../../lock.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { buildModel } from '../src/model.ts';
import { renderViewsHtml, viewDataOf } from './page.tsx';
import {
  listFailureExit,
  retryLists,
  ListUnavailable,
  checkWithRecheck,
  compare,
  confirmTruth,
  fetchBase,
  gatherTruth,
  REF_RACE_RETRY_MS,
  mergedSince,
  openPulls,
  readTruthReport,
  truthExitCode,
  updateTruthReport,
  type Truth,
} from '../src/truth.ts';
import { NOW, tonight } from './fixtures/tonight.ts';
import { factoryPaths } from '../../log.ts';
import type { RunWatchHook } from '../../watch-hook.ts';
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
          databaseId: 2,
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
      {
        paths: gatePaths,
        invoke: gateReader('failed'),
      },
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

const gatePaths = factoryPaths({ FACTORY_HOME: testTempDir('gate-') });

function gateReader(state: string, selected = 2): RunWatchHook {
  return (id, args, input) => {
    expect(args[0]).toBe(gatePaths.root);
    expect(id).toBe('actions');
    expect(JSON.parse(input!)).toEqual({ seen: [], running: [] });
    return {
      code: 0,
      stdout: JSON.stringify({
        calls: 2,
        observations: [
          {
            subject: selected === 2 ? 'gate:1' : 'gate:2',
            state: state === 'blocked-budget' ? 'failed' : 'blocked-budget',
            fields: {},
          },
          { subject: `gate:${selected}`, state, fields: {} },
        ],
      }),
    };
  };
}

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
    invoke = gateReader('failed'),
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
      { paths: gatePaths, invoke },
    );
    return truth.stagingGate;
  };

  const failure = (invoke: RunWatchHook) =>
    expected([dispatch(2, 'failure', '02')], {}, undefined, invoke);

  test.each([
    ['blocked-budget', 'blocked-budget', 0],
    ['failed', 'blocked-budget', 1],
    ['blocked-budget', 'passed', 1],
    ['blocked-budget', 'running', 1],
    ['blocked-budget', 'none', 1],
    ['blocked-budget', 'failed', 1],
  ] as const)(
    'reads %s independently when staging shows %s',
    async (actual, shown, exit) => {
      const truth = truthOfTonight();
      truth.stagingGate = await failure(gateReader(actual));
      const dashboard = model();
      if (shown === 'none') delete dashboard.staging!.gate;
      else dashboard.staging!.gate!.state = shown;
      const result = await checkWithRecheck({
        readState: () => ({ model: dashboard, generatedAt: truth.at }),
        gather: async () => truth,
        collectFresh: async () => true,
      });
      const report = confirmTruth(
        result!,
        confirmTruth({ ...result!, stateAt: new Date(0).toISOString() }),
      );
      expect(report.findings.map((f) => f.check)).toEqual(
        exit ? ['the gate on the staging build'] : [],
      );
      expect(truthExitCode(report)).toBe(exit);
    },
  );

  test('defers a failed gate whose actions read failed or omitted that run', async () => {
    await expect(failure(() => ({ code: 1, stdout: '' }))).rejects.toThrow(
      ListUnavailable,
    );
    await expect(
      failure(() => ({
        code: 0,
        stdout: JSON.stringify({ calls: 1, observations: [] }),
      })),
    ).rejects.toThrow(ListUnavailable);
  });

  test.each(['passed', 'running'])(
    'defers a completed failure reported as %s',
    async (state) => {
      await expect(failure(gateReader(state))).rejects.toThrow(ListUnavailable);
    },
  );

  test('defers conflicting observations of the selected dispatch', async () => {
    await expect(
      failure(() => ({
        code: 0,
        stdout: JSON.stringify({
          calls: 2,
          observations: [
            { subject: 'gate:2', state: 'blocked-budget', fields: {} },
            { subject: 'gate:2', state: 'failed', fields: {} },
          ],
        }),
      })),
    ).rejects.toThrow(ListUnavailable);
  });

  test('is found among dispatches only, however many landing runs came after it', async () => {
    const landing = Array.from({ length: 40 }, (_, i) => ({
      ...dispatch(100 + i, 'success', '03'),
      event: 'pull_request',
    }));
    const truth = await gatherTruth(
      async (command, args) => {
        if (command === 'git') return '';
        if (args[1] === 'view')
          return JSON.stringify({
            jobs: [
              {
                name: 'deploy',
                steps: [
                  { name: 'Run hosted staging suite', conclusion: 'success' },
                ],
              },
            ],
          });
        if (!args.includes('staging.yml')) return '[]';
        // GitHub lists the newest 40 runs of the asked event.
        const dispatched = args.includes('--event')
          ? args[args.indexOf('--event') + 1] === 'workflow_dispatch'
          : false;
        return JSON.stringify(
          dispatched ? [dispatch(2, 'success', '02')] : landing,
        );
      },
      async () => ({ build }),
      Date.parse('2026-12-08T04:00:00Z'),
    );
    expect(truth.stagingGate).toMatchObject({ conclusion: 'success' });
  });

  test('is the newest run that ran the hosted suite', async () => {
    const runs = [dispatch(1, 'failure', '01'), dispatch(2, 'success', '02')];
    expect(await expected(runs, { 2: 'success' })).toMatchObject({
      conclusion: 'success',
    });
    expect(
      await expected(
        runs,
        { 2: 'skipped' },
        undefined,
        gateReader('failed', 1),
      ),
    ).toMatchObject({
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
    renderViewsHtml(
      viewDataOf(
        { status: 'ok', state },
        buildModel(state, now),
        [],
        { ...clock, now },
        { at: new Date(now - ageMs).toISOString(), findings },
      ),
      { ...clock, now },
    ).inbox;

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
    expect(html).toContain('>12 min ago</time>');
    expect(html).not.toContain('class="truth"');
  });

  test('shows pending and deferred reports without claiming the page agrees', () => {
    for (const deferred of [undefined, true] as const) {
      const html = renderViewsHtml(
        viewDataOf({ status: 'ok', state }, buildModel(state, NOW), [], clock, {
          at: new Date(NOW).toISOString(),
          findings: [],
          pendingFindings: [finding],
          deferred,
        }),
        clock,
      ).inbox;
      expect(html).toContain(
        deferred ? 'was deferred' : 'awaiting confirmation',
      );
      expect(html).not.toContain('no differences');
      expect(html).not.toContain('shows missing #1433');
    }
  });

  test('shows an expired deferral and preserves previously confirmed findings in red', () => {
    for (const findings of [[], [finding]]) {
      const html = renderViewsHtml(
        viewDataOf({ status: 'ok', state }, buildModel(state, NOW), [], clock, {
          at: new Date(NOW).toISOString(),
          findings,
          deferred: true,
          deferredSince: new Date(NOW - 3_600_000).toISOString(),
        }),
        clock,
      ).inbox;
      expect(html).toContain('class="truth"');
      expect(html).toContain('Deferred since');
      expect(html).toContain('No successful refresh for at least one hour');
      expect(html).toContain(
        findings.length
          ? 'shows missing #1433'
          : 'No successful refresh for at least one hour',
      );
    }
  });

  test('names pending checks alongside confirmed findings', () => {
    const html = renderViewsHtml(
      viewDataOf({ status: 'ok', state }, buildModel(state, NOW), [], clock, {
        at: new Date(NOW).toISOString(),
        findings: [finding],
        pendingFindings: [{ ...finding, check: 'draft badges' }],
      }),
      clock,
    ).inbox;
    expect(html).toContain('shows missing #1433');
    expect(html).toContain(
      'awaiting confirmation on the next pass (draft badges)',
    );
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
        throw new LockBusyError('collect.lock held');
      },
      onCollectError: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(1);
    expect(result?.rechecked).toBe(true);
    expect(result?.findings.map((f) => f.check)).toContain('draft badges');
  });

  test('marks the findings unconfirmed when the refresh could not run', async () => {
    const lock = join(testTempDir('truth-lock-'), 'collect.lock');
    const result = await withAsyncLock(lock, () =>
      checkWithRecheck({
        readState: () => ({
          model: baseModel,
          generatedAt: state.generated_at,
        }),
        gather: async () => shiftedTruth(),
        collectFresh: async () => withLock(lock, () => {}, { timeoutMs: 0 }),
      }),
    );
    expect(result).toMatchObject({ refreshFailed: true });
    const report = confirmTruth(result!);
    expect(report.deferred).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.pendingFindings?.map((f) => f.check)).toContain(
      'draft badges',
    );
  });

  const checkAt = async (generatedAt: string, truth: Truth, refreshed = true) =>
    (await checkWithRecheck({
      readState: () => ({ model: baseModel, generatedAt }),
      gather: async () => truth,
      collectFresh: async () => refreshed,
    }))!;

  test('a discrepancy after a successful refresh awaits confirmation, then clears if the next pass agrees', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    expect(first.findings).toEqual([]);
    expect(truthExitCode(first)).toBe(0);
    expect(first.pendingFindings?.map((f) => f.check)).toEqual([
      'draft badges',
      'queue badges',
    ]);
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', matchingTruth),
      first,
    );
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings).toEqual([]);
  });

  test('confirms the same discrepancy after a later successful refresh', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', shiftedTruth()),
      first,
    );
    expect(next.findings.map((f) => f.check)).toEqual([
      'draft badges',
      'queue badges',
    ]);
    expect(next.pendingFindings).toEqual([]);
    const third = confirmTruth(
      await checkAt('2026-12-01T11:30:00Z', shiftedTruth()),
      next,
    );
    expect(third.findings).toEqual(next.findings);
  });

  test('a different PR changing between collects is a new candidate', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    const different = {
      ...matchingTruth,
      openPrs: matchingTruth.openPrs.map((pr) =>
        pr.n === 1405 ? { ...pr, draft: false, queued: true } : pr,
      ),
    };
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', different),
      first,
    );
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings?.map((f) => f.shown)).toEqual([
      'wrong on #1405',
      'wrong on #1405',
    ]);
  });

  test('the opposite draft discrepancy on the same PR is a new candidate', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    const flipped = caughtUpState();
    const result = await checkWithRecheck({
      readState: () => ({
        model: buildModel(flipped, NOW),
        generatedAt: '2026-12-01T11:15:00Z',
      }),
      gather: async () => matchingTruth,
      collectFresh: async () => {},
    });
    const next = confirmTruth(result!, first);
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings?.map((f) => f.check)).toEqual(['draft badges']);
  });

  test('the opposite queue discrepancy on the same PR is a new candidate', async () => {
    const expectedQueued = {
      ...matchingTruth,
      openPrs: matchingTruth.openPrs.map((pr) =>
        pr.n === 1399 ? { ...pr, queued: true } : pr,
      ),
    };
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', expectedQueued),
    );
    expect(first.pendingFindings).toEqual([
      expect.objectContaining({
        check: 'queue badges',
        truth: '#1399 queued',
        shown: 'wrong on #1399',
      }),
    ]);
    const flipped = structuredClone(state);
    flipped.subjects!['pr:1399']!.fields = { draft: false, labels: ['queued'] };
    const result = await checkWithRecheck({
      readState: () => ({
        model: buildModel(flipped, NOW),
        generatedAt: '2026-12-01T11:15:00Z',
      }),
      gather: async () => ({
        ...matchingTruth,
        openPrs: matchingTruth.openPrs.map((pr) =>
          pr.n === 1399 ? { ...pr, queued: false } : pr,
        ),
      }),
      collectFresh: async () => {},
    });
    const next = confirmTruth(result!, first);
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings).toEqual([
      expect.objectContaining({
        check: 'queue badges',
        truth: '#1399 ready',
        shown: 'wrong on #1399',
      }),
    ]);
    expect(truthExitCode(next)).toBe(0);
  });

  test('a deferred refresh preserves evidence but cannot confirm it by itself', async () => {
    const time = '2026-12-01T11:00:00Z';
    const check = await checkAt(time, shiftedTruth());
    const first = confirmTruth(check);
    expect(confirmTruth(check, first).findings).toEqual([]);
    const deferred = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', shiftedTruth(), false),
      first,
    );
    expect(deferred).toMatchObject({ deferred: true, findings: [] });
    expect(deferred.pendingFindings).toEqual(first.pendingFindings);
    expect(deferred.stateAt).toBe(first.stateAt);
    expect(truthExitCode(deferred)).toBe(0);
    const next = confirmTruth(
      await checkAt('2026-12-01T11:30:00Z', shiftedTruth()),
      deferred,
    );
    expect(next.findings).toEqual(check.findings);
    // A report produced by the old job is also insufficient confirmation.
    expect(
      confirmTruth(check, {
        at: first.at,
        stateAt: '2026-12-01T10:45:00Z',
        findings: check.findings,
      }).findings,
    ).toEqual([]);
  });

  test('a deferral with no earlier successful refresh cannot establish evidence', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth(), false),
    );
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', shiftedTruth()),
      first,
    );
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings).toEqual(first.pendingFindings);
  });

  test('a previously confirmed mismatch remains red through a deferral', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    const confirmed = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', shiftedTruth()),
      first,
    );
    const deferred = confirmTruth(
      await checkAt('2026-12-01T11:30:00Z', shiftedTruth(), false),
      confirmed,
    );
    expect(deferred.findings).toEqual(confirmed.findings);
    expect(truthExitCode(deferred)).toBe(1);
    const next = confirmTruth(
      await checkAt('2026-12-01T11:45:00Z', shiftedTruth()),
      deferred,
    );
    expect(next.findings).toEqual(confirmed.findings);
    expect(truthExitCode(next)).toBe(1);
  });

  test('a newer initial comparison can clear a confirmed discrepancy while another is deferred', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    const confirmed = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', shiftedTruth()),
      first,
    );
    const missing = {
      ...matchingTruth,
      openPrs: [...matchingTruth.openPrs, { n: 99999, draft: false }],
    };
    const deferred = confirmTruth(
      await checkAt('2026-12-01T11:30:00Z', missing, false),
      confirmed,
    );
    expect(deferred.deferred).toBe(true);
    expect(deferred.findings).toEqual([]);
    expect(truthExitCode(deferred)).toBe(0);
    const next = confirmTruth(
      await checkAt('2026-12-01T11:45:00Z', missing),
      deferred,
    );
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings?.map((f) => f.shown)).toEqual([
      'missing #99999',
    ]);
  });

  test('fails after one hour of deferred comparisons and recovers on a successful check', async () => {
    const first = confirmTruth(
      await checkAt(
        '2026-12-01T11:00:00Z',
        { ...shiftedTruth(), at: '2026-12-01T11:00:00Z' },
        false,
      ),
    );
    const before = confirmTruth(
      await checkAt(
        '2026-12-01T11:59:00Z',
        { ...shiftedTruth(), at: '2026-12-01T11:59:00Z' },
        false,
      ),
      first,
    );
    expect(truthExitCode(before)).toBe(0);
    const expired = confirmTruth(
      await checkAt(
        '2026-12-01T12:00:00Z',
        { ...shiftedTruth(), at: '2026-12-01T12:00:00Z' },
        false,
      ),
      before,
    );
    expect(expired.deferredSince).toBe(first.at);
    expect(truthExitCode(expired)).toBe(1);
    const recovered = confirmTruth(
      await checkAt('2026-12-01T12:15:00Z', matchingTruth),
      expired,
    );
    expect(recovered.deferredSince).toBeUndefined();
    expect(truthExitCode(recovered)).toBe(0);
  });

  test('confirms a missing PR despite an unrelated change to the open count', async () => {
    const missing = {
      ...matchingTruth,
      openPrs: [...matchingTruth.openPrs, { n: 99999, draft: false }],
    };
    const first = confirmTruth(await checkAt('2026-12-01T11:00:00Z', missing));
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', {
        ...missing,
        openPrs: [
          ...missing.openPrs,
          { n: 99998, draft: true, createdAt: new Date(NOW).toISOString() },
        ],
      }),
      first,
    );
    expect(next.findings).toContainEqual(
      expect.objectContaining({ shown: 'missing #99999' }),
    );
    expect(truthExitCode(next)).toBe(1);
  });

  test('confirms each missing PR separately when another appears and then clears', async () => {
    const missing = {
      ...matchingTruth,
      openPrs: [...matchingTruth.openPrs, { n: 99999, draft: false }],
    };
    const first = confirmTruth(await checkAt('2026-12-01T11:00:00Z', missing));
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', {
        ...missing,
        openPrs: [...missing.openPrs, { n: 99998, draft: false }],
      }),
      first,
    );
    expect(next.findings.map((f) => f.shown)).toEqual(['missing #99999']);
    expect(next.pendingFindings?.map((f) => f.shown)).toEqual([
      'missing #99998',
    ]);
    expect(truthExitCode(next)).toBe(1);
    const third = confirmTruth(
      await checkAt('2026-12-01T11:30:00Z', missing),
      next,
    );
    expect(third.findings.map((f) => f.shown)).toEqual(['missing #99999']);
    expect(third.pendingFindings).toEqual([]);
  });

  test('confirms individual closed PRs, missing trains and missing merged PR rows as their groups grow', async () => {
    const at = '2026-12-01T09:00:00Z';
    const missing = {
      ...matchingTruth,
      openPrs: matchingTruth.openPrs.filter((pr) => pr.n !== 1381),
      landedTrains: [
        ...matchingTruth.landedTrains,
        { n: '230', sha: 'a'.repeat(40), at },
      ],
      mergedPulls: [{ n: 99999, sha: 'b'.repeat(40), at }],
    };
    const first = confirmTruth(await checkAt('2026-12-01T11:00:00Z', missing));
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', {
        ...missing,
        openPrs: missing.openPrs.filter((pr) => pr.n !== 1399),
        landedTrains: [
          ...missing.landedTrains,
          { n: '229', sha: 'c'.repeat(40), at },
        ],
        mergedPulls: [
          ...missing.mergedPulls,
          { n: 99998, sha: 'd'.repeat(40), at },
        ],
      }),
      first,
    );
    expect(next.findings.map((f) => f.shown)).toEqual([
      '#1381',
      'missing Train 230',
      'no landing for #99999',
    ]);
    expect(next.pendingFindings?.map((f) => f.shown)).toEqual([
      '#1399',
      'missing Train 229',
      'no landing for #99998',
    ]);
  });

  test('tracks every falsely shown landing even when the grouped display truncates its list', async () => {
    const check = async (ids: string[], generatedAt: string) => {
      const updated = structuredClone(state);
      for (const id of ids) {
        updated.subjects![`train:${id}`] = {
          kind: 'train',
          id,
          state: 'landed',
          since: '2026-12-01T10:50:00Z',
          fields: { members: [Number(id.replace('pr-', ''))] },
        };
      }
      return (await checkWithRecheck({
        readState: () => ({ model: buildModel(updated, NOW), generatedAt }),
        gather: async () => ({ ...matchingTruth, mainSha: undefined }),
        collectFresh: async () => {},
      }))!;
    };
    const first = confirmTruth(
      await check(['1', 'pr-2001'], '2026-12-01T11:00:00Z'),
    );
    const next = confirmTruth(
      await check(
        ['1', '2', '3', '4', '5', '6', '7', 'pr-2001', 'pr-2002'],
        '2026-12-01T11:15:00Z',
      ),
      first,
    );
    expect(next.findings.map((f) => f.shown)).toEqual([
      '#2001 as landed, though it was not',
      'Train 1 as landed, though they did not',
    ]);
    expect(next.pendingFindings?.map((f) => f.shown)).toEqual(
      expect.arrayContaining([
        '#2002 as landed, though it was not',
        'Train 7 as landed, though they did not',
      ]),
    );
    expect(next.pendingFindings).toHaveLength(7);
  });

  test('a growing set of draft and queue discrepancies confirms only the persistent PR', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    const grown = shiftedTruth();
    grown.openPrs = grown.openPrs.map((pr) =>
      pr.n === 1405 ? { ...pr, draft: false, queued: true } : pr,
    );
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', grown),
      first,
    );
    expect(next.findings.map((f) => f.shown)).toEqual([
      'wrong on #1381',
      'wrong on #1381',
    ]);
    expect(next.pendingFindings?.map((f) => f.shown)).toEqual([
      'wrong on #1405',
      'wrong on #1405',
    ]);
  });

  test('the same gate discrepancy on different staging builds starts new evidence', async () => {
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', {
        ...matchingTruth,
        stagingGate: { conclusion: 'failure', at: '2026-12-01T10:31:00Z' },
      }),
    );
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', {
        ...matchingTruth,
        stagingSha: 'b'.repeat(40),
        stagingGate: { conclusion: 'failure', at: '2026-12-01T10:41:00Z' },
      }),
      first,
    );
    expect(next.findings).toEqual([]);
    expect(next.pendingFindings?.map((f) => f.check)).toContain(
      'the gate on the staging build',
    );
  });

  test('unexpected refresh errors propagate even with an error observer', async () => {
    const error = new Error('collect failed');
    await expect(
      checkWithRecheck({
        readState: () => ({
          model: baseModel,
          generatedAt: state.generated_at,
        }),
        gather: async () => shiftedTruth(),
        collectFresh: async () => {
          throw error;
        },
        onCollectError: () => {},
      }),
    ).rejects.toBe(error);
  });

  test('loads a previous report from disk and treats unreadable reports as absent', async () => {
    const path = join(testTempDir('truth-report-'), 'truth-latest.json');
    expect(readTruthReport(path)).toBeUndefined();
    const first = confirmTruth(
      await checkAt('2026-12-01T11:00:00Z', shiftedTruth()),
    );
    writeFileSync(path, JSON.stringify(first));
    const next = confirmTruth(
      await checkAt('2026-12-01T11:15:00Z', shiftedTruth()),
      readTruthReport(path),
    );
    expect(truthExitCode(next)).toBe(1);
    writeFileSync(path, '{');
    expect(readTruthReport(path)).toBeUndefined();
  });

  test('locks the truth report update and rejects later-arriving older observations', async () => {
    const root = testTempDir('truth-report-');
    const path = join(root, 'truth-latest.json');
    const check = (at: string, stateAt = at) =>
      checkAt(stateAt, { ...shiftedTruth(), at });
    const first = await check('2026-12-01T11:00:00Z');
    const newer = await check('2026-12-01T11:15:00Z');
    const staleState = await check(
      '2026-12-01T11:30:00Z',
      '2026-12-01T11:00:00Z',
    );
    expect(updateTruthReport(path, first).written).toBe(true);
    const before = readTruthReport(path);
    withLock(`${path}.lock`, () => {
      expect(() => updateTruthReport(path, newer, 0)).toThrow(LockBusyError);
      expect(readTruthReport(path)).toEqual(before);
    });
    const update = updateTruthReport(path, newer);
    expect(update.written).toBe(true);
    expect(truthExitCode(update.report)).toBe(1);
    expect(updateTruthReport(path, first)).toMatchObject({
      written: false,
      report: update.report,
    });
    expect(updateTruthReport(path, staleState)).toMatchObject({
      written: false,
      report: update.report,
    });
    expect(readTruthReport(path)).toEqual(update.report);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual(['truth-latest.json']);
  });

  test('rejects an older snapshot even when the latest report deferred on a newer one', async () => {
    const path = join(testTempDir('truth-report-'), 'truth-latest.json');
    const first = await checkAt('2026-12-01T11:00:00Z', {
      ...shiftedTruth(),
      at: '2026-12-01T11:00:00Z',
    });
    updateTruthReport(path, first);
    const deferred = updateTruthReport(
      path,
      await checkAt(
        '2026-12-01T11:30:00Z',
        {
          ...shiftedTruth(),
          at: '2026-12-01T11:30:00Z',
        },
        false,
      ),
    );
    expect(deferred.report.stateAt).toBe(first.stateAt);
    expect(deferred.report.observedStateAt).toBe('2026-12-01T11:30:00Z');
    const stale = await checkAt('2026-12-01T11:15:00Z', {
      ...shiftedTruth(),
      at: '2026-12-01T11:45:00Z',
    });
    expect(updateTruthReport(path, stale)).toMatchObject({
      written: false,
      report: deferred.report,
    });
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

describe('fetchBase', () => {
  /** A failed `git fetch` as promisified execFile rejects with it. */
  const gitError = (stderr: string) =>
    Object.assign(
      new Error(`Command failed: git fetch --quiet origin main\n${stderr}`),
      { code: 1, stderr },
    );
  const RACES = {
    'Homebrew git 2.53':
      'error: fetching ref refs/remotes/origin/main failed: incorrect old value provided\n',
    'Apple git 2.54':
      "error: cannot lock ref 'refs/remotes/origin/main': is at f72979d7c9f5b2dca6e97a39c5aa0cb0f6f4c853 but expected fce6d45cbf719eb15f36c4b63cc299217b287efd\n",
  };

  /** A runner that fails with each error in turn, then succeeds. */
  function stub(...failures: Error[]) {
    const calls: string[] = [];
    const waits: number[] = [];
    return {
      calls,
      waits,
      run: async (command: string, args: string[]) => {
        calls.push([command, ...args].join(' '));
        const failure = failures.shift();
        if (failure) throw failure;
        return '';
      },
      wait: async (ms: number) => {
        waits.push(ms);
      },
    };
  }

  test('fetches once without waiting when nothing races it', async () => {
    const { run, wait, calls, waits } = stub();
    await expect(fetchBase(run, 'main', wait)).resolves.toEqual({
      retried: false,
    });
    expect(calls).toEqual(['git fetch --quiet origin main']);
    expect(waits).toEqual([]);
  });

  for (const [git, stderr] of Object.entries(RACES))
    test(`retries once after a short wait when another fetch moved the ref (${git})`, async () => {
      const { run, wait, calls, waits } = stub(gitError(stderr));
      await expect(fetchBase(run, 'main', wait)).resolves.toEqual({
        retried: true,
      });
      expect(calls).toEqual([
        'git fetch --quiet origin main',
        'git fetch --quiet origin main',
      ]);
      expect(waits).toEqual([REF_RACE_RETRY_MS]);
    });

  test('fails when the retry loses the race too', async () => {
    const second = gitError(RACES['Homebrew git 2.53']);
    const { run, wait, calls } = stub(
      gitError(RACES['Homebrew git 2.53']),
      second,
    );
    await expect(fetchBase(run, 'main', wait)).rejects.toBe(second);
    expect(calls).toHaveLength(2);
  });

  test('fails at once on any other fetch error', async () => {
    const offline = gitError(
      "fatal: unable to access 'https://github.com/example/repo.git/': Could not resolve host: github.com\n",
    );
    const { run, wait, calls, waits } = stub(offline);
    await expect(fetchBase(run, 'main', wait)).rejects.toBe(offline);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });
});

test.each([1, 3])('closed list handles %i failed reads', async (failures) => {
  const { retryLists, mergedSince, ListUnavailable } =
    await import('../src/truth.ts');
  let calls = 0;
  const read = retryLists(
    async (_, args) => {
      if (args[1].includes('state=closed')) {
        expect(args[1]).toContain('base=release%2Fnext&');
        if (++calls <= failures) throw new Error('gh: Not Found (HTTP 404)');
      }
      return '[]';
    },
    async () => {},
  );

  const result = mergedSince(read, 0, 'release/next');
  if (failures === 3) await expect(result).rejects.toThrow(ListUnavailable);
  else await expect(result).resolves.toEqual([]);
  expect(calls).toBe(failures + 1 > 3 ? 3 : 2);
});

test('fast concurrent 404 checks repository and preserves the last report', async () => {
  const path = join(testTempDir('truth-outage-'), 'truth-latest.json');
  const original = JSON.stringify({
    at: new Date(NOW).toISOString(),
    findings: [],
  });
  writeFileSync(path, original);
  const waits: number[] = [];
  const endpoint = `repos/${PRODUCT_REPO}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`;
  const read = retryLists(
    async (command, args) => {
      if (args[1] === endpoint)
        throw new Error('Command failed\ngh: Not Found (HTTP 404)');
      if (args[1] === `repos/${PRODUCT_REPO}`) return '{}';
      return new Promise<string>(() => {});
    },
    async (ms) => {
      waits.push(ms);
    },
  );
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failure = await gatherTruth(read, async () => ({}), NOW).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(ListUnavailable);
    expect(waits).toEqual([5000, 10000]);
    expect(listFailureExit(failure, path, NOW)).toBe(0);
    expect(log.mock.calls).toEqual([
      [`truth: gh api ${endpoint}: gh: Not Found (HTTP 404)`],
    ]);
    expect(listFailureExit(failure, path, NOW + 3600000)).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(original);
    const mismatch = JSON.stringify({
      at: new Date(NOW).toISOString(),
      findings: [{ view: 'home', check: 'open', shown: '1', truth: '2' }],
    });
    writeFileSync(path, mismatch);
    expect(listFailureExit(failure, path, NOW)).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(mismatch);

    expect(() => listFailureExit(new Error('fatal'), path)).toThrow('fatal');
  } finally {
    log.mockRestore();
  }
});

test.each([
  'HTTP 401',
  'HTTP 403',
  'HTTP 404',
  'HTTP 503',
  'context deadline exceeded',
  'secondary rate limit',
  'killed',
  'overflow',
])('list classification %s', async (reason) => {
  const error = Object.assign(new Error('failed'), {
    stderr: reason,
    killed: ['killed', 'overflow'].includes(reason),
    code:
      reason === 'overflow' ? 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' : undefined,
  });
  const run = vi.fn(async () => {
    throw error;
  });
  const pause = vi.fn(async () => {});
  const read = retryLists(run, pause);
  const result = read('gh', ['api', `repos/${PRODUCT_REPO}/pulls?state=open`]);
  if (['HTTP 401', 'HTTP 403', 'HTTP 404', 'overflow'].includes(reason)) {
    await expect(result).rejects.toBe(error);
    expect(pause).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(reason === 'HTTP 404' ? 2 : 1);
  } else {
    await expect(result).rejects.toThrow(
      reason === 'killed' ? 'timed out' : reason,
    );
    expect(run).toHaveBeenCalledTimes(3);
    expect(pause.mock.calls).toEqual([[5000], [10000]]);
  }
});

test.each([
  ['gh', 'run', 'list', '--workflow', 'missing'],
  ['git', 'fetch'],
  ['gh', 'run', 'view'],
])('permanent failure %s %s %s', async (command, ...args) => {
  const error = new Error(
    command === 'gh' && args[1] === 'list' ? 'HTTP 404' : 'HTTP 503',
  );
  const run = vi.fn(async () => {
    throw error;
  });
  const read = retryLists(run, async () => {});
  await expect(read(command, args)).rejects.toBe(error);
  expect(run).toHaveBeenCalledTimes(1);
});

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import type { QueuePull } from '../queue-members.ts';
import { collect } from '../collect.ts';
import { github } from '../collectors/github.ts';
import { appendLines, factoryPaths, type Paths } from '../log.ts';
import { watchLines } from '../resets/watch.ts';
import type { Runner } from '../runner.ts';
import { COLLECTOR_FIELDS } from '../schema.ts';
import { current } from '../state.ts';
import { ownerRolesOf } from '../watch-notify.ts';
import { PRODUCT, PRODUCT_REPO } from '../project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// Mergify M6: a queue draft is shown as a train, its members read from its
// commits (the record of the proof draft #2073) and never from its text.

const record = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures/queue-2073.json'), 'utf8'),
) as {
  draft: QueuePull;
  body: string;
  draftCommits: { sha: string }[];
  open: QueuePull[];
  commits: Record<string, unknown[]>;
};

interface Fake {
  /** The jobs of the draft's rollup. */
  checks?: {
    name: string;
    status: string;
    conclusion?: string;
    workflowName?: string;
    startedAt?: string;
    completedAt?: string;
  }[];
  body?: string;
  title?: string;
  /** The members' commit lists GitHub fails to give. */
  broken?: boolean;
  closed?: boolean;
  missingDraft?: boolean;
  ordinary?: boolean;
  temporaryFailure?: boolean;
  truncated?: boolean;
  landed?: boolean;
  closeMember?: boolean;
  /** #2037 with another body and branch than the record's. */
  member?: { body: string; branch: string };
  /** The draft and its members are on `release/25`, not the main base. */
  release?: boolean;
}

const OWNERS = {
  2072: '11111111-1111-4111-8111-111111111111',
  design: '22222222-2222-4222-8222-222222222222',
};
const calls: string[] = [];
function fakeGitHub(fake: Fake = {}): Runner {
  const ok = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify(value),
    stderr: '',
  });
  const bodyOf = (number: number) =>
    number === 2073
      ? (fake.body ?? record.body)
      : number === 2037 && fake.member
        ? fake.member.body
        : `<!-- factory-owner: ${number === 2072 ? OWNERS[2072] : OWNERS.design} -->`;
  const listed = [
    {
      number: 2073,
      title: fake.title ?? 'merge queue: checking #2037 and #2053',
      state: fake.closed ? 'closed' : 'open',
      merged: false,
      merged_at: null,
      head: { sha: record.draft.head.sha, ref: record.draft.head.ref },
      draft: true,
      updated_at: '2026-12-05T21:32:50Z',
      labels: [],
      body: bodyOf(2073),
    },
    ...record.open.map((pull) => ({
      number: pull.number,
      title: `PR ${pull.number}`,
      state: 'open',
      merged: false,
      merged_at: null,
      head: {
        sha: pull.head.sha,
        ref: (pull.number === 2037 && fake.member?.branch) || pull.head.ref,
        // GitHub always gives a head's repository; a branch of this one.
        repo: { full_name: PRODUCT_REPO },
      },
      draft: false,
      updated_at: '2026-12-05T20:00:00Z',
      labels: [],
      body: bodyOf(pull.number),
    })),
  ];
  return (command, args) => {
    calls.push(`${command} ${args.join(' ')}`);
    if (args[0] === 'api' && args[1] === 'rate_limit')
      return ok({
        resources: {
          core: { limit: 5000, remaining: 4000 },
          graphql: { limit: 5000, remaining: 4000 },
        },
      });
    if (args[0] === 'api' && args[1] === 'graphql') {
      const query =
        args.find((arg) => arg.startsWith('query='))?.slice('query='.length) ??
        '';
      const repository: Record<string, unknown> = {};
      for (const match of query.matchAll(
        /\bp(\d+):\s*pullRequest\(number:\s*(\d+)\)/g,
      )) {
        const number = Number(match[2]);
        const checks = number === 2073 ? (fake.checks ?? []) : [];
        repository[`p${number}`] = {
          commits: {
            nodes: [
              {
                commit: {
                  oid: listed.find((pull) => pull.number === number)?.head.sha,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: checks.map((check) => ({
                        __typename: 'CheckRun',
                        name: check.name,
                        status: check.status,
                        conclusion: check.conclusion ?? null,
                        startedAt: check.startedAt ?? null,
                        completedAt: check.completedAt ?? null,
                        checkSuite: check.workflowName
                          ? {
                              workflowRun: {
                                workflow: { name: check.workflowName },
                              },
                            }
                          : null,
                      })),
                    },
                  },
                },
              },
            ],
          },
        };
      }
      return ok({ data: { repository } });
    }
    if (args[0] === 'api') {
      const path = args.at(-1)!;
      const commits = /pulls\/(\d+)\/commits/.exec(path)?.[1];
      if (commits === '2073') return ok([record.draftCommits]);
      if (commits) {
        if (fake.broken)
          return { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
        return ok([record.commits[commits]]);
      }
      if (/issues\/\d+\/comments\?/.test(path)) return ok([]);
      const onRelease = <T extends QueuePull>(pull: T): T =>
        fake.release
          ? { ...pull, base: { ...pull.base, ref: 'release/25' } }
          : pull;
      if (
        /pulls\/2073$/.test(path) &&
        (fake.missingDraft || fake.temporaryFailure)
      )
        return {
          code: 1,
          stdout: '',
          stderr: fake.missingDraft ? 'gh: Not Found (HTTP 404)' : 'HTTP 502',
        };
      if (/pulls\/2073$/.test(path) && fake.truncated)
        return { code: 0, stdout: '{"head":', stderr: '' };
      if (/pulls\/2072$/.test(path) && fake.closeMember)
        return ok({
          ...listed.find((pull) => pull.number === 2072),
          state: 'closed',
          merged: false,
          merged_at: null,
          body: 'Fixes #71',
          base: { ref: PRODUCT.base },
        });
      if (/pulls\/2073$/.test(path) && fake.release && !fake.closed)
        return ok(onRelease(record.draft));
      if (/pulls\/2073$/.test(path))
        return ok(
          fake.closed
            ? {
                ...record.draft,
                ...(fake.ordinary
                  ? { head: { ...record.draft.head, ref: 'builder/work' } }
                  : {}),
                state: 'closed',
                merged: Boolean(fake.landed),
                merged_at: fake.landed ? '2026-12-27T18:00:32Z' : null,
                body: bodyOf(2073),
                labels: [],
              }
            : record.draft,
        );
      if (path.includes('state=open&base=release%2F25'))
        return ok(fake.release ? [record.open.map(onRelease)] : [[]]);
      if (path.includes('state=closed&base=release%2F25')) return ok([]);
      if (path.includes('state=open&base=main'))
        return ok(fake.release ? [[]] : [record.open]);
      if (path.includes('state=open'))
        return ok(
          fake.closed
            ? listed
                .slice(1)
                .filter((row) => !fake.closeMember || row.number !== 2072)
            : listed,
        );
      if (path.includes('state=closed')) return ok([]);
    }
    return { code: 1, stdout: '', stderr: `unexpected: ${args.join(' ')}` };
  };
}

let paths: Paths;
beforeEach(() => {
  calls.length = 0;
  const home = testTempDir('shop-queue-');
  paths = factoryPaths({ FACTORY_HOME: home });
  // A roster of the two owners, never the real one.
  const brief = join(home, 'roster.md');
  writeFileSync(
    brief,
    [
      '## Roster',
      '<!-- roster:begin -->',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      '| Lead | 33333333-3333-4333-8333-333333333333 | Claude |',
      `| Platform | ${OWNERS[2072]} | Claude |`,
      `| Design | ${OWNERS.design} | Claude |`,
      '<!-- roster:end -->',
      '',
    ].join('\n'),
  );
  process.env.FACTORY_HOME = dirname(brief);
});
let clock = Date.parse('2026-12-05T21:40:00Z');
const pass = (fake: Fake = {}) =>
  collect([github], {
    paths,
    run: fakeGitHub(fake),
    now: () => new Date((clock += 30_000)),
  });
const subject = (key: string) => current(paths).subjects[key];

const done = (name: string, conclusion: string) => ({
  name,
  status: 'COMPLETED',
  conclusion,
});

describe('a Mergify queue draft in the live collector', () => {
  test('is a train of exactly the pull requests its commits hold', () => {
    pass();
    expect(subject('train:q2073')).toMatchObject({
      state: 'open',
      fields: { members: [2037, 2053, 2072] },
    });
    expect(subject('train:q2073')!.fields).not.toHaveProperty('members_error');
    for (const number of [2037, 2053, 2072])
      expect(subject(`pr:${number}`)).toMatchObject({
        state: 'in-train',
        fields: { train: 'q2073' },
      });
    // The draft itself is no pull request on the rail.
    expect(subject('pr:2073')).toBeUndefined();
  });

  test("a release queue draft's members are read from the open pull requests on its own base", () => {
    // Release flow (issue 505): release/N has its own Mergify queue.
    pass({ release: true });
    expect(subject('train:q2073')).toMatchObject({
      state: 'open',
      fields: { members: [2037, 2053, 2072] },
    });
    expect(
      calls.some((call) => call.includes('state=open&base=release%2F25')),
    ).toBe(true);
  });

  test("the draft's text is never read for its members", () => {
    pass({
      body: `- #9999 at ${'a'.repeat(40)}\n- #2037 at ${'b'.repeat(40)}`,
    });
    expect(subject('train:q2073')!.fields.members).toEqual([2037, 2053, 2072]);
  });

  test('members are read once per draft head, not on every pass', () => {
    pass();
    calls.length = 0;
    pass();
    expect(calls.filter((call) => call.includes('/commits'))).toEqual([]);
  });

  test("a red draft's notice reaches the owners of the pull requests it checks", () => {
    pass({ checks: [done('checks', 'FAILURE')] });
    expect(subject('train:q2073')!.state).toBe('red');
    const state = current(paths);
    expect(watchLines(state, new Date(clock + 60 * 60_000))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ACTION train-red train:q2073 /),
      ]),
    );
    // #2072, the platform's, is queued ahead: its own draft judges it.
    expect(ownerRolesOf(state, 'train:q2073')).toEqual(['design']);
  });

  test.each([
    [
      'nobody when a historical marker names a retired role',
      '<!-- factory-owner: 3f4324c0-e021-4604-9251-92c053e267ce -->\n<!-- factory-owner-role: ci-tests -->',
      'ci-tests/visual-shards',
      [],
    ],
    [
      'a role line with no ID',
      '<!-- factory-owner-role: backend-b -->',
      'fix/1-x',
      ['backendB'],
    ],
    ['a branch named for its role', 'No-task: x', 'platform/x', ['platform']],
    [
      'the role line over the branch',
      '<!-- factory-owner-role: realtime -->',
      'platform/x',
      ['realtime'],
    ],
    [
      'nobody: no line and no role in the branch',
      '',
      'fix/2999-retry-note',
      [],
    ],
    [
      'nobody: a gate is no owner',
      '<!-- factory-owner-role: g6 -->',
      'g5/x',
      [],
    ],
    [
      'nobody: the lead is no owner',
      '<!-- factory-owner-role: lead -->',
      'x',
      [],
    ],
    ['nobody: a name that is no role', '', 'constructor/x', []],
  ])('a draft belongs to %s', (_, body, branch, owners) => {
    pass({
      title: 'merge queue: checking #2037',
      member: { body, branch },
    });
    expect(ownerRolesOf(current(paths), 'train:q2073')).toEqual(owners);
  });

  test('an owner a pull request no longer names is forgotten', () => {
    const title = 'merge queue: checking #2037';
    pass({ title, member: { body: '', branch: 'platform/x' } });
    pass({ title, member: { body: '', branch: 'fix/x' } });
    expect(ownerRolesOf(current(paths), 'train:q2073')).toEqual([]);
  });

  test('only a collector says who owns a pull request', () => {
    expect(COLLECTOR_FIELDS.has('owner_role')).toBe(true);
  });

  test.each([
    ['checking #2037 on main (1fbac30), stacked on #2053 and #2072', [2037]],
    ['checking #2037 and #2053', [2037, 2053]],
    ['checking #2037, #2053 and #2072', [2037, 2053, 2072]],
    // Mergify's batch titles (the product issue 5104), as on the real batch
    // draft #2583: "checking #2501 + #2505 + #2506 together on probe/civ2-queue".
    [
      'checking #2037 + #2053 + #2072 together on probe/civ2-queue (34d946b)',
      [2037, 2053, 2072],
    ],
    ['checking #2037 + #2053 together on main (1fbac30)', [2037, 2053]],
    [
      'checking #2037 + #2053 + #2072 together on main (1fbac30), stacked on #2000',
      [2037, 2053, 2072],
    ],
    // The title only narrows what the commits hold.
    ['checking #9999 and #2072', [2072]],
    ['checking something else', undefined],
  ])('"%s" names what the draft checks', (title, checking) => {
    pass({ title: `merge queue: ${title}` });
    expect(subject('train:q2073')!.fields.checking).toEqual(checking);
  });

  test('members that cannot be read are an error, never a train of none, and are read again', () => {
    pass({ broken: true });
    expect(subject('train:q2073')!.fields.members).toBeUndefined();
    expect(subject('train:q2073')!.fields.members_error).toMatch(
      /could not read/,
    );
    pass();
    expect(subject('train:q2073')!.fields.members).toEqual([2037, 2053, 2072]);
    expect(subject('train:q2073')!.fields).not.toHaveProperty('members_error');
  });

  test.each([
    ['queue draft', {}],
    ['missing pull', { missingDraft: true }],
    ['ordinary pull', { ordinary: true }],
  ] as const)(
    'a reused draft closed before verification is reconciled once (%s)',
    (_, fake) => {
      const train = 'train:q2073';
      const set = (ts: string, state: string) =>
        JSON.stringify({
          v: 1,
          ts,
          by: 'collector:github',
          op: 'set',
          subject: train,
          state,
        });
      appendLines(paths, [
        set('2026-12-23T13:43:04Z', 'ci'),
        set('2026-12-23T13:58:30Z', 'closed'),
        set('2026-12-27T17:53:31Z', 'ci'),
        JSON.stringify({
          v: 1,
          ts: '2026-12-27T18:03:31Z',
          by: 'collector:repository',
          op: 'repository',
          subject: 'collector:repository',
          fields: { id: 101, slug: PRODUCT_REPO, cut: '2026-12-23T23:34:58Z' },
        }),
      ]);
      expect(subject(train)?.state).toBe('ci');
      clock = Date.parse('2026-12-27T18:03:31Z');
      expect(pass({ closed: true, temporaryFailure: true })[0]?.ok).toBe(true);
      expect(subject(train)?.state).toBe('ci');
      expect(subject('pr:2072')?.state).toBeDefined();
      expect(pass({ closed: true, ...fake })[0]?.ok).toBe(true);
      expect(subject(train)?.state).toBe('closed');
      expect(subject('pr:2073')).toBeUndefined();
      calls.length = 0;
      expect(pass({ closed: true, ...fake })[0]?.ok).toBe(true);
      expect(calls.some((line) => line.endsWith('/pulls/2073'))).toBe(false);
    },
  );

  test.each([
    ['draft gone', { missingDraft: true }, 'closed'],
    ['draft closed', {}, 'closed'],
    ['draft merged', { landed: true }, 'landed'],
    ['ordinary pull', { ordinary: true }, 'closed'],
  ] as const)(
    'a cached draft after a cut gives a closed member the right result (%s)',
    (_, reply, final) => {
      appendLines(paths, [
        JSON.stringify({
          v: 1,
          ts: '2026-12-02T01:00:00Z',
          by: 'collector:repository',
          op: 'repository',
          subject: 'collector:repository',
          fields: { id: 101, slug: PRODUCT_REPO, cut: '2026-12-01T00:00:00Z' },
        }),
      ]);
      expect(pass()[0]?.ok).toBe(true);
      const train = 'train:q2073';
      const member = 'pr:2072';
      expect(subject(member)?.state).toBe('in-train');
      const pending = subject(train)!.state;
      const snapshot = () =>
        readFileSync(join(paths.root, 'github-cache.json'), 'utf8');
      const before = snapshot();
      for (const failed of [{ temporaryFailure: true }, { truncated: true }]) {
        expect(
          pass({ closed: true, closeMember: true, ...failed })[0]?.ok,
        ).toBe(false);
        expect(snapshot()).toBe(before);
        expect(subject(train)?.state).toBe(pending);
        expect(subject(member)?.state).toBe('in-train');
      }
      expect(pass({ closed: true, closeMember: true, ...reply })[0]?.ok).toBe(
        true,
      );
      expect(subject(train)?.state).toBe(final);
      if (reply && 'ordinary' in reply)
        expect(subject('pr:2073')?.state).toBe('closed');
      expect(subject(member)?.state).toBe(final);
      expect(subject(member)?.fields.merged).toBe(final === 'landed');
      if (final === 'landed')
        expect(subject(member)?.fields.fixedIssues).toEqual([71]);
    },
  );

  test('a draft that closes hands its members back', () => {
    pass();
    pass({ closed: true });
    expect(subject('train:q2073')!.state).toBe('closed');
    expect(subject('pr:2072')!.state).not.toBe('in-train');
  });

  // Issue 2637: track the latest CI job start/completion timestamp on a train
  // so watch only flags train-stalled when no job made progress for 45 min.
  test('records and refreshes ci_activity from non-advisory train jobs, collector-only', () => {
    expect(COLLECTOR_FIELDS.has('ci_activity')).toBe(true);
    pass({
      checks: [
        {
          name: 'checks-web',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-06T20:00:00Z',
          completedAt: '2026-12-06T20:10:00Z',
        },
        {
          name: 'checks-worker (1)',
          workflowName: 'CI',
          status: 'IN_PROGRESS',
          startedAt: '2026-12-06T20:15:00Z',
        },
        // Advisory / no-verdict job timestamps must not reset the stall clock.
        {
          name: 'Hosted-spec compatibility (advisory)',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-06T20:50:00Z',
          completedAt: '2026-12-06T20:55:00Z',
        },
      ],
    });
    expect(subject('train:q2073')!.state).toBe('ci');
    expect(subject('train:q2073')!.fields.ci_activity).toBe(
      '2026-12-06T20:15:00Z',
    );
    // Second pass refreshes checks on the pending draft and advances ci_activity.
    pass({
      checks: [
        {
          name: 'checks-web',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-06T20:00:00Z',
          completedAt: '2026-12-06T20:10:00Z',
        },
        {
          name: 'checks-worker (1)',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-06T20:15:00Z',
          completedAt: '2026-12-06T20:28:00Z',
        },
        {
          name: 'Local browser tests',
          workflowName: 'CI',
          status: 'IN_PROGRESS',
          startedAt: '2026-12-06T20:29:00Z',
        },
      ],
    });
    expect(subject('train:q2073')!.fields.ci_activity).toBe(
      '2026-12-06T20:29:00Z',
    );
  });
});

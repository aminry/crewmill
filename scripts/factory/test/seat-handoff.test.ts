import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { appendLines, factoryPaths } from '../log.ts';
import { PRODUCT, PROJECT } from '../project.ts';
import type { RecoveryTarget } from '../pr-recovery.ts';
import { recoveryMessage } from '../pr-recovery-state.ts';
import { reviewArchiveMonthFile } from '../review-archive.ts';
import {
  compactReviews,
  readReviews,
  withReviews,
  type ReviewRequest,
} from '../review-request.ts';
import { HANDOFF_WAIT_MS, handOffPulls } from '../seat-handoff.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const LEAD = 'a1b2c3d4-0000-4000-8000-000000000002';
const SEAT = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const HEAD = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);
const PR = 6827;
const ISSUE = 4100;
const T0 = Date.parse('2026-12-22T18:00:00Z');
/** The lead's own pull requests wait 10 minutes, whatever their priority. */
const WAIT = HANDOFF_WAIT_MS.lead / 60_000;
const url = `https://github.com/${PRODUCT.repo}/pull/${PR}`;

/** An open owner decision on the linked issue. */
const ask = (subject: string) =>
  JSON.stringify({
    v: 1,
    ts: '2026-12-22T17:59:30Z',
    op: 'ask',
    subject,
    by: 'lead:a1b2c3d4',
    links: [`issue:${ISSUE}`],
    fields: {
      for: 'owner',
      question: 'Ship it?',
      answer_kind: 'choice',
      options: [
        { id: '1', label: 'Ship' },
        { id: '2', label: 'Hold' },
      ],
    },
  });

function setup(
  options: {
    kind?: 'changes' | 'conflict';
    labels?: string[];
    owner?: string | null;
    branch?: string;
    /** The review rows handed in; with none, the pass reads the project's files. */
    reviews?: ReviewRequest[];
    reviewer?: 'G5' | 'G6';
    live?: string[];
    /** More fields on the linked issue (a lead handoff, the desk's label). */
    issueFields?: Record<string, unknown>;
    /** What the recovery returns (default true). */
    recovered?: boolean | null;
    /** Whether the lead's sends are delivered (default true). */
    delivered?: () => boolean;
    /** More event lines (an open decision ask). */
    events?: string[];
    /** A CHANGES case that G5 also approved and that conflicts. */
    alsoApproved?: boolean;
  } = {},
) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('seat-handoff-') });
  const kind = options.kind ?? 'conflict';
  const event = (subject: string, by: string, rest: object) =>
    JSON.stringify({
      v: 1,
      ts: '2026-12-22T17:59:00Z',
      op: 'set',
      subject,
      by,
      ...rest,
    });
  appendLines(paths, [
    event(`issue:${ISSUE}`, 'collector:backlog', {
      state: 'open',
      fields: { task_role: 'backend' },
    }),
    ...(options.issueFields
      ? [
          event(`issue:${ISSUE}`, 'collector:desk-issues', {
            fields: options.issueFields,
          }),
        ]
      : []),
    ...(options.events ?? []),
    event(`pr:${PR}`, 'collector:github', {
      state: 'review',
      sha: HEAD,
      fields: {
        refs: [`issue:${ISSUE}`],
        branch: options.branch ?? 'lead/revert-x',
        owner: options.owner === undefined ? LEAD : options.owner,
        owner_role: 'lead',
        draft: false,
        labels: options.labels ?? [],
        ...(kind === 'conflict'
          ? {
              g5Verdict: 'APPROVE',
              g5Head: HEAD,
              queueBlockers: ['conflict'],
            }
          : {
              ...(options.alsoApproved
                ? {
                    g5Verdict: 'APPROVE',
                    g5Head: HEAD,
                    queueBlockers: ['conflict'],
                  }
                : {}),
              headReviews: [
                {
                  head: HEAD,
                  reviewer: options.reviewer ?? 'G6',
                  word: 'CHANGES',
                  at: '2026-12-22T17:58:00Z',
                  id: 7957000001,
                },
              ],
            }),
      },
    }),
  ]);
  const targets: RecoveryTarget[] = [];
  const lead: string[] = [];
  const lines: string[] = [];
  const pass = (minutes: number, state = current(paths)) =>
    handOffPulls({
      paths,
      state,
      lead: LEAD,
      sessions: [LEAD, ...(options.live ?? [])].map((id) => ({
        id,
        status: 'running',
      })),
      recover: (target) => {
        targets.push(target);
        return options.recovered === undefined ? true : options.recovered;
      },
      tellLead: (message) => {
        if (options.delivered && !options.delivered()) return false;
        lead.push(message);
        return true;
      },
      now: new Date(T0 + minutes * 60_000),
      out: (line) => lines.push(line),
      ...(options.reviews ? { reviews: () => options.reviews! } : {}),
    });
  const collect = (fields: object, sha = HEAD) =>
    appendLines(paths, [
      JSON.stringify({
        v: 1,
        ts: '2026-12-22T20:00:00Z',
        op: 'set',
        subject: `pr:${PR}`,
        by: 'collector:github',
        sha,
        fields,
      }),
    ]);
  return { paths, pass, targets, lead, lines, collect, event };
}

test("an approved conflicted pull request of the lead's is handed to a seat after 10 minutes with no push", () => {
  const t = setup();
  t.pass(0);
  t.pass(WAIT - 1);
  expect(t.targets).toEqual([]);
  t.pass(WAIT);
  expect(t.targets).toEqual([
    {
      repo: PRODUCT.repo,
      number: PR,
      head: HEAD,
      notice: { kind: 'conflict' },
      handoff: true,
    },
  ]);
  expect(t.lines).toContain(
    `seat-handoff: ${url} at ${HEAD} recorded for a builder seat to merge ${PRODUCT.base}`,
  );
  // Recorded once.
  t.pass(WAIT + 5);
  expect(t.targets).toHaveLength(1);
});

test("the lead's own pull request waits 10 minutes whatever its priority, and an ownerless one waits by kind and priority", () => {
  const due = (options: Parameters<typeof setup>[0], minutes: number) => {
    const t = setup(options);
    t.pass(0);
    t.pass(minutes - 1);
    const early = t.targets.length;
    t.pass(minutes);
    return [early, t.targets.length];
  };
  for (const labels of [[], [PRODUCT.labels.trainPriority]])
    for (const kind of ['conflict', 'changes'] as const)
      expect(due({ labels, kind }, 10)).toEqual([0, 1]);
  const ownerless = { owner: null, branch: 'hotfix/revert-x' };
  expect(due({ ...ownerless, kind: 'conflict' }, 15)).toEqual([0, 1]);
  expect(due({ ...ownerless, kind: 'changes' }, 30)).toEqual([0, 1]);
  for (const label of [
    PRODUCT.labels.trainPriority,
    PRODUCT.labels.queuePriority!,
    PRODUCT.labels.releaseCritical,
  ]) {
    expect(
      due({ ...ownerless, kind: 'conflict', labels: [label] }, 10),
    ).toEqual([0, 1]);
    expect(due({ ...ownerless, kind: 'changes', labels: [label] }, 15)).toEqual(
      [0, 1],
    );
  }
});

test("a CHANGES verdict on the lead's pull request is handed off with the exact comment", () => {
  const t = setup({ kind: 'changes' });
  t.pass(0);
  t.pass(WAIT);
  expect(t.targets[0]?.notice).toEqual({
    kind: 'changes',
    reviewer: 'G6',
    comment: 7957000001,
  });
});

test('a CHANGES verdict past the round limit stays with the lead', () => {
  const round = (id: number) =>
    ({
      repo: PRODUCT.repo,
      number: PR,
      reviewer: 'g5',
      proofPlan: false,
      head: HEAD,
      verdict: { word: 'CHANGES', id },
    }) as unknown as ReviewRequest;
  // The example project's policy gives G5 two rounds.
  const spent = setup({
    kind: 'changes',
    reviewer: 'G5',
    reviews: [round(1), round(2)],
  });
  spent.pass(0);
  spent.pass(WAIT + 1);
  expect(spent.targets).toEqual([]);
  const first = setup({ kind: 'changes', reviewer: 'G5', reviews: [round(1)] });
  first.pass(0);
  first.pass(WAIT + 1);
  expect(first.targets).toHaveLength(1);
});

test('a held pull request, or one a live builder owns on a non-builder branch, is not handed off', () => {
  const held = setup({ labels: ['hold'] });
  held.pass(0);
  held.pass(WAIT);
  expect(held.targets).toEqual([]);
  // A live session other than the lead owns it: that owner keeps it.
  const owned = setup({ owner: SEAT, live: [SEAT] });
  owned.pass(0);
  owned.pass(WAIT);
  expect(owned.targets).toEqual([]);
});

test('a pull request on a branch no builder slot names, with no live owner, is handed off', () => {
  const t = setup({ owner: null, branch: 'hotfix/revert-x' });
  t.pass(0);
  t.pass(HANDOFF_WAIT_MS.conflict.normal / 60_000);
  expect(t.targets).toHaveLength(1);
});

test('an earlier repository cannot hand off the same number and head', () => {
  const t = setup();
  writeFileSync(
    join(t.paths.root, 'seat-handoff.json'),
    JSON.stringify({
      repository: 'example/former',
      seen: { [`${PR}@${HEAD}@conflict`]: '2026-12-01T01:00:00.000Z' },
    }),
  );
  t.pass(0);
  expect(t.targets).toEqual([]);
  t.pass(WAIT);
  expect(t.targets).toHaveLength(1);
});

test('a legacy handoff before GitHub creation cannot delay a fresh head', () => {
  const t = setup();
  writeFileSync(
    join(t.paths.root, 'seat-handoff.json'),
    JSON.stringify({
      handed: {
        [PR]: {
          kind: 'conflict',
          from: null,
          head: HEAD,
          at: '2026-11-05T13:00:00.000Z',
        },
      },
    }),
  );
  const state = current(t.paths);
  state.inventory = { pr: { ['pr:' + PR]: '2026-12-10T13:00:00Z' } };
  t.pass(0, state);
  expect(t.targets).toEqual([]);
  expect(
    JSON.parse(readFileSync(join(t.paths.root, 'seat-handoff.json'), 'utf8'))
      .handed,
  ).toEqual({});
});

test('a push resets the clock', () => {
  const t = setup();
  t.pass(0);
  t.collect({ g5Head: PUSHED }, PUSHED);
  t.pass(5);
  t.pass(WAIT);
  expect(t.targets).toEqual([]);
  t.pass(WAIT + 5);
  expect(t.targets.map((one) => one.head)).toEqual([PUSHED]);
});

test('the lead is told once when a seat takes the pull request, and once per head when none does in time', () => {
  const taken = setup();
  taken.pass(0);
  taken.pass(WAIT);
  taken.collect({ owner: SEAT, owner_role: 'backend-a' });
  taken.pass(WAIT + 2);
  taken.pass(WAIT + 3);
  // Told before the seat starts (fold-in 2), and again when it takes it.
  expect(taken.lead).toEqual([
    `${url} at ${HEAD} goes to a builder seat of its area to merge ${PRODUCT.base}; do not push to lead/revert-x, a push takes it back.`,
    `${url} handed to backend-a to merge ${PRODUCT.base}; do not push to lead/revert-x.`,
  ]);

  const stuck = setup();
  stuck.pass(0);
  stuck.pass(WAIT);
  stuck.pass(2 * WAIT - 1);
  expect(stuck.lead).toHaveLength(1);
  stuck.pass(2 * WAIT);
  stuck.pass(2 * WAIT + 30);
  expect(stuck.lead).toHaveLength(2);
  expect(stuck.lead[1]).toMatch(
    new RegExp(
      `^ESCALATE: ${url} at ${HEAD} is still not taken, approved and conflicting with ${PRODUCT.base}, recorded for a builder seat on issue #${ISSUE} 10 min ago and no seat of its area started, decide whether to merge ${PRODUCT.base} yourself, free a seat, or hold it\\.$`,
    ),
  );
  expect(PROJECT.team).toBeTruthy();
});

test('the round limit counts archived rounds the pass reads itself, from only the files that may hold its pull requests', () => {
  const t = setup({ kind: 'changes', reviewer: 'G5' });
  let serial = 0;
  const retired = (number: number, archivedAt: string): ReviewRequest => {
    serial += 1;
    return {
      id: `${serial.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
      repo: PRODUCT.repo,
      number,
      reviewer: 'g5',
      proofPlan: false,
      head: HEAD,
      requestedAt: archivedAt,
      status: 'finished',
      attempts: 1,
      verdict: { word: 'CHANGES', id: serial },
      finishedAt: archivedAt,
      archivedAt,
    };
  };
  // An older pull request's round in November, and this one's two spent
  // rounds in December, all compacted out of the live file.
  withReviews(t.paths, (rows, save) => {
    rows.push(
      retired(PR - 100, '2026-11-10T00:00:00.000Z'),
      retired(PR, '2026-12-20T00:00:00.000Z'),
      retired(PR, '2026-12-20T06:00:00.000Z'),
    );
    save();
  });
  expect(compactReviews(t.paths, new Date(T0))).toBe(3);
  expect(readReviews(t.paths)).toEqual([]);
  // The pass never opens the November file: it holds no adoptable pull request.
  const november = join(t.paths.root, reviewArchiveMonthFile('2026-11'));
  chmodSync(november, 0o000);
  try {
    t.pass(0);
    t.pass(WAIT + 1);
  } finally {
    chmodSync(november, 0o600);
  }
  expect(t.targets).toEqual([]);
  // With one spent round only, the same pass hands it off.
  const first = setup({ kind: 'changes', reviewer: 'G5' });
  withReviews(first.paths, (rows, save) => {
    rows.push(retired(PR, '2026-12-20T00:00:00.000Z'));
    save();
  });
  expect(compactReviews(first.paths, new Date(T0))).toBe(1);
  first.pass(0);
  first.pass(WAIT + 1);
  expect(first.targets).toHaveLength(1);
});

test('a CHANGES verdict waits while another gate still reviews the same head', () => {
  const pending = (status: string) =>
    ({
      repo: PRODUCT.repo,
      number: PR,
      reviewer: 'g5',
      proofPlan: false,
      head: HEAD,
      status,
    }) as unknown as ReviewRequest;
  for (const status of ['queued', 'starting', 'active']) {
    const t = setup({ kind: 'changes', reviews: [pending(status)] });
    t.pass(0);
    t.pass(WAIT + 1);
    expect(t.targets).toEqual([]);
  }
  const done = setup({ kind: 'changes', reviews: [pending('finished')] });
  done.pass(0);
  done.pass(WAIT + 1);
  expect(done.targets).toHaveLength(1);
});

test('a queued pull request, or one held by a recorded decision, is not handed off', () => {
  const queued = setup({ labels: ['queued'] });
  queued.pass(0);
  queued.pass(WAIT + 1);
  expect(queued.targets).toEqual([]);
  const decided = setup({
    events: [ask('ask:scope-1')],
  });
  decided.pass(0);
  decided.pass(WAIT + 1);
  expect(decided.targets).toEqual([]);
  expect(decided.lead).toEqual([]);
});

test('a refused hand-over reaches the lead once per head, and a failed read is only retried', () => {
  const refused = setup({ recovered: null });
  refused.pass(0);
  refused.pass(WAIT);
  refused.pass(WAIT + 10);
  expect(refused.targets).toHaveLength(2);
  expect(refused.lead).toHaveLength(1);
  expect(refused.lead[0]).toMatch(
    new RegExp(
      `^ESCALATE: ${url} at ${HEAD}, approved and conflicting with ${PRODUCT.base}, was due for a builder seat 10 min ago but the factory cannot hand it over`,
    ),
  );
  const failed = setup({ recovered: false });
  failed.pass(0);
  failed.pass(WAIT);
  failed.pass(WAIT + 10);
  expect(failed.targets).toHaveLength(2);
  expect(failed.lead).toEqual([]);
});

test('the do-not-push line is retried until the lead gets it', () => {
  let up = false;
  const t = setup({ delivered: () => up });
  t.pass(0);
  t.pass(WAIT);
  expect(t.targets).toHaveLength(1);
  expect(t.lead).toEqual([]);
  up = true;
  t.pass(WAIT + 1);
  t.pass(WAIT + 2);
  expect(t.lead).toEqual([
    `${url} at ${HEAD} goes to a builder seat of its area to merge ${PRODUCT.base}; do not push to lead/revert-x, a push takes it back.`,
  ]);
});

describe('a lead handoff on an approved pull request that only conflicts', () => {
  const handoff = {
    desk_handoff: 'needs the lead to land it',
    desk_label_owned: true,
  };

  test('is released for the base merge, and the pull request is then handed to a seat', () => {
    const t = setup({ issueFields: handoff });
    t.pass(0);
    t.pass(WAIT - 1);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]?.fields.desk_handoff,
    ).toBe(handoff.desk_handoff);
    t.pass(WAIT);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]?.fields.desk_handoff,
    ).toBeUndefined();
    expect(t.targets).toEqual([]);
    expect(t.lead).toEqual([
      `Released the lead handoff on issue #${ISSUE}: ${url} was approved at ${HEAD} and now only conflicts with ${PRODUCT.base}, so a builder seat merges ${PRODUCT.base} into it; the override covers that merge only, and the review gates re-check the new head. Record a DECISION on the issue if it must wait.`,
    ]);
    // The desk takes its blocked label off; the waited time already counts.
    appendLines(t.paths, [
      t.event(`issue:${ISSUE}`, 'collector:desk-issues', {
        fields: { desk_label_owned: null },
      }),
    ]);
    t.pass(WAIT + 1);
    expect(t.targets.map(({ notice }) => notice)).toEqual([
      { kind: 'conflict' },
    ]);
  });

  test('stays while a recorded decision also holds it', () => {
    const t = setup({
      issueFields: handoff,
      events: [ask('ask:scope-2')],
    });
    t.pass(0);
    t.pass(WAIT + 5);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]?.fields.desk_handoff,
    ).toBe(handoff.desk_handoff);
    expect(t.targets).toEqual([]);
    expect(t.lead).toEqual([]);
  });

  test.each([false, true])(
    'is kept on a CHANGES verdict, which may carry a judgment question (G5 approved and conflicting: %s)',
    (alsoApproved) => {
      const t = setup({ kind: 'changes', issueFields: handoff, alsoApproved });
      t.pass(0);
      t.pass(WAIT + 5);
      expect(
        current(t.paths).subjects[`issue:${ISSUE}`]?.fields.desk_handoff,
      ).toBe(handoff.desk_handoff);
      expect(t.targets).toEqual([]);
      expect(t.lead).toEqual([]);
    },
  );
});

test('a bad entry in the record is dropped, not the whole file', () => {
  const t = setup();
  writeFileSync(
    join(t.paths.root, 'seat-handoff.json'),
    JSON.stringify({
      seen: { 'bad-key': '2026-12-22T18:00:00.000Z' },
      handed: { '123456789': { head: HEAD } },
      escalated: {},
    }),
  );
  t.pass(0);
  t.pass(WAIT);
  expect(t.targets).toHaveLength(1);
  expect(t.lines.join('\n')).not.toContain('unreadable');
});

describe('an approval that lists fold-in items', () => {
  const approval = (extra: object = {}) => ({
    headReviews: [
      {
        head: HEAD,
        reviewer: 'G5',
        word: 'APPROVE',
        at: '2026-12-22T17:58:00Z',
        id: 7957000002,
        foldIns: 1,
        ...extra,
      },
    ],
  });

  test("is handed off from the lead's pull request like a CHANGES verdict, after the same wait", () => {
    const t = setup({ kind: 'changes' });
    t.collect(approval());
    t.pass(0);
    t.pass(WAIT - 1);
    expect(t.targets).toEqual([]);
    t.pass(WAIT);
    expect(t.targets[0]?.notice).toEqual({
      kind: 'changes',
      reviewer: 'G5',
      comment: 7957000002,
      foldIns: true,
    });
    expect(
      recoveryMessage({
        repo: PRODUCT.repo,
        number: PR,
        head: HEAD,
        owner: LEAD,
        notice: t.targets[0]!.notice,
        handoff: true,
      }),
    ).toBe(
      `G5 approved https://github.com/${PRODUCT.repo}/pull/${PR} at ${HEAD} with fold-in items still to push: https://github.com/${PRODUCT.repo}/pull/${PR}#issuecomment-7957000002. The factory does not queue that head. Check whether the other required gate has answered before pushing. Fold in every [fold-in] item in that comment, push, then ask the re-review with crewmill review '${PRODUCT.repo}#${PR}' --head <your new head>; the factory queues it once every required gate approves.`,
    );
  });

  test('is not handed off once the lead released that head', () => {
    const t = setup({ kind: 'changes' });
    t.collect(approval({ foldInsDeferred: true }));
    t.pass(0);
    t.pass(WAIT);
    expect(t.targets).toEqual([]);
  });
});

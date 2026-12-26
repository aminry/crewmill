/**
 * Variants of tonight's fixture for the browser checks: the states that
 * stress the layout (nothing at all, an alpha night, a bad night with long
 * text), so a pixel pass sees every shape the page can take.
 */
import { OPERATIONS_SUBJECT } from '../../../project-operations.ts';
import type { FactoryEvent, FactoryState, Subject } from '../../src/types.ts';
import { tonight } from './tonight.ts';

export type Variant =
  'tonight' | 'empty' | 'alpha' | 'trouble' | 'collector' | 'live';
export const VARIANTS: Variant[] = [
  'tonight',
  'empty',
  'alpha',
  'trouble',
  'collector',
  'live',
];

/** The state and log for a variant, or null for "no files yet". */
export function variant(
  name: Variant,
): { state: FactoryState; log: string } | null {
  if (name === 'empty') return null;
  const fixture = tonight();
  const { state } = fixture;
  const subjects = state.subjects!;
  if (name === 'alpha') {
    state.asks_open = [];
    for (const [key, subject] of Object.entries(subjects)) {
      if (subject.kind === 'pr' || subject.kind === 'incident')
        delete subjects[key];
      if (subject.kind === 'train' && subject.state !== 'landed')
        delete subjects[key];
    }
  }
  if (name === 'trouble') {
    const red: Subject = {
      ...subjects['train:232']!,
      state: 'red',
      since: '2026-12-01T10:48:00Z',
      eta: undefined,
      fields: {
        ...subjects['train:232']!.fields,
        members: [1378, 908, 985, 992, 1092, 993, 1401, 1402, 1403],
        failure_class: 'Class 7: combined bundle caps exceeded',
        fix: '#1390',
      },
    };
    subjects['train:232'] = red;
    subjects['deploy:4j']!.fields!.smoke = '12/13';
    state.collectors!.github = {
      ts: '2026-12-01T10:31:00Z',
      ok: false,
      error: 'rate limit below 40%, skipped',
    };
    subjects['ask:outlook-sign-in']!.title =
      'Check the new sign-in email in Outlook, Gmail and Apple Mail, on the phone and on the Mac, in light and dark';
    subjects['ask:outlook-sign-in']!.fields!.due = '2026-12-01T16:00:00Z';
    subjects['ask:outlook-sign-in']!.fields!.options = [
      { id: 'ok', label: 'Everything looks right' },
      { id: 'off', label: 'Something’s off in one of them' },
      { id: 'later', label: 'I’ll check tomorrow morning' },
    ];
    subjects['pr:1357']!.title =
      'Editor top bar folds its actions into Tools below the 1181 px breakpoint, with the share menu kept in reach';
    subjects['pr:1357']!.fields!.reason =
      'Breakpoint short at 1181 px; the share button wraps under the title on iPad landscape';
    subjects['incident:prod-smoke'] = {
      kind: 'incident',
      id: 'prod-smoke',
      title: 'Production smoke: sign-in by email link failed once',
      state: 'open',
      since: '2026-12-01T10:41:00Z',
      fields: {
        severity: 'prod',
        summary:
          'One of 13 smoke checks failed after deploy 4j; the others passed.',
        detected: '2026-12-01T10:41:00Z',
        fix: [],
      },
    };
    // A long reason and the full settings it left, for the side card.
    subjects[OPERATIONS_SUBJECT] = {
      kind: 'ref',
      id: 'operating-settings',
      since: '2026-12-01T10:20:00Z',
      updated: '2026-12-01T10:20:00Z',
      fields: {
        reason:
          'Hold builder starts to two sessions while the red train is fixed, and keep both review gates on every change until main is green again',
        operator: 'lead:lead',
        new: {
          maxBuilderSessions: 2,
          startWaves: ['2a'],
          reviewPolicy: { default: ['G5', 'G6'], maxRounds: 2 },
          routingPolicy: { targetPct: { claude: 60, codex: 40 } },
        },
      },
    };
  }
  if (name === 'collector') return collector(fixture);
  if (name === 'live') return live(fixture);
  return fixture;
}

/**
 * The shape the live collector wrote on its first day (2026-12-01): the plan
 * seeded with no task done and no dates, no open PRs or trains, deploys with
 * no smoke result, staging on a build no gate has run on yet, and a log
 * mostly made of the plan's seeding and agents going idle and back.
 */
function collector(fixture: { state: FactoryState; log: string }) {
  const { state } = fixture;
  const subjects = state.subjects!;
  state.asks_open = [];
  for (const [key, subject] of Object.entries(subjects)) {
    if (['pr', 'train', 'ask', 'incident'].includes(subject.kind))
      delete subjects[key];
    if (subject.kind === 'deploy') delete subject.fields!.smoke;
    if (subject.kind === 'task') subject.state = 'next';
    if (subject.kind === 'wave') {
      subject.title = `Wave ${subject.id}`;
      subject.state = 'next';
      subject.fields = {
        tasks_total: subject.fields!.tasks_total,
        tasks_done: 0,
      };
    }
  }
  state.staging = {
    deploy: 'deploy:staging',
    sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
    at: '2026-12-01T10:40:00Z',
  };
  subjects['deploy:staging']!.fields!.build = state.staging.sha;
  subjects['deploy:staging']!.title = 'Staging runs 47196754';
  const noise: FactoryEvent[] = [];
  for (const task of Object.values(subjects).filter((s) => s.kind === 'task'))
    noise.push({
      v: 1,
      ts: '2026-12-01T10:02:00Z',
      by: 'collector:plan',
      op: 'set',
      subject: `task:${task.id}`,
      state: 'next',
      title: task.title,
    });
  for (const role of ['design', 'platform', 'rm', 'lead'])
    for (const value of ['idle', 'working'])
      noise.push({
        v: 1,
        ts: '2026-12-01T10:23:00Z',
        by: 'collector:paseo',
        op: 'set',
        subject: `agent:${role}`,
        state: value,
      });
  const real: FactoryEvent[] = [
    {
      v: 1,
      ts: '2026-12-01T09:41:00Z',
      by: 'collector:deploys',
      op: 'set',
      subject: 'deploy:4j',
      state: 'done',
      title: 'Deploy 4j: 209388c6',
    },
    {
      v: 1,
      ts: '2026-12-01T10:40:00Z',
      by: 'collector:actions',
      op: 'set',
      subject: 'deploy:staging',
      state: 'done',
      title: 'Staging runs 47196754',
    },
  ];
  // The real events come first, so a Log of the last 100 raw lines would
  // show none of them.
  const log =
    [...real, ...noise].map((e) => JSON.stringify(e)).join('\n') + '\n';
  state.log_offset = Buffer.byteLength(log);
  return { state, log };
}

/**
 * The state once Platform's data was live (2026-12-01 evening), as it looked
 * on the page: every train's `since` is the day the collector backfilled it
 * (its real time is `fields.landed_at`), ancient trains among them; main
 * names the trains production does not run; waves have a start but no target;
 * incidents repeat their title as their summary; and the gates on staging's
 * build never reached the gate.
 */
function live(fixture: { state: FactoryState; log: string }) {
  const { state } = fixture;
  const subjects = state.subjects!;
  const seeded = '2026-12-01T10:50:00Z';
  for (const subject of Object.values(subjects))
    if (subject.kind === 'train' && subject.state === 'landed') {
      subject.fields = { ...subject.fields, landed_at: subject.since };
      subject.since = seeded;
    }
  const train = (n: string, landedAt: string): [string, Subject] => [
    `train:${n}`,
    {
      kind: 'train',
      id: n,
      title: `Train ${n}`,
      state: 'landed',
      since: seeded,
      updated: seeded,
      fields: { members: [Number(n)], landed_at: landedAt },
    },
  ];
  // A busy day: the collector reported thirty-odd trains in the last 24 hours.
  for (let n = 0; n < 12; n++) {
    const [key, subject] = train(
      String(210 + n),
      new Date(
        Date.parse('2026-12-01T06:00:00Z') - (n + 1) * 25 * 60_000,
      ).toISOString(),
    );
    subjects[key] = subject;
  }
  for (const [key, subject] of [
    train('1', '2026-11-03T09:00:00Z'),
    train('2', '2026-11-03T10:00:00Z'),
    train('3', '2026-11-04T09:30:00Z'),
    train('225', '2026-12-01T06:40:00Z'),
    train('224', '2026-12-01T06:20:00Z'),
    train('223', '2026-12-01T06:00:00Z'),
  ])
    subjects[key] = subject;
  state.main = {
    sha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
    at: '2026-12-01T10:23:13Z',
    train: '231',
    unreleased: ['231', '228', '227', '226', '225', '224', '223'],
  };
  for (const [id, title, status, started] of [
    ['0', 'Wave 0: Program infrastructure', 'done', '2026-11-25T01:34:16Z'],
    ['2a', 'Wave 2a: Core and accounts', 'running', '2026-11-25T07:43:13Z'],
    [
      '2b',
      'Wave 2b: Sharing and search; Sync keep',
      'running',
      '2026-12-01T09:00:00Z',
    ],
  ] as const)
    subjects[`wave:${id}`] = {
      ...subjects[`wave:${id}`]!,
      title,
      state: status,
      fields: {
        tasks_total: subjects[`wave:${id}`]!.fields!.tasks_total,
        tasks_done: subjects[`wave:${id}`]!.fields!.tasks_done,
        started,
      },
    };
  for (const [slug, text, detected, resolved] of [
    [
      'ci-host-power-loss-1',
      'CI host lost power; journal ends 2026-11-30T23:53:12Z, boot 23:57Z',
      '2026-11-30T23:53:12Z',
      '2026-11-30T23:57:00Z',
    ],
    [
      'ci-host-power-loss-2',
      'CI host lost power again (issues 890 and 1322); back by 01:38Z',
      '2026-12-01T01:33:41Z',
      '2026-12-01T01:38:00Z',
    ],
  ] as const)
    subjects[`incident:${slug}`] = {
      kind: 'incident',
      id: slug,
      title: text,
      state: 'resolved',
      since: resolved,
      fields: {
        severity: 'ci',
        summary: text,
        detected,
        resolved_at: resolved,
      },
    };
  for (const [id, finished] of [
    ['46710179968', '2026-12-01T10:41:00Z'],
    ['46709922149', '2026-12-01T10:36:00Z'],
  ] as const)
    subjects[`gate:${id}`] = {
      kind: 'gate',
      id,
      title: 'Gate on efd055fa',
      state: 'failed',
      since: finished,
      sha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
      fields: { conclusion: 'failure', finished, confirmed: false },
    };
  delete subjects['gate:46628001'];
  subjects['smoke:production'] = {
    kind: 'smoke',
    id: 'production',
    state: 'passed',
    since: '2026-12-01T09:45:00Z',
    fields: {
      at: '2026-12-01T09:45:00Z',
      run: 46664991235,
      event: 'workflow_dispatch',
      conclusion: 'success',
    },
  };
  return fixture;
}

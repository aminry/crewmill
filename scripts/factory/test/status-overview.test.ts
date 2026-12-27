import { describe, expect, test } from 'vitest';
import { emptyState, type SubjectState } from '../fold.ts';
import { MAX_LINES, statusLines } from '../status.ts';
import { OPERATIONS_SUBJECT } from '../project-operations.ts';
import { NOW, HEAD, subject, world, input } from './status-fixture.ts';

describe('crewmill status', () => {
  test('reports host capacity and session placement', () => {
    const report = input();
    report.state.subjects['agent:lead']!.fields.host_slots = [
      { name: 'local', maxTurns: 1, free: 1 },
      { name: 'remote', maxTurns: 2, free: 1 },
    ];
    report.state.subjects['agent:lead']!.fields.session_details = [
      { id: 'one', status: 'idle' },
      { id: 'two', status: 'running', host: 'remote' },
    ];
    const lines = statusLines(report);
    expect(lines).toContain('Host local: 1/1 slots free');
    expect(lines).toContain('Host remote: 1/2 slots free');
    expect(lines).toContain('  lead one (idle) on local');
    expect(lines).toContain('  lead two (running) on remote');
  });
  test('answers each question in one short report', () => {
    const lines = statusLines(input());
    const text = lines.join('\n');
    expect(
      lines.find((line) => line.startsWith('Builder sessions:')),
    ).toContain('Host memory: 50.0% available');
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    expect(lines[0]).toBe(
      'Factory status at 2026-12-10T08:30Z: main 839c18e2, log folded 1 min ago; stale: paseo 30 min ago',
    );
    // Tasks in progress: live claims only, with their pull requests.
    expect(text).toContain('In progress: 1 claimed');
    expect(text).toContain(
      'issue 3069 platform:1a2b3c4d: Skip the late scheduled nightly -> #3500 approved',
    );
    expect(text).not.toContain('issue 1119');
    // Pull requests by where they stand, and the queue.
    expect(text).toContain(
      'Product pull requests open: 4 (1 review, 0 changes, 1 approved, 1 queued, 1 draft); queue drafts: 1',
    );
    expect(text).toContain('waiting for review: #3510 backend-a');
    expect(text).toContain('in the merge queue: #3511 design');
    // Landed in the last day only.
    expect(text).toContain(
      'Landed on main in the last 24 h: 1 (backend-b 1); latest #3474 at 06:58Z',
    );
    // Blocked or red.
    expect(text).toContain('#3500 platform: hold');
    expect(text).toContain('#3511 design: queue draft q3512 red (checks-web)');
    // This repository's pull requests, from the merge job.
    expect(text).toContain(
      'Factory repo pull requests: 1 open (merge job 5 min ago)',
    );
    expect(text).toContain('#80 at aaaaaaaa: not merged, G5 has not reviewed');
    // Incidents, asks and the watch.
    expect(text).toContain('Incidents: 1; open asks: 1; watch: 1 line(s)');
    expect(text).toContain('INCIDENT visual-shard4-oom mitigated (ci)');
    expect(text).not.toContain('incident old');
    expect(text).toContain('ask r2-allocation for owner 2 h ago');
    expect(text).toContain('ACTION builder-starved agent:frontend-a');
    // Sessions, capacity and cost.
    expect(text).toContain(
      'Sessions: working 1 (lead); idle 1 (platform); gone 1 (g5)',
    );
    expect(text).toContain(
      'Capacity: claude free, codex limited until 2026-12-10T10:00:00Z (seen x, session y)',
    );
    expect(text).toContain(
      'Weekly forecast at reset: claude 120%, codex unknown',
    );
    expect(text).toContain('codex/gpt-6.2-sol: backend-a, backend-b');
    expect(text).toContain('antigravity/gemini-4-neon: reviewer');
    expect(text).toContain('waiting for an account with room: backend-c');
    expect(text).toContain(
      'Cost today (UTC) so far: $32.51 by 07:55Z (8 snapshots); top: lead $29.01, platform $3.50; landed 7',
    );
  });

  test("lists the lead's review round grants after the review queue", () => {
    const grants = [
      'Review round grants:',
      `  G5 shop#1 at ${HEAD.slice(0, 12)}: granted by lead:1a2b3c4d 2026-12-10T08:00Z, open for the owner session`,
    ];
    const lines = statusLines(
      input({
        reviewSessions: 'G5 1/3 active, 1 queued; G6 0/3 active, 0 queued',
        reviewQueue: ['  G5 queue: 1. shop#1 (4 min, full)'],
        roundGrants: grants,
      }),
    );
    const at = lines.indexOf('  G5 queue: 1. shop#1 (4 min, full)');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 3)).toEqual(grants);
    expect(statusLines(input()).join('\n')).not.toContain('round grants');
  });

  test('shows the fork pull requests the contract runs hold, and nothing when none waits', () => {
    const line =
      "Contract runs: 3 fork pull requests held for G6 and the lead's release; 110 more past the 20 newest wait untracked";
    expect(statusLines({ ...input(), contractForks: line })).toContain(line);
    expect(
      statusLines({ ...input(), contractForks: null }).some((one) =>
        one.startsWith('Contract runs:'),
      ),
    ).toBe(false);
  });

  test('shows the wait for contract runs and the rerun count', () => {
    const line =
      'Contract runs: 2 waiting, longest queue:7 for 4 min; 1 starvation rerun';
    expect(statusLines({ ...input(), contractWait: line })).toContain(line);
  });

  test('lists the contract tests near their time limit under their header, at most eight, and nothing when none is', () => {
    const tests = Array.from(
      { length: 10 },
      (_, index) =>
        `Contract: project 1: scripts/factory/contract/hooks.test.ts > test ${index}: slowest 25 s, median 14 s of its 30 s limit (83%) in 20 of 20 runs`,
    );
    const head =
      'Contract tests near their time limit (slowest of the last 20 runs over 60%): 10';
    const text = statusLines({ ...input(), contractTimes: [head, ...tests] });
    const at = text.indexOf(head);
    expect(at).toBeGreaterThan(-1);
    expect(text.slice(at + 1, at + 9)).toEqual([
      ...tests.slice(0, 7).map((one) => `  ${one}`),
      '  ... and 3 more tests',
    ]);
    expect(
      statusLines({ ...input(), contractTimes: [] }).some((one) =>
        one.startsWith('Contract tests near'),
      ),
    ).toBe(false);
  });

  test('says plainly what it has not got', () => {
    const state = emptyState();
    const text = statusLines(
      input({
        state,
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      }),
    ).join('\n');
    expect(text).toContain('main ?, log folded never');
    expect(text).toContain('Blocked or red: none');
    expect(text).toContain(
      'Merge queue in the last 6 h: 0 landed, CI run counts unavailable',
    );
    expect(text).toContain(
      'Factory repo pull requests: the merge job has not run',
    );
    expect(text).toContain('Incidents: none; open asks: none; watch: clear');
    expect(text).toContain('Capacity: unknown');
    expect(text).toContain('Cost today (UTC): no snapshot yet today');
  });

  test('stays under the line limit however much there is', () => {
    const state = world();
    for (let n = 0; n < 200; n++) {
      const [key, one] = subject(
        `issue:${5000 + n}`,
        'open',
        { title: `Task ${n}` },
        { claimed_by: `platform:${n}`, claim_until: '2026-12-10T10:00:00Z' },
      );
      state.subjects[key] = one;
      const [prKey, pr] = subject(
        `pr:${6000 + n}`,
        'review',
        {},
        { draft: false, labels: ['hold'] },
      );
      state.subjects[prKey] = pr;
    }
    const lines = statusLines(
      input({
        state,
        watch: Array.from(
          { length: 50 },
          (_, n) => `ACTION x agent:${n} idle 1 1`,
        ),
      }),
    );
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    expect(lines.join('\n')).toContain('... and 193 more');
  });

  test('shortens its longest lists in their own place instead of cutting the end (issue 4842)', () => {
    const state = world();
    const add = (entries: [string, SubjectState][]) =>
      Object.assign(state.subjects, Object.fromEntries(entries));
    add(
      Array.from({ length: 20 }, (_, n) =>
        subject(
          `issue:${5000 + n}`,
          'open',
          { title: `Task ${n}` },
          {
            claimed_by: `platform:${n}`,
            claim_until: '2026-12-10T10:00:00Z',
          },
        ),
      ),
    );
    add(
      Array.from({ length: 7 }, (_, n) =>
        subject(`issue:${5100 + n}`, 'open', {}, { desk_handoff: 'waiting' }),
      ),
    );
    const said = Object.fromEntries(
      Array.from({ length: 8 }, (_, n) => [n, `#${n} at aaaaaaaa: not merged`]),
    );
    const watch = Array.from({ length: 9 }, (_, n) => `ACTION x agent:${n}`);
    const lines = statusLines(
      input({
        state,
        watch,
        factoryMerge: { last: '2026-12-10T08:25:00Z', said },
      }),
    );
    expect(lines).toHaveLength(MAX_LINES);
    expect(lines.at(-1)).toMatch(/^Cost today \(UTC\) so far: \$32\.51 /);
    // Every list still under its header, with what it left out counted there.
    const section = (header: string) => {
      const start = lines.findIndex((line) => line.startsWith(header));
      expect(start, header).toBeGreaterThanOrEqual(0);
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((line) => !line.startsWith('  '));
      return rest.slice(0, end);
    };
    for (const [header, total] of [
      ['In progress: 21 claimed', 21],
      ['Desk holds: 7', 7],
      ['Factory repo pull requests: 8 open', 8],
      ['Incidents: 1; open asks: 1; watch: 9 line(s)', 11],
    ] as const) {
      const shown = section(header);
      const more = /^ {2}\.\.\. and (\d+) more$/.exec(shown.at(-1)!);
      expect(
        more ? shown.length - 1 + Number(more[1]) : shown.length,
        header,
      ).toBe(total);
    }
    // The longest list is the one that gave up lines.
    expect(section('In progress: 21 claimed').at(-1)).toMatch(/and \d+ more$/);
    expect(section('In progress: 21 claimed').length).toBeLessThan(10);
    // A short list gives up nothing while a longer one can.
    expect(section('Blocked or red: 2')).toHaveLength(2);
  });

  test('shows every section when all of them are full at once (issue 4842)', () => {
    const state = world();
    const add = (entries: [string, SubjectState][]) =>
      Object.assign(state.subjects, Object.fromEntries(entries));
    const many = (make: (n: number) => [string, SubjectState]) =>
      add(Array.from({ length: 30 }, (_, n) => make(n)));
    const sha = { sha: HEAD };
    const approved = { draft: false, g5Head: HEAD, g5Verdict: 'APPROVE' };
    add([
      subject(
        OPERATIONS_SUBJECT,
        'open',
        {},
        { reason: 'more seats', operator: 'lead', changed: ['builderSeats'] },
      ),
    ]);
    state.subjects['agent:lead']!.fields.desk_limit = {
      session: '12345678',
      account: 'claude',
      until: '2026-12-10T13:30:00.000Z',
      observedAt: NOW.toISOString(),
    };
    many((n) =>
      subject(`issue:${100 + n}`, 'open', {}, { task_role: 'nobody' }),
    );
    many((n) =>
      subject(
        `issue:${200 + n}`,
        'open',
        {},
        { claimed_by: `platform:${n}`, claim_until: '2026-12-10T10:00:00Z' },
      ),
    );
    many((n) =>
      subject(`issue:${300 + n}`, 'open', {}, { task_role: 'backend' }),
    );
    many((n) =>
      subject(
        `pr:${1300 + n}`,
        'draft',
        {},
        {
          draft: true,
          refs: [`issue:${300 + n}`],
          branch: 'backend-b/x',
          owner: null,
        },
      ),
    );
    many((n) =>
      subject(
        `pr:${1400 + n}`,
        'draft',
        {},
        {
          draft: true,
          branch: 'backend-a/y',
          owner_marker_problem: 'invalid markers',
        },
      ),
    );
    many((n) =>
      subject(`pr:${1500 + n}`, 'review', sha, {
        ...approved,
        labels: ['hold'],
        headReviews: [
          {
            head: HEAD,
            reviewer: 'G5',
            word: 'APPROVE',
            at: '2026-12-10T08:00:00Z',
            id: n + 1,
          },
        ],
      }),
    );
    many((n) =>
      subject(`pr:${1600 + n}`, 'review', sha, {
        ...approved,
        g5Head: 'b'.repeat(40),
        reviewCarry: { head: HEAD, g5: 'b'.repeat(40) },
      }),
    );
    many((n) =>
      subject(`pr:${1700 + n}`, 'draft', sha, {
        ...approved,
        draft: true,
        reviewGuarded: true,
      }),
    );
    add([
      subject(
        'issue:400',
        'open',
        {},
        { bundle: true, bundle_total: 30, bundle_closed: 0 },
      ),
    ]);
    many((n) => subject(`issue:${500 + n}`, 'open', {}, { issue_parent: 400 }));
    many((n) =>
      subject(`issue:${600 + n}`, 'open', {}, { desk_handoff: 'waiting' }),
    );
    many((n) =>
      subject(
        `ask:late-${n}`,
        'open',
        { title: 'Late', since: '2026-12-01T00:00:00Z' },
        { for: 'owner' },
      ),
    );
    state.asks_open = Array.from({ length: 30 }, (_, n) => `ask:late-${n}`);
    const lines = statusLines(
      input({
        state,
        factoryReleaseBlock: {
          installed: HEAD,
          target: 'b'.repeat(40),
          conclusion: 'failure',
        },
        reviewSessions: 'G5 3 active, 4 queued; G6 3 active, 2 queued',
        reviewQueue: [
          '  G5 queue: 1. shop#1 (4 min)',
          '  G6 queue: 1. shop#2 (4 min)',
          '  Next review pass within a minute',
        ],
        taskCosts: [
          {
            issue: '1',
            slot: 'backend-a',
            provider: 'claude',
            model: 'm',
            cost: 1,
            elapsedMs: 1,
            at: NOW.toISOString(),
          },
        ],
        mainSafety: 'Full CI on main: run 1 running',
        watch: Array.from({ length: 30 }, (_, n) => `ACTION x agent:${n}`),
        capacity: [
          'accounts:',
          '  claude: free',
          'roles:',
          ...Array.from(
            { length: 30 },
            (_, n) => `  role-${n} would start on model-${n}: why`,
          ),
        ],
        factoryMerge: {
          said: Object.fromEntries(
            Array.from({ length: 30 }, (_, n) => [n, `#${n} not merged`]),
          ),
        },
      }),
    );
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    for (const header of [
      'Factory status at',
      'Builder sessions:',
      'Operating settings updated',
      'Factory app stays at',
      'Desk: ',
      'Review sessions:',
      '  G5 queue:',
      '  G6 queue:',
      '  Next review pass',
      'Tasks (last 7 days)',
      'Open bugs and flakes',
      'No seat can start:',
      'Builder PRs without an owner marker:',
      'Builder PRs with invalid owner markers:',
      'Unowned PR, claimable:',
      'In progress:',
      'Product pull requests open:',
      '  waiting for review:',
      '  approved, not queued:',
      '  in the merge queue:',
      '  drafts waiting for review:',
      '  queue drafts:',
      'Landed on main',
      '  Merge queue in the last 6 h:',
      'Full CI on main:',
      'Blocked or red:',
      'Factory repo pull requests:',
      'Bundles:',
      'Desk holds:',
      'Overdue owner decisions:',
      'Incidents:',
      'Sessions:',
      'Capacity:',
      'Cost today (UTC) so far:',
    ])
      expect(
        lines.some((line) => line.startsWith(header)),
        header,
      ).toBe(true);
    // A list with no header above it says what it left out.
    for (const what of [
      'review verdicts',
      'carried approvals',
      'model entries',
    ])
      expect(lines.join('\n')).toMatch(new RegExp(`\\d+( more)? ${what}`));
  });
});

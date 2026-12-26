import { describe, expect, test } from 'vitest';
import { emptyState } from '../fold.ts';
import { TASK_PROJECT } from '../project.ts';
import { statusLines } from '../status.ts';
import { HEAD, NOW, subject, input } from './status-fixture.ts';

test('status lists open bugs and flakes without a configured builder label', () => {
  const state = emptyState();
  state.subjects = Object.fromEntries([
    subject('issue:33', 'open', {}, { bug: true, task_role: 'frontend' }),
    subject('issue:31', 'open', {}, { flaky: true, task_role: 'alpha-site' }),
    subject('issue:32', 'closed', {}, { flaky: true }),
    subject('issue:30', 'open', {}, { bug: true }),
    subject('issue:34', 'open', {}, { wave: '2b' }),
  ]);
  expect(statusLines(input({ state }))).toContain(
    'Open bugs and flakes without a builder label: #30, #31',
  );
  expect(statusLines(input({ state: emptyState() }))).toContain(
    'Open bugs and flakes without a builder label: none',
  );
});

test('status lists an issue whose pull request no session owns as claimable, train-priority first (issue 4400)', () => {
  const state = emptyState();
  const open = (id: string, fields: Record<string, unknown> = {}) =>
    subject(
      `issue:${id}`,
      'open',
      { title: `Task ${id}` },
      {
        task_role: 'backend',
        ...fields,
      },
    );
  state.subjects = Object.fromEntries([
    open('4321', { train_priority: true }),
    open('4400'),
    open('4500'),
    subject(
      'pr:4334',
      'draft',
      {},
      {
        refs: ['issue:4321'],
        branch: 'backend-b/issue-4321-x',
        owner: null,
        owner_role: 'backend-b',
      },
    ),
    subject(
      'pr:4501',
      'review',
      {},
      {
        refs: ['issue:4500'],
        branch: 'platform/issue-4500-x',
        owner: null,
      },
    ),
    subject(
      'pr:4401',
      'draft',
      {},
      {
        refs: ['issue:4400'],
        branch: 'backend-a/issue-4400-x',
        owner: 'c67ae972-1111-2222-3333-444444444444',
      },
    ),
  ]);
  const lines = statusLines(input({ state }));
  const at = lines.indexOf('Unowned PR, claimable: 2');
  expect(at).toBeGreaterThan(-1);
  expect(lines[at + 1]).toContain('#4321: PR #4334');
  expect(lines[at + 1]).toContain('offered first');
  expect(lines[at + 2]).toContain('#4500: PR #4501');
  // An issue that waits for a prerequisite is not claimable yet.
  state.subjects['issue:4500']!.fields.waiting_for_issues = ['4000'];
  expect(statusLines(input({ state }))).toContain('Unowned PR, claimable: 1');
  // An owned pull request keeps its issue out of the list.
  expect(lines.join('\n')).not.toContain('#4400: PR');
  expect(statusLines(input({ state: emptyState() }))).toContain(
    'Unowned PR, claimable: none',
  );
});

describe('crewmill status', () => {
  test('reports the closed session holding a claim and when it closed', () => {
    const report = input();
    const agent = report.state.subjects['agent:platform']!;
    agent.state = 'gone';
    Object.assign(agent.fields, {
      agent: '1a2b3c4d-1234-4321-abcd-123456789012',
      status: 'closed',
      closed_since: '2026-12-10T08:12:00Z',
    });
    expect(statusLines(report).join('\n')).toContain(
      'platform:1a2b3c4d (closed, holding #3069 since 08:12Z)',
    );
    agent.fields.agent = 'aabbccdd-1234-4321-abcd-123456789012';
    expect(statusLines(report).join('\n')).not.toContain(
      'closed, holding #3069',
    );
  });

  test('lists closed sessions Paseo still lists past the grace, and the claim each holds (issue 4967)', () => {
    const report = input();
    const held = '1a2b3c4d-1234-4321-abcd-123456789012';
    const left = 'b1c94814-1234-4321-abcd-123456789012';
    const fresh = 'e3105919-1234-4321-abcd-123456789012';
    report.state.subjects['agent:platform']!.fields.closed_sessions = [
      { id: held, since: '2026-12-10T08:12:00Z' },
    ];
    const [key, second] = subject(
      'agent:platform-f-2',
      null,
      {},
      {
        closed_sessions: [
          { id: left, since: '2026-12-10T06:32:00Z' },
          // Inside the 15-minute grace: not listed yet.
          { id: fresh, since: '2026-12-10T08:16:00Z' },
        ],
      },
    );
    report.state.subjects[key] = second;
    const lines = statusLines(report);
    const at = lines.indexOf(
      'Closed sessions still unarchived after 15 minutes: 2',
    );
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 3)).toEqual([
      '  platform-f-2 b1c94814 closed 2 h ago (since 2026-12-10T06:32Z), holding no claim',
      '  platform 1a2b3c4d closed 18 min ago (since 2026-12-10T08:12Z), holding #3069',
    ]);
    expect(lines.join('\n')).not.toContain('e3105919');
    // A role known only by its closed sessions adds no state to Sessions.
    expect(lines.find((line) => line.startsWith('Sessions: '))).not.toContain(
      'platform-f-2',
    );
    second.fields.closed_sessions = null;
    report.state.subjects['agent:platform']!.fields.closed_sessions = null;
    expect(statusLines(report).join('\n')).not.toContain(
      'Closed sessions still unarchived',
    );
  });

  test("keeps a waiting builder's expired claim on the In progress line while its session and pull request are live (issue 4254)", () => {
    const report = input();
    const id = '86e357b4-1234-4321-abcd-123456789012';
    const [agentKey, agent] = subject(
      'agent:backend-b',
      'idle',
      {},
      { agent: id },
    );
    const [prKey, pull] = subject(
      'pr:3600',
      'draft',
      { sha: HEAD },
      {
        draft: true,
        refs: [],
        closes: [1119],
        owner: id,
        owner_role: 'backend-b',
        foreign_head: false,
      },
    );
    report.state.subjects[agentKey] = agent;
    report.state.subjects[prKey] = pull;
    const text = statusLines(report).join('\n');
    expect(text).toContain('In progress: 2 claimed');
    expect(text).toContain(
      'issue 1119 backend-b:86e357b4: An expired claim -> #3600 draft',
    );
    // The session closes: the claim frees the issue at its time.
    agent.state = 'gone';
    expect(statusLines(report).join('\n')).toContain('In progress: 1 claimed');
    agent.state = 'idle';
    // A pull request of another role names the issue: it holds nothing.
    pull.fields.owner = 'cccccccc-1234-4321-abcd-123456789012';
    pull.fields.owner_role = 'platform';
    expect(statusLines(report).join('\n')).toContain('In progress: 1 claimed');
  });
});

test('status names why each urgent issue no session works on has not started, and the binding session cap', () => {
  const state = emptyState();
  state.subjects = Object.fromEntries([
    // Claimable, whatever its wave, and its pull request has no owner.
    subject(
      'issue:4321',
      'open',
      { title: 'Task 4321' },
      { task_role: 'backend', train_priority: true, wave: 'unlisted' },
    ),
    subject(
      'pr:4334',
      'draft',
      {},
      {
        refs: ['issue:4321'],
        branch: 'backend-b/issue-4321-x',
        owner: null,
        owner_role: 'backend-b',
      },
    ),
    // Held back by a cause dispatch names.
    subject(
      'issue:4322',
      'open',
      { title: 'Task 4322' },
      { task_role: 'backend', main_red: true, waiting_for_issues: ['4000'] },
    ),
    // Not urgent: not listed.
    subject('issue:4323', 'open', {}, { task_role: 'backend' }),
  ]);
  const lines = statusLines(
    input({ state, sessionCaps: { project: 1 }, projectId: 'shop' }),
  );
  const at = lines.indexOf('Urgent issues no session works on: 2');
  expect(at).toBeGreaterThan(-1);
  expect(lines[at + 1]).toContain(
    '#4321: a builder seat can take it; it waits for a free start under the session caps, and adopts its open PR',
  );
  expect(lines[at + 2]).toContain('#4322: issue 4322 waits for #4000');
  expect(lines.join('\n')).toContain(
    `Session cap: this project's cap in the installation registry is 1 builder sessions, below its maxBuilderSessions ${TASK_PROJECT.maxBuilderSessions}, so at most 1 builders run at once; raise it with \`crewmill project cap shop ${TASK_PROJECT.maxBuilderSessions}\``,
  );
  expect(statusLines(input({ state: emptyState() }))).toContain(
    'Urgent issues no session works on: none',
  );
  const pull = state.subjects['pr:4334']!;
  pull.fields.owner = 'live-owner';
  expect(statusLines(input({ state })).join('\n')).toContain(lines[at + 1]);
  state.subjects['agent:backend-b'] = subject(
    'agent:backend-b',
    'gone',
    {},
    { agent: 'live-owner' },
  )[1];
  expect(statusLines(input({ state })).join('\n')).toContain(lines[at + 1]);
  const seat = state.subjects['agent:backend-b']!;
  seat.state = 'running';
  seat.fields.listed_sessions = ['live-owner'];
  expect(statusLines(input({ state })).join('\n')).not.toContain(
    '#4321: a builder seat can take it',
  );
  delete seat.fields.listed_sessions;
  const issue = state.subjects['issue:4321']!;
  issue.fields.task_role = 'unserved';
  const blocked = statusLines(input({ state }));
  expect(blocked).toContain('No seat can start: 1');
  expect(blocked.join('\n')).toContain('#4321: no seat can start it (above)');
  issue.fields.task_role = 'backend';
  // A standing lead request names the one slot that may start it.
  state.subjects['issue:4321']!.fields.adopt_request = {
    pr: 4334,
    slot: 'backend-c',
    at: NOW.toISOString(),
  };
  expect(statusLines(input({ state })).join('\n')).toContain(
    '#4321: a builder seat can take it; it waits for a free start under the session caps, and adopts its open PR; the lead asked backend-c to adopt PR #4334 until 10:30Z',
  );
});

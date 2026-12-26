// An issue's `Depends on:` lines were read only as `#N` (issue 362): a chain
// filed with `Depends on: issue N` lines read as no dependencies, so builders
// started tasks before their prerequisites landed, and nothing said so.
import { describe, expect, test } from 'vitest';
import { issueFacts } from '../collectors/backlog.ts';
import { unreadDependsOn } from '../claims.ts';
import { emptyState, type SubjectState } from '../fold.ts';
import {
  issueBodyDependencies,
  issueBodyDependencyLines,
} from '../task-store/index.ts';

describe('Depends on lines', () => {
  test('#N, issue N and issue #N name the same issues, alone or in a mixed list', () => {
    const hashes = issueBodyDependencies('Depends on: #12, #34');
    expect(hashes).toEqual(['12', '34']);
    expect(issueBodyDependencies('Depends on: issue 12, issue 34')).toEqual(
      hashes,
    );
    expect(issueBodyDependencies('Depends on: issue 12, #34')).toEqual(hashes);
    expect(issueBodyDependencies('Depends on: #12,issue #34')).toEqual(hashes);
    expect(issueBodyDependencies('depends on: Issue 12 , ISSUE 34 ')).toEqual(
      hashes,
    );
    // Several lines keep their stated order and name each issue once.
    expect(
      issueBodyDependencyLines(
        '## Goal\r\nDepends on: issue 34\r\nDepends on: #12, issue 34\r\n',
      ),
    ).toEqual({ ids: ['34', '12'], unread: [] });
  });

  test('a body without the line, or one that says none, names nothing and reports nothing', () => {
    for (const body of [
      null,
      undefined,
      '',
      '## Goal\nShip it.\n',
      'Depends on: none',
      // Prose that mentions the line, not a line of its own.
      '- `issueBodyDependencies` accepts `Depends on: #N` and `Depends on: issue N`',
      'This task Depends on: #12 in prose.',
    ])
      expect(issueBodyDependencyLines(body)).toEqual({ ids: [], unread: [] });
  });

  test('a line that looks like a Depends on line but names nothing read is reported, and names nothing', () => {
    const unread = [
      'Depends on: PR #456',
      'Depends on: #12, PR #456',
      'Depends on: #12 (the schema)',
      'Depends on: issue 12.',
      'Depends on: acme/other#12',
      'Depends on: #<N>',
      'Depends on:',
      '- Depends on: #12',
      '  Depends on: #12',
      '1. Depends on: #12',
      '> Depends on: #12',
      '**Depends on:** #12',
      '**Depends on**: issue 12',
    ];
    for (const line of unread)
      expect(issueBodyDependencyLines(`## Goal\n${line}\n`)).toEqual({
        ids: [],
        unread: [line.trim()],
      });
    // A read line beside an unread one still counts.
    expect(
      issueBodyDependencyLines('Depends on: issue 7\n- Depends on: issue 8'),
    ).toEqual({ ids: ['7'], unread: ['- Depends on: issue 8'] });
    // The author's text reaches the status report: escape sequences and
    // bidirectional overrides are escaped, not passed to the terminal.
    expect(
      issueBodyDependencyLines('Depends on: \u001b[2J#12 \u202eevil').unread,
    ).toEqual(['Depends on: \\u001b[2J#12 \\u202eevil']);
    // A long line is clipped, so a pasted paragraph stays one short line.
    const long = issueBodyDependencyLines(`Depends on: ${'x'.repeat(500)}`);
    expect(long.unread[0]).toHaveLength(120);
    expect(long.unread[0]!.endsWith('...')).toBe(true);
  });

  test('the backlog keeps the dependencies both forms name and the lines it cannot read', () => {
    const facts = (body: string, labels: string[] = ['role:platform']) =>
      issueFacts({
        number: 40,
        title: 'Work',
        labels: labels.map((name) => ({ name })),
        body,
      }).fields;
    expect(facts('Depends on: issue 12, #13')).toMatchObject({
      issue_dependencies: ['12', '13'],
      depends_on_unread: null,
    });
    expect(facts('Depends on: issue 12\n- Depends on: #13')).toMatchObject({
      issue_dependencies: ['12'],
      depends_on_unread: ['- Depends on: #13'],
    });
    expect(facts('')).toMatchObject({
      issue_dependencies: [],
      depends_on_unread: null,
    });
    // A plan task's dependencies are its plan's: its body's lines are not
    // read, and an unread one is not told to the lead either.
    const plan = issueFacts({
      number: 41,
      title: '2a-E1-01 Build cart totals',
      labels: ['type:task', 'role:backend', 'wave:2a'].map((name) => ({
        name,
      })),
      body: '| Depends on | 0-INF-03 |\nDepends on: issue 12\n- Depends on: #13\n',
    }).fields;
    expect(plan.plan_id).toBe('2a-E1-01');
    expect(plan).toMatchObject({
      issue_dependencies: [],
      depends_on_unread: null,
    });
    // At most three lines are kept.
    expect(
      facts(
        Array.from({ length: 5 }, (_, n) => `- Depends on: #${n + 1}`).join(
          '\n',
        ),
      ).depends_on_unread,
    ).toHaveLength(3);
  });

  test('only open backlog issues with an unread line are listed, by number', () => {
    const subject = (
      id: string,
      fields: Record<string, unknown>,
      state = 'open',
    ): SubjectState => ({
      kind: 'issue',
      id,
      title: `Work ${id}`,
      state,
      since: '2026-12-26T00:00:00Z',
      updated: '2026-12-26T00:00:00Z',
      sha: null,
      role: null,
      eta: null,
      eta_by: null,
      fields: { backlog: true, ...fields },
      links: [],
      notes: 0,
    });
    const state = emptyState();
    const subjects = [
      subject('9', { depends_on_unread: ['Depends on: PR #4'] }),
      subject('31', { depends_on_unread: ['- Depends on: #3', 7] }),
      subject('5', { depends_on_unread: null }),
      subject('6', { depends_on_unread: ['x'] }, 'closed'),
      subject('7', { depends_on_unread: ['x'], backlog: false }),
    ];
    state.subjects = Object.fromEntries(
      subjects.map((one) => [`issue:${one.id}`, one]),
    );
    expect(
      unreadDependsOn(state).map(({ issue, lines }) => [issue.id, lines]),
    ).toEqual([
      ['9', ['Depends on: PR #4']],
      ['31', ['- Depends on: #3']],
    ]);
  });
});

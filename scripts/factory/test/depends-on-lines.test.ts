// An issue's `Depends on:` lines were read only as `#N` (issue 362): a chain
// filed with `Depends on: issue N` lines read as no dependencies, so builders
// started tasks before their prerequisites landed, and nothing said so.
import { describe, expect, test } from 'vitest';
import {
  dependsOn,
  dependsOnTable,
  issueFacts,
} from '../collectors/backlog.ts';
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

  test('Markdown Depends on table rows extract issue numbers, plan IDs, mixed lists, placeholders, and unread cells', () => {
    const facts = (
      body: string,
      labels: string[] = ['role:platform'],
      title = 'Work',
    ) =>
      issueFacts({
        number: 50,
        title,
        labels: labels.map((name) => ({ name })),
        body,
      }).fields;

    // Issue references in table rows populate issue_dependencies.
    expect(
      facts('| Field | Value |\n| --- | --- |\n| Depends on | #123 |\n'),
    ).toMatchObject({
      depends_on: [],
      issue_dependencies: ['123'],
      depends_on_unread: null,
    });
    expect(facts('| Depends on | #123, issue 456, Issue #789 |')).toMatchObject(
      {
        depends_on: [],
        issue_dependencies: ['123', '456', '789'],
        depends_on_unread: null,
      },
    );
    expect(
      facts(
        '| **Depends on** | `#123`, `issue 456` |\r\nDepends on: #456, #999',
      ),
    ).toMatchObject({
      depends_on: [],
      issue_dependencies: ['123', '456', '999'],
      depends_on_unread: null,
    });
    expect(facts('| Depends on | `#123, #124` |')).toMatchObject({
      depends_on: [],
      issue_dependencies: ['123', '124'],
      depends_on_unread: null,
    });
    expect(facts('| **Depends on**: | #123 |')).toMatchObject({
      depends_on: [],
      issue_dependencies: ['123'],
      depends_on_unread: null,
    });
    expect(facts('| __Depends on__: | issue 456 |')).toMatchObject({
      depends_on: [],
      issue_dependencies: ['456'],
      depends_on_unread: null,
    });

    // Mixed plan IDs and issue numbers populate both depends_on and issue_dependencies on type:task issues.
    expect(
      facts(
        '| Depends on | 0-INF-03, #123, issue 456, 2a-E1-04 |',
        ['type:task', 'role:backend', 'wave:2a'],
        '2a-E1-05 Follow-up task',
      ),
    ).toMatchObject({
      plan_id: '2a-E1-05',
      depends_on: ['0-INF-03', '2a-E1-04'],
      issue_dependencies: ['123', '456'],
      depends_on_unread: null,
    });
    expect(dependsOn('| Depends on | 0-INF-03, #123, 2a-E1-04 |')).toEqual([
      '0-INF-03',
      '2a-E1-04',
    ]);

    // Existing plan-ID-only rows keep working unchanged.
    expect(
      facts(
        '| Depends on | 0-INF-03, 2b-E3-10 |',
        ['type:task', 'role:backend', 'wave:2b'],
        '2b-E3-11 Task',
      ),
    ).toMatchObject({
      depends_on: ['0-INF-03', '2b-E3-10'],
      issue_dependencies: [],
      depends_on_unread: null,
    });

    // Explicit none / empty placeholders are ignored without emitting unread warnings.
    for (const placeholder of [
      '',
      '   ',
      'none',
      'None',
      'NONE',
      '`none`',
      '-',
      '--',
      '\u2013',
      '\u2014',
      'n/a',
      'N/A',
    ]) {
      expect(facts(`| Depends on | ${placeholder} |`)).toMatchObject({
        depends_on: [],
        issue_dependencies: [],
        depends_on_unread: null,
      });
    }

    // Unrecognized non-empty table cells record the row in depends_on_unread.
    for (const bad of [
      '| Depends on | waiting on auth migration |',
      '| Depends on | PR #456 |',
      '| Depends on | #123, PR #456 |',
      '| Depends on | acme/other#123 |',
      '| Depends on | 123 |',
      '| Depends on | #0 |',
      '| Depends on | #123 (the schema) |',
    ]) {
      expect(facts(bad)).toMatchObject({
        depends_on: [],
        issue_dependencies: [],
        depends_on_unread: [bad],
      });
    }

    // A plan ID on a non-type:task issue is not read by dispatch, so it warns.
    expect(facts('| Depends on | 0-INF-03 |', ['role:platform'])).toMatchObject(
      {
        depends_on: [],
        issue_dependencies: [],
        depends_on_unread: ['| Depends on | 0-INF-03 |'],
      },
    );

    // Mixed plan-ID rows with any unrecognized or annotated token warn instead of silently dropping entries.
    for (const partial of [
      '| Depends on | 0-INF-03, #123, PR #456 |',
      '| Depends on | 0-INF-03, #123 (the schema) |',
      '| Depends on | 0-INF-03 #123 |',
      '| Depends on | 0-INF-03, waiting on auth migration |',
    ]) {
      expect(
        facts(partial, ['type:task', 'role:backend', 'wave:2a'], '2a-E1-06'),
      ).toMatchObject({
        plan_id: '2a-E1-06',
        depends_on: ['0-INF-03'],
        issue_dependencies: [],
        depends_on_unread: [partial],
      });
    }

    // Unread table rows on plan-task issues also surface so dispatch does not silently ignore them.
    expect(
      facts(
        '| Depends on | schema rollout |',
        ['type:task', 'role:backend', 'wave:2a'],
        '2a-E1-06 Plan task',
      ),
    ).toMatchObject({
      plan_id: '2a-E1-06',
      depends_on: [],
      issue_dependencies: [],
      depends_on_unread: ['| Depends on | schema rollout |'],
    });

    // Terminal escapes and long unread rows are sanitized and clipped.
    expect(
      dependsOnTable('| Depends on | \u001b[2Jbad \u202eevil |').unread,
    ).toEqual(['| Depends on | \\u001b[2Jbad \\u202eevil |']);
    const clipped = dependsOnTable(`| Depends on | ${'x'.repeat(500)} |`);
    expect(clipped.unread[0]).toHaveLength(120);
    expect(clipped.unread[0]!.endsWith('...')).toBe(true);
  });
});

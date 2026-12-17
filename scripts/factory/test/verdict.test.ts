import { expect, test } from 'vitest';
import { PRODUCT_REPO } from '../project.ts';
import {
  BOUND_OWNER,
  DETAILS,
  HEAD,
  ID,
  NUMBER,
  OLD,
  setup,
} from './verdict-fixture.ts';
import { reviewFacts } from '../review-facts.ts';
import { FACTORY } from '../project.ts';

test.each(['APPROVE', 'CHANGES', 'WITHDRAWN'])(
  'G5 %s round-trips through both review parsers',
  (word) => {
    const t = setup({ repo: FACTORY.repo });
    expect(t.verdict(word, '--head', HEAD)).toBe(0);
    expect(t.comments).toEqual([
      `### G5 review of #${NUMBER} at ${HEAD}\n\n**${word}**\n\n${DETAILS}`,
    ]);
    expect(
      reviewFacts(
        NUMBER,
        t.comments.map((body) => ({ body })),
      ),
    ).toEqual({
      g5Head: HEAD,
      g5Verdict: word,
      g5Text: word,
    });
    expect(t.factoryVerdict('G5')).toEqual({
      head: HEAD,
      word,
      approves: word === 'APPROVE',
    });
    expect(t.calls.slice(-5)).toEqual([
      ['out', `${t.url} (comment ID ${ID})`],
      ['gh', 'api', `repos/${FACTORY.repo}/pulls/${NUMBER}`],
      ['paseo', 'ls', '--json', '--background'],
      [
        'paseo',
        'send',
        BOUND_OWNER,
        `G5 ${word} for ${FACTORY.repo}#${NUMBER} at ${HEAD}: ${t.url}`,
        '--behavior',
        'steer',
        '--no-wait',
      ],
      [
        'out',
        'sent to platform (session-): delivered now, the session was not in a turn',
      ],
    ]);
  },
);

test.each(['CHANGES', 'WITHDRAWN'])(
  'the latest factory G6 %s supersedes approval',
  (word) => {
    const t = setup({ repo: FACTORY.repo, role: 'g6' });
    expect(t.verdict('APPROVE')).toBe(0);
    expect(t.comments[0]).toMatch(`g6-approved ${HEAD}\n`);
    expect(t.factoryVerdict('G6')).toEqual({
      head: HEAD,
      word: 'APPROVE',
      approves: true,
    });
    expect(t.verdict(word)).toBe(0);
    expect(t.factoryVerdict('G6')).toEqual({
      head: HEAD,
      word,
      approves: false,
    });
    expect(t.labels).toEqual([]);
  },
);

test('a stale head or a closed pull request cannot cause a write or a notice', () => {
  const stale = setup({ role: 'g6', hasLabel: true });
  expect(stale.verdict('WITHDRAWN', '--head', OLD)).toBe(1);
  expect(stale.err[0]).toContain(`head moved from ${OLD} to ${HEAD}`);
  expect(stale.calls).toEqual([
    ['gh', 'api', `repos/${PRODUCT_REPO}/pulls/${NUMBER}`],
  ]);
  expect(stale.labels).toEqual(['g6-approved']);
  const closed = setup({ state: 'closed' });
  expect(closed.verdict('APPROVE')).toBe(1);
  expect(closed.calls).toEqual(stale.calls);
});

test.each(['session-lead', 'session-g5'])(
  'a PR naming %s as owner does not wake that session',
  (owner) => {
    const t = setup({ owner });
    expect(t.verdict('APPROVE')).toBe(1);
    expect(t.calls).toContainEqual(['out', `${t.url} (comment ID ${ID})`]);
    expect(t.calls.filter(([tool]) => tool === 'paseo')).toEqual([]);
  },
);

test.each([
  ['moved', { head: OLD }, `the head moved from ${HEAD} to ${OLD}`],
  [
    'closed',
    { state: 'closed' },
    `no longer open (verdict head ${HEAD}, current head ${HEAD})`,
  ],
] as const)(
  'a pull request that %s during the post receives no label or notice',
  (_change, afterPost, error) => {
    const t = setup({ role: 'g6', afterPost });
    expect(t.verdict('APPROVE', '--head', HEAD)).toBe(1);
    expect(t.comments).toHaveLength(1);
    expect(t.err.at(-1)).toContain(error);
    expect(t.calls.slice(-2)).toEqual([
      ['out', `${t.url} (comment ID ${ID})`],
      ['gh', 'api', `repos/${PRODUCT_REPO}/pulls/${NUMBER}`],
    ]);
    expect(t.labels).toEqual([]);
  },
);

test('G6 withdrawal removes an approval label added during the post', () => {
  const t = setup({ role: 'g6', afterPost: { hasLabel: true } });
  expect(t.verdict('WITHDRAWN')).toBe(0);
  expect(t.labels).toEqual([]);
});

test('an unsupported repository, malformed head or different seat cannot post', () => {
  const otherRepo = setup({ repo: 'elsewhere/repo' });
  expect(otherRepo.verdict('APPROVE')).toBe(2);
  expect(otherRepo.calls).toEqual([]);
  const nonReviewer = setup({ actor: BOUND_OWNER, role: 'g6' });
  expect(nonReviewer.verdict('APPROVE')).toBe(1);
  expect(nonReviewer.verdict('APPROVE', '--head', HEAD.slice(0, 8))).toBe(2);
  expect(nonReviewer.calls).toEqual([]);
});

test.each(['failed', 'invalid', 'wrong-login'] as const)(
  'a %s post cannot cause a label write or notice',
  (comment) => {
    const t = setup({ role: 'g6', comment });
    expect(t.verdict('APPROVE')).toBe(1);
    expect(t.labels).toEqual([]);
    expect(t.calls.filter(([tool]) => tool === 'paseo')).toEqual([]);
    if (comment !== 'wrong-login')
      expect(t.calls.filter(([tool]) => tool === 'out')).toEqual([]);
  },
);

test('a posted comment remains discoverable when the label or the notification fails', () => {
  const cases = [
    [setup({ role: 'g6', labelFails: true }), 'APPROVE'],
    [setup({ role: 'g6', hasLabel: true, labelFails: true }), 'WITHDRAWN'],
    [setup({ sendFails: true }), 'APPROVE'],
    [setup({ owner: 'retired-session' }), 'APPROVE'],
  ] as const;
  for (const [t, word] of cases) {
    expect(t.verdict(word)).toBe(1);
    expect(t.comments).toHaveLength(1);
    expect(t.calls).toContainEqual(['out', `${t.url} (comment ID ${ID})`]);
    expect(t.err.at(-1)).toContain('comment posted, but');
  }
});

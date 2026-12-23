import { expect, test } from 'vitest';
import { closesPartial, partialIssues } from '../closing-keywords.ts';

test('a Part-of issue GitHub would close is found, and a Fixes one is not', () => {
  // An interface pull request's body, abridged.
  const body = [
    'Part of #1685',
    'No-task: Interface-first contract PR for #1685; full implementation PR will close #1685.',
    'Refs: issue 7001',
    '- Refs: other/repo#7002',
    '- Refs: #7005',
    'Fixes: #7003',
    'Part of #7003',
    'Closes #7004 in prose only.',
  ].join('\n');
  expect([...partialIssues(body)].sort()).toEqual([1685, 7001, 7005]);
  expect(closesPartial(body, [7004, 1685, 7003, 1685])).toEqual([1685]);
  expect(closesPartial(body, [])).toEqual([]);
  expect(closesPartial(body, undefined)).toEqual([]);
  expect(closesPartial(null, [1685])).toEqual([]);
});

test("comments, code and quotes are not declarations, and another repository's issue is not this one", () => {
  const body = [
    '<!-- Part of #8001 -->',
    '```',
    'Part of #8002',
    '```',
    '> Part of #8003',
    '',
    'Part of other/repo#8004',
    'Part of #8005',
  ].join('\n');
  expect([...partialIssues(body)]).toEqual([8005]);
  expect(closesPartial(body, [8001, 8002, 8003, 8004, 8005])).toEqual([8005]);
});

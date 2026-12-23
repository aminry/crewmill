import { expect, test } from 'vitest';
import { hasParent, isOwnBuilderAgent } from '../session-caps.ts';

const builder = (labels: Record<string, string>) =>
  isOwnBuilderAgent(
    { id: 'a', status: 'idle', labels } as Parameters<
      typeof isOwnBuilderAgent
    >[0],
    'team-a',
    (role) => role === 'backend-a',
  );

test('an empty parent label is no parent, because Paseo cannot remove a label', () => {
  expect(hasParent(undefined)).toBe(false);
  expect(hasParent({})).toBe(false);
  expect(hasParent({ 'paseo.parent-agent-id': '' })).toBe(false);
  expect(hasParent({ 'paseo.parent-agent-id': 'b1b75648' })).toBe(true);
});

test('a builder whose parent label was cleared to empty counts as a top-level builder', () => {
  const labels = { team: 'team-a', role: 'backend-a' };
  expect(builder(labels)).toBe(true);
  expect(builder({ ...labels, 'paseo.parent-agent-id': '' })).toBe(true);
  expect(builder({ ...labels, 'paseo.parent-agent-id': 'b1b75648' })).toBe(
    false,
  );
});

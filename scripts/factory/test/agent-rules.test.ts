import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

// Every session loads the root AGENTS.md (Claude Code through CLAUDE.md's
// import), so its size is paid on every start and after every compaction.
// The cap keeps detail behind the pointers in its "Read next" section.
const read = (name: string) =>
  readFileSync(new URL(`../../../${name}`, import.meta.url), 'utf8');

test('AGENTS.md stays within its size cap, with hard limits first', () => {
  const rules = read('AGENTS.md');
  const lines = rules.split('\n');
  if (lines.at(-1) === '') lines.pop();
  expect(lines.length).toBeLessThanOrEqual(100);
  expect(Buffer.byteLength(rules)).toBeLessThanOrEqual(12_000);
  expect(rules.match(/^## .*/gm)?.[0]).toBe('## Hard limits');
  expect(rules).not.toContain('\u2014');
});

test('CLAUDE.md only imports AGENTS.md', () => {
  // Rules written into CLAUDE.md would reach Claude Code sessions only.
  expect(read('CLAUDE.md')).toBe('@AGENTS.md\n');
});

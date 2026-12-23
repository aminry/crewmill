import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

const hook = fileURLToPath(
  new URL('../hooks/compact-reorient.sh', import.meta.url),
);

test('reorients an enabled G5 seat on checkout rules and its standing handover', () => {
  const root = testTempDir('compact-reorient-');
  const cwd = join(root, 'checkout');
  const factory = join(root, 'factory');
  const program = join(root, 'legacy-program');
  const handover = join(factory, 'handover', 'g5-reviewer-2.md');
  mkdirSync(cwd);
  mkdirSync(join(factory, 'handover'), { recursive: true });
  mkdirSync(join(program, 'handover'), { recursive: true });
  writeFileSync(join(factory, 'autocompact-roles'), 'reviewer\n');
  writeFileSync(handover, 'Current work\n## History\n');
  const run = (role: string) =>
    execFileSync('sh', [hook], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        PASEO_AGENT_ID: '',
        FACTORY_AGENT_ROLE: role,
        FACTORY_HOME: factory,
        FACTORY_PROGRAM_DIR: program,
      },
    });
  const output = run('reviewer');
  expect(output).toContain(
    '1. Read AGENTS.md at the root of your checkout, then docs/agents/README.md.',
  );
  // The project names its rules file; the hook names no heading in it, so a
  // project can restructure its rules without stranding compacted seats.
  expect(output).not.toContain('section of');
  expect(output).toContain(`Read ${handover} down to its '## History' line.`);
  expect(output).toContain('docs/notes/README.md');
  expect(output).not.toContain('how-we-work.md');
  expect(output).not.toContain('/memory/');
  expect(output).not.toContain(program);
  expect(run('platform')).toBe('');
  expect(readFileSync(join(factory, 'autocompact.log'), 'utf8')).toMatch(
    /^\S+ reviewer compacted\n$/,
  );
  const builderHandover = join(program, 'handover', 'platform.md');
  writeFileSync(join(factory, 'autocompact-roles'), 'reviewer\nplatform\n');
  writeFileSync(builderHandover, 'Current task\n## History\n');
  expect(run('platform')).toContain(
    `Read ${builderHandover} down to its '## History' line.`,
  );
});

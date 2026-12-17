import { expect, test } from 'vitest';
import type { Runner } from '../runner.ts';
import { sessionWork } from '../session-work.ts';

const AGENT = 'f0000000-0000-4000-8000-000000000001';

/** A process list in which one process, under a session of AGENT, runs `command`. */
function processes(command: string): Runner {
  const rows = [
    [100, 1, '/bin/sh runner'],
    [200, 100, command],
  ] as const;
  return (_command, args) => ({
    code: 0,
    stderr: '',
    stdout: args.includes('-axEww')
      ? rows
          .map(
            ([pid, , text]) =>
              `${pid} ${text} PATH=/bin PASEO_AGENT_ID=${AGENT}`,
          )
          .join('\n')
      : rows
          .map(([pid, parent, text]) => `${pid} ${parent} ${text}`)
          .join('\n'),
  });
}

test.each([
  'node crewmill factory-merge --write',
  'node factory landed',
  'node /opt/app/scripts/factory/factory.ts release',
])('counts "%s" as a landing or deploy', (command) => {
  expect(sessionWork(processes(command), AGENT, 100)).toEqual({
    pid: 200,
    what: 'a landing or deploy',
  });
});

test('does not count a read-only command of the same program', () => {
  expect(sessionWork(processes('node crewmill status'), AGENT, 100)).toBeNull();
});

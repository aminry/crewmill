import { expect, test } from 'vitest';
import type { Runner } from '../runner.ts';
import { sessionWork } from '../session-work.ts';

const AGENT = 'f0000000-0000-4000-8000-000000000001';

/** A process list in which one process, under a session of AGENT, runs `command`. */
function processes(command: string, variable = 'PASEO_AGENT_ID'): Runner {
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
            ([pid, , text]) => `${pid} ${text} PATH=/bin ${variable}=${AGENT}`,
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

test('finds the work of a standalone runtime session by its CREWMILL_SESSION_ID', () => {
  expect(
    sessionWork(
      processes('node node_modules/.bin/vitest run', 'CREWMILL_SESSION_ID'),
      AGENT,
      100,
    ),
  ).toEqual({ pid: 200, what: 'a Vitest run' });
  expect(
    sessionWork(
      processes('node node_modules/.bin/vitest run', 'CREWMILL_RUNTIME'),
      AGENT,
      100,
    ),
  ).toBeNull();
});

test('Linux reads the nearest owner from NUL-delimited proc entries', () => {
  const run = processes('vitest run');
  const env = (pid: number) =>
    pid === 100 ? `PATH=/bin\0PASEO_AGENT_ID=${AGENT}\0` : 'PATH=/bin\0';
  expect(
    sessionWork(run, AGENT, 100, (pid) =>
      env(pid).replace('PASEO_AGENT_ID', 'CREWMILL_SESSION_ID'),
    ),
  ).toMatchObject({ pid: 200 });
  expect(sessionWork(run, AGENT, 100, env)).toEqual({
    pid: 200,
    what: 'a Vitest run',
  });
  expect(
    sessionWork(run, AGENT, 100, () => {
      throw Error('gone');
    }),
  ).toBe('unread');
});

import { test, expect } from 'vitest';
import { repairAllowed } from '../runner-repair.ts';

const home = '/scratch/runner';
const idle =
  'LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\n';
const processes = process.pid + ' R node repair-check\n222 S provider\n';
function allowed(
  status: string | undefined = idle,
  table: string | undefined = processes,
  vars = 'PATH=/usr/bin',
) {
  return repairAllowed(
    home,
    'default',
    'linux',
    (cmd, args) => {
      if (cmd === 'systemctl') {
        expect(args).toContain('crewmill.runner.default.service');
        return status;
      }
      return table;
    },
    (pid) => (pid === process.pid ? 'PATH=/usr/bin' : vars),
  );
}
test('a stopped user manager job and readable, idle account permit repair', () => {
  expect(allowed()).toBe(true);
  expect(allowed(idle.replace('loaded', 'not-found'))).toBe(true);
  expect(
    allowed(idle.replace('inactive', 'failed').replace('dead', 'failed')),
  ).toBe(true);
});
test('refuse every inconclusive manager query and a daemon that returns during the scan', () => {
  for (const state of [
    '',
    'unreadable',
    idle.replace('dead', 'start'),
    idle.replace('MainPID=0', 'MainPID=55'),
    idle.replace('inactive', 'active'),
  ])
    expect(allowed(state)).toBe(false);
  let reads = 0;
  expect(
    repairAllowed(
      home,
      'default',
      'linux',
      (cmd) => (cmd === 'ps' ? processes : reads++ === 0 ? idle : undefined),
      () => 'PATH=/bin',
    ),
  ).toBe(false);
});
test('silent daemon plus a live CLI or unreadable process never permits an operator handoff', () => {
  for (const vars of [
    'CREWMILL_RELAY_SOCKET=' + home + '/relay.sock',
    'CREWMILL_SESSION_ID=worker',
    '',
  ])
    expect(allowed(idle, processes, vars)).toBe(false);
  expect(
    allowed(
      idle,
      processes + '333 S provider ' + home + '/sessions/work/turns/1/output\n',
    ),
  ).toBe(false);
  expect(allowed(idle, '')).toBe(false);
  expect(allowed(idle, '123 S only-other\n')).toBe(false);
  expect(
    repairAllowed(
      home,
      'default',
      'linux',
      (cmd) => (cmd === 'ps' ? processes : idle),
      () => {
        throw Error('unreadable environment');
      },
    ),
  ).toBe(false);
});
test('launchctl needs a readable domain and no PID, and macOS needs every environment', () => {
  const list = 'PID Status Label\n- 0 crewmill.runner.default\n';
  const check = (status: string, env: string | undefined) =>
    repairAllowed(home, 'default', 'darwin', (cmd, args) =>
      cmd === 'launchctl' ? status : args.includes('-E') ? env : processes,
    );
  const shown =
    process.pid +
    ' R node repair-check PATH=/usr/bin\n222 S provider PATH=/usr/bin\n';
  expect(check(list, shown)).toBe(true);
  expect(check(list.replace('- 0', '50 0'), shown)).toBe(false);
  expect(check('', shown)).toBe(false);
  expect(check(list, undefined)).toBe(false);
  expect(check(list, shown.trimEnd() + ' CREWMILL_SESSION_ID=turn')).toBe(
    false,
  );
});

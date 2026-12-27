import { test, expect } from 'vitest';
import {
  mkdirSync,
  writeFileSync,
  realpathSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { repairRefusal } from '../runner-repair.ts';

const idle =
  'LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\n';
const userJobs = 'PID Status Label\n- 0 crewmill.runner.default\n';
const table = process.pid + ' ' + process.pid + ' node repair-check\n';
function scratch() {
  const home = realpathSync(testTempDir('recover-'));
  const folder = join(home, 'sessions', 'agent');
  const turn = join(folder, 'turns', '5');
  mkdirSync(turn, { recursive: true });
  writeFileSync(join(folder, 'last'), '5');
  const file = join(turn, 'pid');
  writeFileSync(file, '-1');
  const proof = (
    status = idle,
    rows: string | undefined = table,
    alive: (pid: number) => boolean = () => false,
    platform: NodeJS.Platform = 'linux',
  ) => {
    return repairRefusal(
      home,
      'default',
      platform,
      (cmd, args) => {
        if (cmd === 'systemctl') {
          expect(args).toContain('crewmill.runner.default.service');
          return status;
        }
        if (cmd === 'launchctl') return status;
        expect(cmd).toBe('ps');
        expect(args).not.toContain('-E');
        return rows;
      },
      alive,
    );
  };
  return { home, folder, turn, file, proof };
}
test('two matching stopped readings and no active recorded turn permit operator repair', () => {
  const { proof } = scratch();
  expect(proof()).toBeNull();
  expect(proof(idle.replace('loaded', 'not-found'))).toBeNull();
  expect(
    proof(idle.replace('inactive', 'failed').replace('dead', 'failed')),
  ).toBeNull();
  expect(proof(userJobs, table, undefined, 'darwin')).toBeNull();
  expect(
    proof('PID Status Label\n- 0 other\n', table, undefined, 'darwin'),
  ).toBeNull();
});
test('unreadable manager or process data and changed job state all refuse', () => {
  const { proof, home } = scratch();
  for (const status of [
    '',
    'error',
    idle.replace('MainPID=0', 'MainPID=800'),
    idle.replace('inactive', 'active'),
    idle.replace('dead', 'starting'),
  ])
    expect(proof(status)).toBe('scheduler');
  expect(
    proof(userJobs.replace('- 0', '222 0'), table, undefined, 'darwin'),
  ).toBe('scheduler');
  for (const ps of ['', 'truncated', '333 333 only-other\n'])
    expect(proof(idle, ps)).toBe('scan');
  for (const end of [
    undefined,
    idle.replace('loaded', 'not-found'),
    idle.replace('inactive', 'active'),
  ]) {
    let calls = 0;
    expect(
      repairRefusal(home, 'default', 'linux', (cmd) =>
        cmd === 'ps' ? table : calls++ === 0 ? idle : end,
      ),
    ).toBe('scheduler');
    expect(calls).toBe(2);
  }
});
test('an unreadable sshd environment beside idle Linux runner records does not participate', () => {
  const { proof } = scratch();
  const rows = table + '222 222 sshd: runner@notty\n333 333 inaccessible\n';
  expect(
    proof(idle, rows, () => {
      throw Error('no unrelated PID should be opened');
    }),
  ).toBeNull();
});
test('one macOS command snapshot accommodates the disappearing ps row and a desktop job without an environment', () => {
  const { home } = scratch();
  let snapshots = 0;
  expect(
    repairRefusal(home, 'default', 'darwin', (cmd, args) => {
      if (cmd === 'launchctl') return userJobs;
      expect(args).not.toContain('-E');
      return (
        table +
        '222 222 protected system process\n' +
        (++snapshots === 1 ? '333 333 ps -A\n' : '')
      );
    }),
  ).toBeNull();
  expect(snapshots).toBe(1);
});
test('a recorded provider, possible reused PID, surviving process group or unreadable owner prevents replacement and names the pid', () => {
  const { file, proof } = scratch();
  writeFileSync(file, '222');
  for (const live of [222, -222])
    expect(proof(idle, table, (pid) => pid === live)).toBe('pid 222');
  expect(
    proof(idle, table, () => {
      throw Error('unreadable PID');
    }),
  ).toBe('pid 222');
  expect(proof(idle, table, () => false)).toBeNull();
});
test('a leader missing from the otherwise readable record still protects its installation alone', () => {
  const { home, proof } = scratch();
  const other =
    table + '456 456 cli ' + home + '-other/sessions/empty/turns/2/status\n';
  expect(proof(idle, other)).toBeNull();
  const orphan =
    '789 789 provider ' + join(home, 'sessions', 'orphan/turns/3/out') + '\n';
  expect(proof(idle, other + orphan)).toBe('pid 789');
  expect(proof(userJobs, other + orphan, undefined, 'darwin')).toBe('pid 789');
});
test('a physical leader under a linked home stops the repair that used the alias', () => {
  const { home } = scratch();
  const parent = realpathSync(testTempDir('linked-home-'));
  const alias = join(parent, 'runner');
  symlinkSync(home, alias);
  expect(
    repairRefusal(alias, 'default', 'darwin', (cmd) =>
      cmd === 'launchctl'
        ? userJobs
        : table +
          '456 456 cli ' +
          join(home, 'sessions', 'lost', 'turns', '1', 'log') +
          '\n',
    ),
  ).toBe('pid 456');
});
test('pending counts even when last has exited, and missing, ambiguous, linked or corrupt records have their own refusal', () => {
  const { file, folder, proof } = scratch();
  const next = join(folder, 'turns', '6');
  mkdirSync(next);
  writeFileSync(join(folder, 'pending'), '6');
  expect(proof()).toBe('records');
  const pid = join(next, 'pid');
  for (const unknown of ['0', '', 'not a number', '-2', '1.5', '7\n']) {
    writeFileSync(pid, unknown);
    expect(proof()).toBe('records');
  }
  writeFileSync(pid, '456');
  expect(proof(idle, table, (n) => n === 456)).toBe('pid 456');
  writeFileSync(pid, '-1');
  expect(proof()).toBeNull();
  rmSync(file);
  expect(proof()).toBe('records');
  symlinkSync(pid, file);
  expect(proof()).toBe('records');
});

test('a missing session tree or unreadable last record names the recovery evidence to check', () => {
  const { folder, proof, home } = scratch();
  writeFileSync(join(folder, 'last'), 'no turn');
  expect(proof()).toBe('records');
  rmSync(join(home, 'sessions'), { force: true, recursive: true });
  expect(proof()).toBe('records');
});

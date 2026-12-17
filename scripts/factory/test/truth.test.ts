import { expect, test } from 'vitest';
import { collect } from '../collect.ts';
import { history } from '../collectors/history.ts';
import { factoryPaths } from '../log.ts';
import type { Runner } from '../runner.ts';
import { current, record } from '../state.ts';
import { run as task } from '../task-main.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const sha = (digit: string) => digit.repeat(40);

// Design on #1428, relayed from the owner's check of the live dashboard: gates
// that failed early, the latest production smoke, and main's head with what is
// not in production, all missing from state.

function paths() {
  return factoryPaths({
    FACTORY_HOME: testTempDir('shop-truth-'),
  });
}

test('main: its head, the train it is, and the trains not yet in production', () => {
  const home = paths();
  record(home, () => ({
    by: 'collector:deploys',
    op: 'set',
    subject: 'deploy:production',
    state: 'done',
    sha: sha('p'.replace('p', '0')),
    fields: { env: 'production', finished: '2026-12-01T14:13:18Z' },
  }));
  const calls: string[] = [];
  const run: Runner = (command, args) => {
    calls.push(`${command} ${args.join(' ')}`);
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
    // Like git: rev-parse echoes an --end-of-options it is given.
    if (args[0] === 'rev-parse')
      return ok(
        `${args.includes('--end-of-options') ? '--end-of-options\n' : ''}${sha('a')}\n`,
      );
    if (args[0] === 'log' && args[1] === '-1') return ok('1796147801\n');
    if (args[0] === 'log' && args.some((arg) => arg.includes('..origin/main')))
      return ok(
        `${sha('a')}\t1796147801\tHand Train 241: #1412\n${sha('c')}\t1796138531\tTrain 238: #1415\n`,
      );
    if (args[0] === 'log')
      return ok(
        `${sha('a')}\t1796147801\tHand Train 241: #1412\n${sha('c')}\t1796138531\tTrain 238: #1415\n`,
      );
    if (command === 'gh') return ok('[]');
    return { code: 1, stdout: '', stderr: '' };
  };
  collect([history], {
    paths: home,
    run,
    env: {},
    now: () => new Date('2026-12-01T19:00:00Z'),
  });
  const state = current(home);
  expect(state.main).toEqual({
    sha: sha('a'),
    at: '2026-12-01T17:56:41Z',
    train: '241',
    unreleased: ['238', '241'],
  });
  expect(calls.some((call) => call.includes(`${sha('0')}..origin/main`))).toBe(
    true,
  );
});

test('a past incident carries its own times', () => {
  const home = paths();
  const as = {
    FACTORY_AGENT_ROLE: 'platform',
    PASEO_AGENT_ID: '37ef5542-77b1-4679-adf9-d2c736527a03',
  };
  const out: string[] = [];
  const err: string[] = [];
  const call = (...argv: string[]) =>
    task(argv, {
      env: as,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      paths: home,
    });
  expect(
    call(
      'incident',
      'email-sign-in-4e',
      '--severity',
      'prod',
      '--summary',
      'Email sign-in failed from deploy 4e until 4f',
      '--detected',
      '2026-12-01T04:49:36Z',
      '--resolved',
      '2026-12-01T05:50:45Z',
      '--state',
      'resolved',
      '--fix',
      '1358',
    ),
  ).toBe(0);
  expect(current(home).subjects['incident:email-sign-in-4e']).toMatchObject({
    state: 'resolved',
    fields: {
      severity: 'prod',
      detected: '2026-12-01T04:49:36Z',
      resolved_at: '2026-12-01T05:50:45Z',
      fix: ['pr:1358'],
    },
  });
  expect(
    call(
      'incident',
      'x',
      '--severity',
      'ci',
      '--summary',
      's',
      '--detected',
      'yesterday',
    ),
  ).toBe(2);
  expect(err.join('\n')).toMatch(/UTC time to the second/);
});

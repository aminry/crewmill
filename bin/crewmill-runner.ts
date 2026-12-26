#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { call, serve } from '../scripts/factory/runner-daemon.ts';
import { localScheduler } from '../scripts/factory/platform/index.ts';
import { realRunner } from '../scripts/factory/runner.ts';

const [op, id] = process.argv.slice(2);
if (!id || !/^[a-zA-Z0-9-]+$/.test(id))
  throw Error('expected installation name');
const home = resolve(
  process.env.CREWMILL_RUNNER_HOME ||
    join(homedir(), '.local/share/crewmill-runner', id),
);
switch (op) {
  case 'serve':
    serve(home);
    break;
  case 'call':
    call(home);
    break;
  case 'install': {
    const {
      diskBudgetGb = 50,
      diskStopPct = 95,
      ...limits
    } = JSON.parse(process.argv[4] ?? '{}');
    if (
      !Number.isFinite(diskBudgetGb) ||
      diskBudgetGb <= 0 ||
      !Number.isFinite(diskStopPct) ||
      diskStopPct <= 0 ||
      diskStopPct > 100
    )
      throw Error('invalid disk limits');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    localScheduler(realRunner).install({
      limits,
      label: 'crewmill.runner.' + id,
      command: [process.execPath, process.argv[1]!, 'serve', id],
      schedule: { keepAlive: { throttle: 10 } },
      env: [
        ['RUNNER_STOP_PCT', String(diskStopPct)],
        ['RUNNER_BUDGET_GB', String(diskBudgetGb)],
        ['HOME', homedir()],
        ['PATH', process.env.PATH!],
        ['CREWMILL_RUNNER_HOME', home],
      ],
      log: join(home, 'runner.log'),
    });
    break;
  }
  default:
    throw Error('expected serve, call or install');
}

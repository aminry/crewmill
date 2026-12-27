#!/usr/bin/env node
import { mkdirSync, readFileSync } from 'node:fs';
import { keepRelease } from './release-lock.ts';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { call, serve, privateHome, relayClients } from './runner-daemon.ts';
import { localScheduler } from './platform/index.ts';
import { realRunner } from './runner.ts';

keepRelease(resolve(import.meta.dirname, '../..'));
const [op, id] = process.argv.slice(2);
if (!id || !/^[a-zA-Z0-9-]+$/.test(id))
  throw Error('expected installation name');
const home = resolve(
  process.env.CREWMILL_RUNNER_HOME ||
    join(homedir(), '.local/share/crewmill-runner', id),
);
switch (op) {
  case 'serve':
    relayClients(privateHome(home), id);
    serve(home);
    break;
  case 'call':
    call(home);
    break;
  case 'check': {
    const { runnerHealth } = await import('./runner-health.ts');
    console.log(
      JSON.stringify(
        await runnerHealth(
          home,
          id,
          process.argv.slice(4),
          JSON.parse(readFileSync(0, 'utf8')),
        ),
      ),
    );
    break;
  }
  case 'repair-check': {
    const { repairRefusal } = await import('./runner-repair.ts');
    const refused = repairRefusal(home, id);
    if (refused) {
      console.log(refused);
      process.exitCode = 69;
    }
    break;
  }
  case 'install': {
    const config = JSON.parse(process.argv[4] ?? '{}');
    if (!config || typeof config !== 'object' || Array.isArray(config))
      throw Error('invalid limits');
    const { diskBudgetGb = 50, diskStopPct = 95, ...limits } = config;
    if (
      !Number.isFinite(diskBudgetGb) ||
      diskBudgetGb <= 0 ||
      !Number.isFinite(diskStopPct) ||
      diskStopPct <= 0 ||
      diskStopPct > 100
    )
      throw Error('invalid disk limits');
    privateHome(home);
    mkdirSync(join(home, 'sessions'), { recursive: true, mode: 0o700 });
    localScheduler(realRunner).install({
      limits: process.platform === 'darwin' ? { nice: limits.nice } : limits,
      label: 'crewmill.runner.' + id,
      command: [
        process.execPath,
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        resolve(process.argv[1]!),
        'serve',
        id,
      ],
      schedule: { keepAlive: { throttle: 10 } },
      env: [
        ['RUNNER_BUILD', process.env.RUNNER_BUILD ?? ''],
        ['RUNNER_STOP_PCT', String(diskStopPct)],
        ['RUNNER_BUDGET_GB', String(diskBudgetGb)],
        ['HOME', homedir()],
        ['PATH', process.env.PATH || '/usr/bin:/bin'],
        ['CREWMILL_RUNNER_HOME', home],
      ],
      log: join(home, 'runner.log'),
    });
    break;
  }
  default:
    throw Error('expected serve, call or install');
}

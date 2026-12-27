import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, statfsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { exchange, GIT_PROBE } from './relay/client.ts';
import { localScheduler } from './platform/index.ts';
import { realRunner } from './runner.ts';
import {
  CLI_PROVIDER,
  PROVIDER_CLIS,
  probeProviderCli,
} from './setup/probes.ts';

function daemonHello(id: string) {
  const r = spawnSync(
    process.execPath,
    [...process.execArgv, process.argv[1]!, 'call', id],
    {
      input: JSON.stringify({ version: 1, op: 'hello' }) + '\n',
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 16384,
    },
  );
  if (r.status !== 0) throw Error('runner unavailable');
  const hello: unknown = JSON.parse(r.stdout).result;
  if (!hello || typeof hello !== 'object')
    throw Error('runner did not answer hello');
  return hello as { version?: number; build?: string; published?: boolean };
}

export async function runnerHealth(
  home: string,
  id: string,
  providers: string[],
) {
  const hello = daemonHello(id);
  const { blocks, bavail } = statfsSync(home);
  const usage = realRunner('du', ['-sk', home], { timeoutMs: 15000 });
  const checks = providers.map((provider) => {
    const cli = PROVIDER_CLIS.find((name) => CLI_PROVIDER[name] === provider);
    if (!cli) return false;
    const detection = probeProviderCli(cli, realRunner, process.env, homedir());
    return detection.loggedIn && !detection.standaloneRefusal;
  });
  const response = await exchange(join(home, 'relay.sock'), GIT_PROBE, 11000);
  return {
    daemon: localScheduler(realRunner).loaded('crewmill.runner.' + id),
    protocol: hello?.version,
    build: hello?.published === true ? hello.build : undefined,
    clients: ['crewmill', 'crewmill-task', 'gh'].every((name) =>
      existsSync(join(home, 'bin', name)),
    ),
    checks,
    relay: response.sent && !!response.answer,
    gitProbe: response.sent && response.answer?.exit === 0,
    usedPct: Math.ceil(100 * (1 - bavail / blocks)),
    // du does no eviction, unlike the maintenance work request.
    gb:
      usage.code === 0
        ? (Number(usage.stdout.trim().split(/\s/)[0]) * 1024) / 1e9
        : null,
  };
}

import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, statfsSync } from 'node:fs';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GIT_REFUSAL } from './relay/protocol.ts';
import { ID } from './projects.ts';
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

// The installation issues the HEAD-only grant after SSH preflight. Never
// merge it into the environment used for login checks or daemon requests.
type HeadProbe = { project: string; token: string };
export async function readProbeHead(
  home: string,
  probe: HeadProbe,
  timeoutMs = 35000,
) {
  const missing = { relay: false, gitProbe: false };
  if (
    typeof probe?.project !== 'string' ||
    !ID.test(probe.project) ||
    typeof probe.token !== 'string' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(probe.token)
  )
    return missing;
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      // The helper retries for a minute. Stop Git and its descendants together.
      [
        join(import.meta.dirname, 'run-group.ts'),
        String(timeoutMs),
        'git',
        'ls-remote',
        'crewmill::' + probe.project,
        'HEAD',
      ],
      {
        cwd: home,
        env: {
          PATH: join(home, 'bin') + ':' + (process.env.PATH || '/usr/bin:/bin'),
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          CREWMILL_RELAY_TOKEN: probe.token,
        },
        encoding: 'utf8',
        maxBuffer: 8192,
      },
    );
    return {
      relay: true,
      gitProbe: /^(?:[a-f0-9]{40}|[a-f0-9]{64})\tHEAD\n?$/.test(stdout),
    };
  } catch (error) {
    // A refusal after the greeting proves transport. No stderr, token,
    // upstream path, advertised ref or hash is copied into the report.
    const diagnostic = (error as { stderr?: string }).stderr ?? '';
    return {
      relay: diagnostic.includes(GIT_REFUSAL),
      gitProbe: false,
    };
  }
}

export async function runnerHealth(
  home: string,
  id: string,
  providers: string[],
  probe: HeadProbe,
) {
  const hello = daemonHello(id);
  const health = await readProbeHead(home, probe);
  const { blocks, bavail } = statfsSync(home);
  const usage = realRunner('du', ['-sk', home], { timeoutMs: 15000 });
  const checks = providers.map((provider) => {
    const cli = PROVIDER_CLIS.find((name) => CLI_PROVIDER[name] === provider);
    if (!cli) return false;
    const detection = probeProviderCli(cli, realRunner, process.env, homedir());
    return detection.loggedIn && !detection.standaloneRefusal;
  });
  return {
    daemon: localScheduler(realRunner).loaded('crewmill.runner.' + id),
    protocol: hello?.version,
    build: hello?.published === true ? hello.build : undefined,
    clients: ['crewmill', 'crewmill-task', 'gh', 'git-remote-crewmill'].every(
      (name) => existsSync(join(home, 'bin', name)),
    ),
    checks,
    ...health,
    usedPct: Math.ceil(100 * (1 - bavail / blocks)),
    // du does no eviction, unlike the maintenance work request.
    gb:
      usage.code === 0
        ? (Number(usage.stdout.trim().split(/\s/)[0]) * 1024) / 1e9
        : null,
  };
}

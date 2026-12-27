// `crewmill hosts`: the hosts this installation's sessions may run on
// (docs/plans/remote-runtime.md, "Hosts"): its own host, `local`, which is
// always there, and each remote host installation-settings.json lists, with
// what may run there and the limits its owner set. It reads only the
// installation's files and changes nothing.
//
//   crewmill hosts [list] [--json]
import { installHost, trust } from './host-install.ts';
import { installationRoot } from './projects.ts';
import { LOCAL_HOST, type RuntimeKind } from './runtime/runtime.ts';
import {
  INSTALLATION_SETTINGS_FILE,
  readInstallationSettings,
  type RemoteHost,
} from './runtime/settings.ts';
import { readRolesFile, ROLES_FILE } from './runtime/standalone/roles.ts';

export interface HostsDeps {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = 'usage: crewmill hosts [list] [--json]';

/** The installation's own host as the listing shows it. */
export interface LocalHostView {
  name: typeof LOCAL_HOST;
  /** The standalone runtime's turn cap from runtime-roles.json; Paseo has none. */
  maxTurns?: number;
  /** Why the cap could not be read, when it could not. */
  maxTurnsError?: string;
}

export interface HostsView {
  runtime: RuntimeKind;
  local: LocalHostView;
  hosts: RemoteHost[];
}

/** What `crewmill hosts` reports for the installation at `home`. */
export function hostsView(home: string): HostsView {
  const settings = readInstallationSettings(home);
  const local: LocalHostView = { name: LOCAL_HOST };
  if (settings.runtime === 'standalone') {
    try {
      local.maxTurns = readRolesFile(home).maxTurns;
    } catch (error) {
      local.maxTurnsError = (error as Error).message;
    }
  }
  return { runtime: settings.runtime, local, hosts: settings.hosts };
}

const turns = (n: number) => `${n} ${n === 1 ? 'turn' : 'turns'} at once`;

/** The limits the host's owner set, one clause each. */
function limits(host: RemoteHost): string[] {
  return [
    ...(host.diskBudgetGb === undefined
      ? []
      : [`runner home under ${host.diskBudgetGb} GB`]),
    ...(host.diskStopPct === undefined
      ? []
      : [`no new turn above ${host.diskStopPct}% disk use`]),
    ...(host.cpuQuotaPct === undefined
      ? []
      : [`CPU quota ${host.cpuQuotaPct}%`]),
    ...(host.nice === undefined ? [] : [`nice ${host.nice}`]),
    ...(host.memoryMaxGb === undefined
      ? []
      : [`memory under ${host.memoryMaxGb} GB`]),
  ];
}

/** The listing's lines: `local` first, then each remote host in the file's order. */
export function hostsLines(view: HostsView): string[] {
  const { local } = view;
  const localLine =
    view.runtime === 'paseo'
      ? `${LOCAL_HOST}: this installation's host; Paseo runs every session here`
      : `${LOCAL_HOST}: this installation's host; ${
          local.maxTurns === undefined
            ? `turn cap unreadable (${local.maxTurnsError ?? `${ROLES_FILE} could not be read`})`
            : `${turns(local.maxTurns)} (${ROLES_FILE})`
        }; every role`;
  if (!view.hosts.length)
    return [
      localLine,
      `no remote hosts: ${INSTALLATION_SETTINGS_FILE} lists none, so every session runs on ${LOCAL_HOST}`,
    ];
  return [
    localLine,
    ...view.hosts.map((host) => {
      const set = limits(host);
      return `${host.name}: ssh ${host.ssh}; ${turns(host.maxTurns)}; roles ${host.roles.join(', ')}; providers ${host.providers.join(', ')}${set.length ? `; ${set.join(', ')}` : ''}`;
    }),
  ];
}

export function hostsCommand(
  rest: string[],
  deps: HostsDeps = {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
): number {
  const [op, name, fingerprint] = rest;
  if (name && (op === 'trust' || op === 'install')) {
    if (rest.length !== (op === 'trust' ? 3 : 2)) {
      deps.err(
        'usage: crewmill hosts install <name> | trust <name> <SHA256:fingerprint>',
      );
      return 2;
    }
    try {
      const home = installationRoot(deps.env);
      const host = readInstallationSettings(home).hosts.find(
        (one) => one.name === name,
      );
      if (!host) throw Error('no such configured host');
      if (op === 'trust') {
        trust(home, host, fingerprint!);
        deps.out('pinned ' + name + ' ' + fingerprint);
        return 0;
      }
      const state = installHost(home, host, deps.env);
      state.lines.forEach((line) => deps.out(line));
      return state.ok ? 0 : 1;
    } catch (error) {
      deps.err('crewmill hosts: ' + (error as Error).message);
      return 1;
    }
  }
  const args = rest[0] === 'list' ? rest.slice(1) : rest;
  const json = args[0] === '--json';
  if (args.length > (json ? 1 : 0)) {
    deps.err(USAGE);
    return 2;
  }
  let view: HostsView;
  try {
    view = hostsView(installationRoot(deps.env));
  } catch (error) {
    deps.err(`crewmill hosts: ${(error as Error).message}`);
    return 1;
  }
  if (json) deps.out(JSON.stringify(view, null, 2));
  else for (const line of hostsLines(view)) deps.out(line);
  return 0;
}

// `crewmill installations`: the separate installations on this Mac, and the way
// to run a command in one of them (installation.ts says what an installation is).
//
//   crewmill installations [list] [--json]
//   crewmill installations register <name> <home> [--dashboard-config <path>]
//                                      what the installers call: records the installation,
//                                      writes its dashboard settings with its ports when
//                                      they are not there yet, and prints the ports
//   crewmill installations unregister <name>   frees its ports (an uninstall keeps them reserved)
//   crewmill --installation <name> <command>...
//                                      runs the command through that installation's own `crewmill`
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { installationDashboardUrl } from './dashboard-address.ts';
import { FACTORY_CONFIG } from './project-bootstrap.ts';
import { commandNames, InstallationError, withName } from './installation.ts';
import {
  DEFAULT_PORTS,
  defaultHome,
  readInstallations,
  refuseRealSettings,
  registerInstallation,
  unregisterInstallation,
  type InstallationEntry,
} from './installation-registry.ts';
import { legacyInstallationIfValid } from './legacy-installation.ts';

export interface InstallationDeps {
  /** The user's home folder. */
  home: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Runs a command with the terminal; resolves its exit status. */
  run: (command: string, args: string[], env: NodeJS.ProcessEnv) => number;
  exists: (path: string) => boolean;
}

export function realInstallationDeps(): InstallationDeps {
  return {
    home: homedir(),
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    run: (command, args, env) =>
      spawnSync(command, args, { env, stdio: 'inherit' }).status ?? 1,
    exists: existsSync,
  };
}

const USAGE = `usage: crewmill installations [list] [--json]
       crewmill installations register <name> <home> [--dashboard-config <path>]
       crewmill installations unregister <name>
       crewmill --installation <name> <command>...`;

/** The default installation's home: the one that exists, the older name first. */
export function defaultInstallationHome(
  deps: Pick<InstallationDeps, 'home' | 'exists'>,
) {
  const settings = legacyInstallationIfValid();
  const legacy = settings && join(deps.home, settings.home);
  return legacy && deps.exists(legacy) ? legacy : defaultHome(deps.home);
}

/** The dashboard's settings of a new installation: only its ports; the owner adds the rest. */
/**
 * A settings file that is already there keeps what its owner added, but its ports are the
 * installation's: after an offboard its ports may have been given to another installation,
 * and a dashboard started on them would take that one's.
 */
function reconcileDashboardConfig(path: string, entry: InstallationEntry) {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    settings = null;
  }
  if (
    typeof settings !== 'object' ||
    settings === null ||
    Array.isArray(settings)
  )
    throw new InstallationError(
      `${path} is not valid dashboard settings (a JSON object): fix or remove it, then install again`,
    );
  const ports = {
    port: entry.port,
    tailnet_port: entry.tailnetPort,
    tailnet_https_port: entry.tailnetHttpsPort,
  };
  const current = settings as Record<string, unknown>;
  if (Object.entries(ports).every(([key, value]) => current[key] === value))
    return;
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({ ...current, ...ports }, null, 2)}\n`,
      { mode: 0o600 },
    );
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function writeDashboardConfig(
  path: string,
  entry: InstallationEntry,
  env: NodeJS.ProcessEnv,
) {
  refuseRealSettings(path, env);
  if (existsSync(path)) {
    reconcileDashboardConfig(path, entry);
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  // Written whole to a file of its own, then linked into place: the settings path
  // is never there empty or half written for a concurrent install to read and
  // refuse, and a link refuses a path that already exists.
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify(
        {
          port: entry.port,
          tailnet_port: entry.tailnetPort,
          tailnet_https_port: entry.tailnetHttpsPort,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    linkSync(temporary, path);
  } catch (error) {
    // A concurrent install wrote it first; the first writer wins.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function installationsCommand(
  args: string[],
  deps: InstallationDeps = realInstallationDeps(),
): number {
  try {
    const [verb = 'list', ...rest] = args;
    if (verb === 'list' || verb === '--json') {
      const json = verb === '--json' || rest.includes('--json');
      if (rest.some((arg) => arg !== '--json')) {
        deps.err(USAGE);
        return 2;
      }
      const registry = readInstallations(deps.home);
      const rows = [
        {
          name: 'default',
          home: defaultInstallationHome(deps),
          port: DEFAULT_PORTS.port,
          commands: Object.values(commandNames()),
        },
        ...registry.installations.map((entry) => ({
          name: entry.name,
          home: entry.home,
          port: entry.port,
          commands: Object.values(commandNames(entry.name)),
        })),
      ].map((row) => ({ ...row, present: deps.exists(row.home) }));
      if (json) deps.out(JSON.stringify(rows, null, 2));
      else {
        const legacy = legacyInstallationIfValid();
        for (const row of rows) {
          const active =
            row.name === (deps.env.FACTORY_INSTALLATION || 'default');
          const folder =
            row.name !== 'default'
              ? withName(FACTORY_CONFIG, row.name)
              : legacy && row.home === join(deps.home, legacy.home)
                ? legacy.configDir
                : FACTORY_CONFIG;
          const url = installationDashboardUrl(
            join(deps.home, folder, 'dashboard.json'),
            row.home,
            active ? deps.env.FACTORY_PROJECT_ID : undefined,
          );
          deps.out(
            `${row.name.padEnd(12)} ${row.home}  dashboard ${url ?? `http://127.0.0.1:${row.port}/`}  ${row.commands.join(', ')}${row.present ? '' : '  (no home yet)'}`,
          );
        }
      }
      return 0;
    }
    if (verb === 'register') {
      const [name, home, ...flags] = rest;
      if (!name || !home || !home.startsWith('/')) {
        deps.err(USAGE);
        return 2;
      }
      let config: string | undefined;
      if (flags.length === 2 && flags[0] === '--dashboard-config')
        config = flags[1];
      else if (flags.length) {
        deps.err(USAGE);
        return 2;
      }
      if (config !== undefined && !config.startsWith('/')) {
        deps.err('--dashboard-config needs an absolute path');
        return 2;
      }
      // Nothing is recorded for a settings path that is refused.
      if (config) refuseRealSettings(config, deps.env);
      const entry = registerInstallation(name, home, deps.home, deps.env);
      if (config) writeDashboardConfig(config, entry, deps.env);
      deps.out(
        `${entry.port}\t${entry.tailnetPort}\t${entry.tailnetHttpsPort}`,
      );
      return 0;
    }
    if (verb === 'unregister') {
      const [name, ...extra] = rest;
      if (!name || extra.length) {
        deps.err(USAGE);
        return 2;
      }
      if (!unregisterInstallation(name, deps.home, deps.env)) {
        deps.err(`no installation named ${name}`);
        return 1;
      }
      return 0;
    }
    deps.err(USAGE);
    return 2;
  } catch (error) {
    if (error instanceof InstallationError) {
      deps.err(error.message);
      return 1;
    }
    throw error;
  }
}

/**
 * What an installation's command inherits from the session that runs this one:
 * who is asking and the machine-wide scratch and heavy-slot settings. Every
 * other factory setting is the installation's own, so none of the caller's
 * reaches it: every `FACTORY_*` variable is removed, whether or not
 * this code knows it (a setting added later, such as a write gate, is dropped
 * too), except the ones named here below.
 */
const KEEP = new Set([
  'FACTORY_AGENT_ROLE',
  'FACTORY_SCRATCH',
  'FACTORY_HEAVY_ROOT',
  'FACTORY_HEAVY_SLOTS',
]);

export function scrubbedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of Object.keys(next))
    if (key.startsWith('FACTORY_') && !KEEP.has(key)) delete next[key];
  return next;
}

/**
 * `crewmill --installation <name> <command>...`: runs the command through that
 * installation's own `crewmill`, which sets its home and names. The default
 * installation is `default`. Returns null when the arguments do not start with
 * the flag.
 */
export function viaInstallation(
  argv: string[],
  deps: InstallationDeps = realInstallationDeps(),
): number | null {
  let name: string | undefined;
  let rest: string[];
  if (argv[0] === '--installation') {
    name = argv[1];
    rest = argv.slice(2);
  } else if (argv[0]?.startsWith('--installation=')) {
    name = argv[0].slice('--installation='.length);
    rest = argv.slice(1);
  } else return null;
  if (!name) {
    deps.err('--installation needs an installation name');
    return 2;
  }
  try {
    const known = readInstallations(deps.home).installations.map(
      (entry) => entry.name,
    );
    if (name !== 'default' && !known.includes(name)) {
      deps.err(
        `no installation named ${name}; this Mac has: ${['default', ...known].join(', ')}`,
      );
      return 2;
    }
    const command = join(
      deps.home,
      '.local/bin',
      commandNames(name === 'default' ? undefined : name).cli,
    );
    if (!deps.exists(command)) {
      deps.err(`${command} is not installed`);
      return 1;
    }
    return deps.run(command, rest, scrubbedEnv(deps.env));
  } catch (error) {
    if (error instanceof InstallationError) {
      deps.err(error.message);
      return 1;
    }
    throw error;
  }
}

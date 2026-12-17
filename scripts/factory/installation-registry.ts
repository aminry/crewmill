import {
  legacyInstallationIfValid,
  legacyScratches,
  loadLegacyInstallation,
} from './legacy-installation.ts';
// The registry of installations on this Mac (installation.ts says what an
// installation is): `installations.json` in the default settings folder records
// each installation's name, home and ports, and hands out the next free ports.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { checkInstallationName, InstallationError } from './installation.ts';
import { withLock } from './lock.ts';
import {
  FACTORY_CONFIG,
  FACTORY_HOME,
  hasInstalledFactory,
  FACTORY_SCRATCH,
} from './project-bootstrap.ts';

export interface InstallationEntry {
  name: string;
  /** Absolute path of the installation's home. */
  home: string;
  /** The dashboard's port on this Mac and the one `tailscale serve` publishes. */
  port: number;
  tailnetPort: number;
  /** The https port `tailscale serve` listens on for this dashboard. */
  tailnetHttpsPort: number;
}

export interface InstallationRegistry {
  version: 1;
  installations: InstallationEntry[];
}

/** What the default installation uses: it is not in the registry, its ports are the settings' defaults. */
export const DEFAULT_PORTS = {
  port: 8796,
  tailnetPort: 8791,
  tailnetHttpsPort: 8445,
};
// Named installations count up from the default's, tailnet ports from a range of their own.
const FIRST = {
  port: DEFAULT_PORTS.port + 1,
  tailnetPort: 8892,
  tailnetHttpsPort: DEFAULT_PORTS.tailnetHttpsPort + 1,
};

export const registryFile = (home = homedir()) =>
  join(home, FACTORY_CONFIG, 'installations.json');

const isPort = (value: unknown): value is number =>
  Number.isInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= 65535;

export function parseInstallations(text: string): InstallationRegistry {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new InstallationError('installations.json is not valid JSON');
  }
  const object = value as Record<string, unknown> | null;
  if (
    typeof object !== 'object' ||
    object === null ||
    object.version !== 1 ||
    !Array.isArray(object.installations) ||
    Object.keys(object).some(
      (key) => !['version', 'installations'].includes(key),
    )
  )
    throw new InstallationError(
      'installations.json must be {"version": 1, "installations": [...]}',
    );
  const seen = new Set<string>();
  const homes = new Set<string>();
  const ports = new Set<number>([
    DEFAULT_PORTS.port,
    DEFAULT_PORTS.tailnetPort,
  ]);
  const httpsPorts = new Set<number>([DEFAULT_PORTS.tailnetHttpsPort]);
  const installations = object.installations.map((raw: unknown, index) => {
    const entry = raw as Record<string, unknown> | null;
    const at = `installations[${index}]`;
    if (typeof entry !== 'object' || entry === null)
      throw new InstallationError(`${at} must be an object`);
    for (const key of Object.keys(entry))
      if (
        !['name', 'home', 'port', 'tailnetPort', 'tailnetHttpsPort'].includes(
          key,
        )
      )
        throw new InstallationError(
          `${at} has an unknown key ${JSON.stringify(key)}`,
        );
    if (typeof entry.name !== 'string')
      throw new InstallationError(`${at}.name must be a string`);
    const name = checkInstallationName(entry.name);
    if (typeof entry.home !== 'string' || !entry.home.startsWith('/'))
      throw new InstallationError(`${at}.home must be an absolute path`);
    for (const key of ['port', 'tailnetPort', 'tailnetHttpsPort'] as const)
      if (!isPort(entry[key]))
        throw new InstallationError(`${at}.${key} must be a port number`);
    if (seen.has(name))
      throw new InstallationError(`installation ${name} is listed twice`);
    seen.add(name);
    // Two installations in one home would share a log, a roster and a checkout.
    const folder = resolve(entry.home);
    if (homes.has(folder))
      throw new InstallationError(
        `${at}.home ${folder} is the home of another installation`,
      );
    homes.add(folder);
    // The dashboard's two listening ports share one namespace with the default's;
    // the https ports `tailscale serve` takes are another.
    for (const key of ['port', 'tailnetPort'] as const) {
      const port = entry[key] as number;
      if (ports.has(port))
        throw new InstallationError(`${at}.${key} ${port} is already used`);
      ports.add(port);
    }
    const https = entry.tailnetHttpsPort as number;
    if (httpsPorts.has(https))
      throw new InstallationError(
        `${at}.tailnetHttpsPort ${https} is already used`,
      );
    httpsPorts.add(https);
    return entry as unknown as InstallationEntry;
  });
  return { version: 1, installations };
}

export function readInstallations(home = homedir()): InstallationRegistry {
  try {
    return parseInstallations(readFileSync(registryFile(home), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { version: 1, installations: [] };
    throw error;
  }
}

/**
 * The next ports no installation uses, the default's included: the same
 * disjointness `parseInstallations` demands, so what is handed out is always
 * a registry that can be read back.
 */
export function nextPorts(registry: InstallationRegistry) {
  const used = new Set<number>([DEFAULT_PORTS.port, DEFAULT_PORTS.tailnetPort]);
  const usedHttps = new Set<number>([DEFAULT_PORTS.tailnetHttpsPort]);
  for (const entry of registry.installations) {
    used.add(entry.port);
    used.add(entry.tailnetPort);
    usedHttps.add(entry.tailnetHttpsPort);
  }
  const free = (first: number, taken: Set<number>) => {
    let port = first;
    while (taken.has(port)) port += 1;
    if (port > 65535)
      throw new InstallationError(
        'there is no free port left for an installation',
      );
    taken.add(port);
    return port;
  };
  return {
    port: free(FIRST.port, used),
    tailnetPort: free(FIRST.tailnetPort, used),
    tailnetHttpsPort: free(FIRST.tailnetHttpsPort, usedHttps),
  };
}

/**
 * Records an installation, or returns the entry it already has (so installing
 * again keeps its ports). Under a lock, so two installs at once get different
 * ports. The settings folder is private.
 */
export function registerInstallation(
  name: string,
  installationHome: string,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): InstallationEntry {
  checkInstallationName(name);
  const file = registryFile(home);
  refuseRealSettings(file, env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  return withLock(`${file}.lock`, () => {
    const registry = readInstallations(home);
    const existing = registry.installations.find(
      (entry) => entry.name === name,
    );
    const absolute = resolve(installationHome);
    // The default installation's homes (either name) are not for a named one.
    const legacy = legacyInstallationIfValid();
    for (const own of [FACTORY_HOME, ...(legacy ? [legacy.home] : [])])
      if (absolute === resolve(join(home, own)))
        throw new InstallationError(
          `${absolute} is the default installation's home, not ${name}'s`,
        );
    if (existing) {
      if (existing.home !== absolute)
        throw new InstallationError(
          `installation ${name} already lives at ${existing.home}, not ${absolute}`,
        );
      return existing;
    }
    const entry: InstallationEntry = {
      name,
      home: absolute,
      ...nextPorts(registry),
    };
    const next: InstallationRegistry = {
      version: 1,
      installations: [...registry.installations, entry],
    };
    replaceRegistry(file, next);
    return entry;
  });
}

/** Forgets an installation (its ports become free); true when it was there. */
export function unregisterInstallation(
  name: string,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const file = registryFile(home);
  refuseRealSettings(file, env);
  if (!existsSync(file)) return false;
  return withLock(`${file}.lock`, () => {
    const registry = readInstallations(home);
    if (!registry.installations.some((entry) => entry.name === name))
      return false;
    replaceRegistry(file, {
      version: 1,
      installations: registry.installations.filter(
        (entry) => entry.name !== name,
      ),
    });
    return true;
  });
}

/**
 * Writes the registry atomically, and only text `parseInstallations` accepts:
 * what is about to be written is checked, not only what was read.
 */
function replaceRegistry(file: string, next: InstallationRegistry) {
  const text = `${JSON.stringify(next, null, 2)}\n`;
  parseInstallations(text);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The path with its links followed as far as it exists, so a link or a missing leaf cannot hide the real home. */
export function followed(path: string, depth = 0): string {
  if (depth > 16) return resolve(path);
  let rest = '';
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(current), rest);
    } catch {
      // Missing: a link to a missing target is followed by hand.
    }
    try {
      return join(
        followed(resolve(dirname(current), readlinkSync(current)), depth + 1),
        rest,
      );
    } catch {
      const parent = dirname(current);
      if (parent === current) return join(current, rest);
      rest = join(basename(current), rest);
      current = parent;
    }
  }
}

export function realHomes() {
  const homes = new Set<string>([homedir()]);
  try {
    homes.add(userInfo().homedir);
  } catch {
    // No passwd entry: the home folder of the environment is all there is.
  }
  return homes;
}

/** Discover an installed project's reviewed config alias even in a hermetic test. */
function isInstalledConfig(home: string, config: string) {
  const parent = join(home, dirname(FACTORY_HOME));
  if (!existsSync(parent)) return false;
  return readdirSync(parent, { withFileTypes: true }).some((entry) => {
    if (!entry.isDirectory()) return false;
    const root = join(parent, entry.name);
    if (!hasInstalledFactory(root)) return false;
    try {
      const declared = loadLegacyInstallation(join(root, 'product'));
      return (
        declared?.home === join(dirname(FACTORY_HOME), entry.name) &&
        followed(join(home, declared.configDir)) === config
      );
    } catch {
      return false;
    }
  });
}

/**
 * A test never writes the real settings or the real home of any installation,
 * however the path is reached (a link, a path that does not exist yet, a
 * nested file): `VITEST` on the given environment or on this process counts.
 * This is the check of `refuseRealHome` in projects.ts, which the registry
 * cannot import: it must load without a product checkout.
 */
export function refuseRealSettings(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!env.VITEST && !process.env.VITEST) return;
  const target = followed(path);
  const legacy = legacyInstallationIfValid();
  const folders: [string, string[]][] = [
    [
      '.config',
      [
        basename(FACTORY_CONFIG),
        ...(legacy ? [basename(legacy.configDir)] : []),
      ],
    ],
    [
      '.local/share',
      [basename(FACTORY_HOME), ...(legacy ? [basename(legacy.home)] : [])],
    ],
  ];
  for (const home of realHomes())
    for (const [parent, names] of folders) {
      const base = followed(join(home, parent));
      if (!target.startsWith(`${base}${sep}`)) continue;
      const first = target.slice(base.length + 1).split(sep)[0];
      // The default installation's folders and every named one's (`crewmill-<name>`).
      if (
        names.includes(first) ||
        first.startsWith(`${names[0]}-`) ||
        hasInstalledFactory(join(home, dirname(FACTORY_HOME), first)) ||
        (parent === '.config' && isInstalledConfig(home, join(base, first)))
      )
        throw new InstallationError(
          `refusing the real settings folder (${join(base, first)}) because VITEST is set`,
        );
    }
}

/**
 * A test never makes a folder in the real scratch root (`~/.cache/crewmill`,
 * or its older name), however the path is reached.
 */
export function refuseRealScratch(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!env.VITEST && !process.env.VITEST) return;
  const target = followed(path);
  const names = [FACTORY_SCRATCH, ...legacyScratches().map(({ root }) => root)];
  for (const home of realHomes())
    for (const name of names) {
      const base = followed(join(home, name));
      if (target === base || target.startsWith(`${base}${sep}`))
        throw new InstallationError(
          `refusing the real scratch folder (${base}) because VITEST is set`,
        );
    }
}

/** The default installation's home, for the listing. */
export const defaultHome = (home = homedir()) => join(home, FACTORY_HOME);

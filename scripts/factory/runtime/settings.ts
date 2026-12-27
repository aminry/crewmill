// Installation-level settings (`<installation>/installation-settings.json`).
// Holds settings shared by the whole installation rather than one project:
// the agent runtime (`paseo` by default, or `standalone`) and the remote hosts
// the standalone runtime may run sessions on (docs/plans/remote-runtime.md,
// "Hosts"), which installation-settings.schema.json describes.
// Imports no project settings so it loads before any project checkout exists.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { refuseRealSettings } from '../installation-registry.ts';
import { installationRoot } from '../projects.ts';
import schema from './installation-settings.schema.json' with { type: 'json' };
import { DEFAULT_RUNTIME, RUNTIME_KINDS, type RuntimeKind } from './runtime.ts';

export const INSTALLATION_SETTINGS_FILE = 'installation-settings.json';

/** The kinds of session a remote host may take: builders, and reviews of any gate. */
export const HOST_ROLES = ['builder', 'review'] as const;
export type HostRole = (typeof HOST_ROLES)[number];

/** A remote host the standalone runtime may run sessions' turns on. */
export interface RemoteHost {
  /** Its ID in records, listings and notices; never `local`. */
  name: string;
  /** The destination the installation's SSH configuration resolves. */
  ssh: string;
  /** The turns that may run at once there. */
  maxTurns: number;
  roles: HostRole[];
  /** The provider CLIs signed in there, by standalone adapter name. */
  providers: string[];
  /** The runner home's whole footprint stays under this many GB. */
  diskBudgetGb?: number;
  /** No new turn starts while the host's root filesystem is fuller than this. */
  diskStopPct?: number;
  /** The runner's scheduler job's CPU quota, in percent of one core. */
  cpuQuotaPct?: number;
  /** The runner's scheduler job's niceness, 0 to 19. */
  nice?: number;
  /** The runner's scheduler job's memory limit, in GB. */
  memoryMaxGb?: number;
}

export interface InboxAlerts {
  reminderMinutes?: number;
  digestTime?: string;
  quietHours?: { start: string; end: string };
}

export interface InstallationSettings {
  inboxAlerts?: InboxAlerts;
  version: 1;
  runtime: RuntimeKind;
  /** The remote hosts, in the file's order; empty unless the runtime is standalone. */
  hosts: RemoteHost[];
}

export class InstallationSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallationSettingsError';
  }
}

export const installationSettingsPath = (root: string) =>
  join(root, INSTALLATION_SETTINGS_FILE);

export function isRuntimeKind(value: unknown): value is RuntimeKind {
  return (
    typeof value === 'string' &&
    (RUNTIME_KINDS as readonly string[]).includes(value)
  );
}

const require = createRequire(import.meta.url);
let compiled: ValidateFunction | undefined;
/** The schema's validator, compiled once and only for a file with hosts or alerts. */
function validator(): ValidateFunction {
  if (!compiled) {
    const { default: Ajv2020 } =
      require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
    compiled = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
  }
  return compiled;
}

/** `hosts[1].maxTurns`, from a JSON pointer. */
function where(pointer: string): string {
  return pointer
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((part, index) =>
      /^(?:0|[1-9]\d*)$/.test(part) ? `[${part}]` : index ? `.${part}` : part,
    )
    .join('');
}

const PATTERN_MEANING: Record<string, string> = {
  name: 'a lowercase name: a letter, then letters, digits or hyphens, at most 40',
  ssh: 'an SSH destination: a host name, an address or a Host alias, with an optional user@ in front',
};

const HOST_FIELDS = Object.keys(schema.$defs.host.properties).join(', ');

/** One schema error as a message the operator can act on. */
function schemaMessage(error: ErrorObject): string {
  if (error.instancePath.startsWith('/inboxAlerts')) {
    const key = where(error.instancePath);
    if (error.keyword === 'pattern') return `${key} needs a 24-hour HH:MM time`;
    if (error.keyword === 'additionalProperties')
      return `${key} has an unknown field ${String(error.params.additionalProperty)}`;
  }
  const at = where(error.instancePath) || 'the file';
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'required':
      return `${at} needs ${String(params.missingProperty)}`;
    case 'additionalProperties':
      return `${at} has an unknown field ${String(params.additionalProperty)} (the fields are ${HOST_FIELDS})`;
    case 'enum':
      return `${at} must be one of ${(params.allowedValues as unknown[]).join(', ')}`;
    case 'not':
      return `${at} must not be local, the name of the installation's own host`;
    case 'pattern': {
      const field = /\/(\w+)\/pattern$/.exec(error.schemaPath)?.[1];
      return `${at} must be ${(field && PATTERN_MEANING[field]) ?? `a string matching ${String(params.pattern)}`}`;
    }
    case 'uniqueItems':
      return `${at} names an entry twice`;
    case 'minItems':
      return `${at} needs at least ${String(params.limit)} ${Number(params.limit) === 1 ? 'entry' : 'entries'}`;
    case 'maxItems':
      return `${at} has more than ${String(params.limit)} entries`;
    case 'maxLength':
      return `${at} is longer than ${String(params.limit)} characters`;
    case 'type':
      return `${at} must be ${params.type === 'array' ? 'a list' : params.type === 'object' ? 'an object' : params.type === 'integer' ? 'a whole number' : `a ${String(params.type)}`}`;
    case 'minimum':
    case 'maximum':
    case 'exclusiveMinimum':
    case 'exclusiveMaximum':
      return `${at} must be ${String(params.comparison)} ${String(params.limit)}`;
    default:
      return `${at} ${error.message ?? 'is invalid'}`;
  }
}

/**
 * The hosts a file lists, checked against the schema and then for what a
 * schema cannot say: unique names, and the standalone runtime, which is the
 * one that can run a turn on another host.
 */
function parseHosts(
  raw: Record<string, unknown>,
  runtime: RuntimeKind,
): RemoteHost[] {
  if (raw.hosts === undefined && raw.inboxAlerts === undefined) return [];
  const validate = validator();
  if (!validate(raw)) {
    // A list that is not one yields one error, not one per entry.
    const errors = (validate.errors ?? []).slice(0, 3).map(schemaMessage);
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE}: ${errors.join('; ')}`,
    );
  }
  if (raw.hosts === undefined) return [];
  const hosts = raw.hosts as RemoteHost[];
  const seen = new Set<string>();
  for (const [index, host] of hosts.entries()) {
    if (seen.has(host.name))
      throw new InstallationSettingsError(
        `${INSTALLATION_SETTINGS_FILE}: hosts[${index}].name ${host.name} names a host listed before it`,
      );
    seen.add(host.name);
  }
  if (hosts.length && runtime !== 'standalone')
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE}: hosts are listed, so runtime must be standalone (the ${runtime} runtime runs every session on this host)`,
    );
  return hosts.map((host) => ({
    ...host,
    roles: [...host.roles],
    providers: [...host.providers],
  }));
}

/** Parse and validate installation-settings.json text; defaults `runtime` to `paseo`. */
export function parseInstallationSettings(text: string): InstallationSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE} is not valid JSON`,
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE} must hold a JSON object`,
    );
  // `hosts` is read below, once the runtime it needs is known.
  const { version, runtime, ...rest } = raw as Record<string, unknown>;
  const extra = { ...rest };
  delete extra.hosts;
  delete extra.inboxAlerts;
  if (version !== 1)
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE} version must be 1`,
    );
  const unknownKeys = Object.keys(extra);
  if (unknownKeys.length)
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE} has an unknown key: ${unknownKeys[0]}`,
    );
  if (runtime !== undefined && !isRuntimeKind(runtime))
    throw new InstallationSettingsError(
      `${INSTALLATION_SETTINGS_FILE} runtime must be one of ${RUNTIME_KINDS.join(', ')}`,
    );
  const kind = runtime ?? DEFAULT_RUNTIME;
  return {
    version: 1,
    runtime: kind,
    hosts: parseHosts(raw as Record<string, unknown>, kind),
    ...(rest.inboxAlerts !== undefined
      ? { inboxAlerts: rest.inboxAlerts as InboxAlerts }
      : {}),
  };
}

/** The settings of an installation without the file. */
const defaults = (): InstallationSettings => ({
  version: 1,
  runtime: DEFAULT_RUNTIME,
  hosts: [],
});

/**
 * Read installation settings from `root`, defaulting to the `paseo` runtime
 * and no hosts when the file does not exist. Refuses symlinks, non-regular files, and malformed JSON.
 */
export function readInstallationSettings(root: string): InstallationSettings {
  const path = installationSettingsPath(root);
  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw new InstallationSettingsError(
        `${INSTALLATION_SETTINGS_FILE} is not a regular installation settings file`,
      );
    if (stat.size > 64 * 1024)
      throw new InstallationSettingsError(
        `${INSTALLATION_SETTINGS_FILE} is too large`,
      );
    text = readFileSync(fd, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults();
    if (error instanceof InstallationSettingsError) throw error;
    throw new InstallationSettingsError(
      `cannot read ${INSTALLATION_SETTINGS_FILE}: ${(error as Error).message}`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return parseInstallationSettings(text);
}

// The dashboard only needs the alert schedule. Doctor's runtime step
// and writers still use the strict reader so a typo stays visible.
export function dashboardInboxAlerts(
  root: string,
  warn: (line: string) => void = console.warn,
) {
  try {
    return readInstallationSettings(root).inboxAlerts;
  } catch (error) {
    if (!(error instanceof InstallationSettingsError)) throw error;
    warn(
      'Invalid installation-settings.json. Using default inbox alert times. Run crewmill doctor for details.',
    );
    return undefined;
  }
}

/**
 * The file's text for these settings: `hosts` only when it lists one, so an
 * installation without hosts keeps the file it had.
 */
export function installationSettingsText(
  settings: Pick<InstallationSettings, 'runtime' | 'inboxAlerts'> & {
    hosts?: readonly RemoteHost[];
  },
): string {
  const hosts = settings.hosts ?? [];
  return `${JSON.stringify(
    {
      version: 1,
      runtime: settings.runtime,
      inboxAlerts: settings.inboxAlerts,
      ...(hosts.length ? { hosts } : {}),
    },
    null,
    2,
  )}\n`;
}

/**
 * Atomically write `<root>/installation-settings.json` with private permissions (0600).
 * The runtime defaults to Paseo. Omitted hosts and alerts keep their saved values,
 * and a file that cannot be read is refused rather than its hosts dropped.
 * Refuses the real factory home under VITEST.
 */
export function writeInstallationSettings(
  root: string,
  settings: Partial<
    Pick<InstallationSettings, 'runtime' | 'hosts' | 'inboxAlerts'>
  >,
  env: NodeJS.ProcessEnv = process.env,
): InstallationSettings {
  const path = installationSettingsPath(root);
  refuseRealSettings(path, env);
  const runtime = settings.runtime ?? DEFAULT_RUNTIME;
  if (!isRuntimeKind(runtime))
    throw new InstallationSettingsError(
      `runtime must be one of ${RUNTIME_KINDS.join(', ')}`,
    );
  const previous = readInstallationSettings(root);
  const hosts = settings.hosts ?? previous.hosts;
  const inboxAlerts = settings.inboxAlerts ?? previous.inboxAlerts;
  const text = installationSettingsText({ runtime, hosts, inboxAlerts });
  const next = parseInstallationSettings(text);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const staged = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
    chmodSync(staged, 0o600);
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
  return next;
}

/**
 * The configured runtime kind for this installation, defaulting to `paseo`.
 * Under VITEST without an explicit `root` or `FACTORY_HOME`/`FACTORY_INSTALLATION_HOME`,
 * defaults to `paseo` without touching the host's real factory home.
 */
export function configuredRuntimeKind(options?: {
  root?: string;
  env?: NodeJS.ProcessEnv;
}): RuntimeKind {
  const env = options?.env ?? process.env;
  if (options?.root) return readInstallationSettings(options.root).runtime;
  if (env.FACTORY_INSTALLATION_HOME || env.FACTORY_HOME)
    return readInstallationSettings(installationRoot(env)).runtime;
  if (env.VITEST || process.env.VITEST) return DEFAULT_RUNTIME;
  return readInstallationSettings(installationRoot(env)).runtime;
}

/** The remote host of that name the settings list, if any (never `local`). */
export const listedHost = (
  settings: Pick<InstallationSettings, 'hosts'>,
  name: string,
): RemoteHost | undefined => settings.hosts.find((one) => one.name === name);

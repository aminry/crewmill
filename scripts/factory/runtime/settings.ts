// Installation-level settings (`<installation>/installation-settings.json`).
// Holds settings shared by the whole installation rather than one project,
// starting with the agent runtime (`paseo` by default, or `standalone`).
// Imports no project settings so it loads before any project checkout exists.
import { randomUUID } from 'node:crypto';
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
import { refuseRealSettings } from '../installation-registry.ts';
import { installationRoot } from '../projects.ts';
import { DEFAULT_RUNTIME, RUNTIME_KINDS, type RuntimeKind } from './runtime.ts';

export const INSTALLATION_SETTINGS_FILE = 'installation-settings.json';

export interface InstallationSettings {
  version: 1;
  runtime: RuntimeKind;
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
  const { version, runtime, ...extra } = raw as Record<string, unknown>;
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
  return {
    version: 1,
    runtime: runtime ?? DEFAULT_RUNTIME,
  };
}

/**
 * Read installation settings from `root`, defaulting to `{ version: 1, runtime: 'paseo' }`
 * when the file does not exist. Refuses symlinks, non-regular files, and malformed JSON.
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
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { version: 1, runtime: DEFAULT_RUNTIME };
    if (error instanceof InstallationSettingsError) throw error;
    throw new InstallationSettingsError(
      `cannot read ${INSTALLATION_SETTINGS_FILE}: ${(error as Error).message}`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return parseInstallationSettings(text);
}

/**
 * Atomically write `<root>/installation-settings.json` with private permissions (0600).
 * Refuses the real factory home under VITEST.
 */
export function writeInstallationSettings(
  root: string,
  settings: Partial<Pick<InstallationSettings, 'runtime'>>,
  env: NodeJS.ProcessEnv = process.env,
): InstallationSettings {
  const path = installationSettingsPath(root);
  refuseRealSettings(path, env);
  const runtime = settings.runtime ?? DEFAULT_RUNTIME;
  if (!isRuntimeKind(runtime))
    throw new InstallationSettingsError(
      `runtime must be one of ${RUNTIME_KINDS.join(', ')}`,
    );
  const next: InstallationSettings = { version: 1, runtime };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  parseInstallationSettings(text);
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

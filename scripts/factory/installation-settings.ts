// Per-installation settings stored in `<home>/settings.json`: today the
// chosen agent runtime (`paseo` or `standalone`). Absent on an older
// installation, which defaults to Paseo until setup or an operator switches it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RUNTIMES = ['paseo', 'standalone'] as const;
export type RuntimeKind = (typeof RUNTIMES)[number];

export const INSTALLATION_SETTINGS = 'settings.json';

export const installationSettingsPath = (home: string) =>
  join(home, INSTALLATION_SETTINGS);

export interface InstallationSettings {
  version: 1;
  runtime?: RuntimeKind;
}

export function isRuntimeKind(value: unknown): value is RuntimeKind {
  return (
    typeof value === 'string' && (RUNTIMES as readonly string[]).includes(value)
  );
}

/** Parse installation settings strictly; refuse unknown fields or bad versions. */
export function parseInstallationSettings(text: string): InstallationSettings {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('installation settings is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('installation settings must hold an object');
  const { version, runtime, ...extra } = value as Record<string, unknown>;
  if (version !== 1) throw new Error('installation settings version must be 1');
  if (Object.keys(extra).length)
    throw new Error(
      `installation settings has an unknown key: ${Object.keys(extra)[0]}`,
    );
  if (runtime !== undefined && !isRuntimeKind(runtime))
    throw new Error(
      `installation settings runtime must be one of ${RUNTIMES.join(', ')}`,
    );
  return {
    version: 1,
    ...(runtime !== undefined ? { runtime } : {}),
  };
}

/** Read installation settings, or `{ version: 1 }` when the file does not exist yet. */
export function readInstallationSettings(home: string): InstallationSettings {
  const path = installationSettingsPath(home);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { version: 1 };
    throw error;
  }
  try {
    return parseInstallationSettings(text);
  } catch (error) {
    throw new Error(`setup: ${path} is invalid (${(error as Error).message})`, {
      cause: error,
    });
  }
}

export function formatInstallationSettings(
  settings: InstallationSettings,
): string {
  const normalized: InstallationSettings = {
    version: 1,
    ...(settings.runtime !== undefined ? { runtime: settings.runtime } : {}),
  };
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

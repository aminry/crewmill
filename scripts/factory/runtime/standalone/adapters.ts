// The provider CLIs the standalone runtime runs, by the provider their
// reviewed entries name (model-routes.ts), and the providers it has no
// adapter for yet. The runtime, the supervisor and the job installers
// (`project-cli.ts runtime-tools`) all read this one list.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { RuntimeKind } from '../runtime.ts';
import type { ProviderAdapter } from './adapter.ts';
import { antigravityAdapter } from './antigravity.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';

export const STANDALONE_ADAPTERS: Readonly<Record<string, ProviderAdapter>> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

/**
 * Providers a user may run that this runtime has no adapter for: the Gemini
 * CLI (`gemini`) is not Antigravity, which the factory's Gemini entries run on.
 */
export const NO_ADAPTER_YET = ['gemini'];

/** Every command a runtime may run: `paseo`, or each adapter's CLI. */
export function runtimeCommands(kind: RuntimeKind): string[] {
  return kind === 'paseo'
    ? ['paseo']
    : Object.values(STANDALONE_ADAPTERS).map((one) => one.command);
}

const onPath = (command: string, path: string) =>
  path
    .split(delimiter)
    .filter(Boolean)
    .some((folder) => {
      try {
        accessSync(join(folder, command), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });

/**
 * The commands a runtime's jobs need on their PATH: `paseo`, or the
 * standalone runtime's provider CLIs that are on `path`, since an
 * installation runs the providers it has. Throws when the standalone runtime
 * has none of them.
 */
export function neededCommands(kind: RuntimeKind, path: string): string[] {
  const all = runtimeCommands(kind);
  if (kind === 'paseo') return all;
  const found = all.filter((command) => onPath(command, path));
  if (!found.length)
    throw new Error(
      `no provider CLI the standalone runtime runs is on PATH (${all.join(', ')})`,
    );
  return found;
}

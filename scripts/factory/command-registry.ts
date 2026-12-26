import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface Command<Name extends string = string> {
  /** The first name is the command's primary name; the rest are aliases. */
  names: readonly Name[];
  usage: readonly string[];
  /** Available before a product checkout or project registry exists. */
  installation?: boolean;
  /**
   * A scheduled job's pass: a runtime whose daemon is not running ends it as
   * a skipped tick, one line and exit 0, where any other error fails it
   * (factory-main.ts). The watch is not one: it tells the lead when the
   * daemon stays down (watch-runtime.ts).
   */
  job?: true;
  run(rest: string[], verb: Name): number | Promise<number>;
}

const directory = fileURLToPath(new URL('./commands', import.meta.url));

async function loadCommands(): Promise<ReadonlyMap<string, Command>> {
  // Only modules shipped in the factory's own command directory are loaded.
  // Neither a project checkout nor a command-line argument supplies a path.
  if (!lstatSync(directory).isDirectory())
    throw new Error('factory: command directory is not a regular directory');
  const registry = new Map<string, Command>();
  const entries = readdirSync(directory, { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  for (const entry of entries) {
    if (!/^[a-z][a-z0-9-]*\.ts$/.test(entry.name)) continue;
    if (!entry.isFile())
      throw new Error(
        `factory: command module ${entry.name} is not a regular file`,
      );
    const { default: command }: { default: Command } = await import(
      pathToFileURL(join(directory, entry.name)).href
    );
    if (
      !Array.isArray(command?.names) ||
      !command.names.length ||
      command.names[0] + '.ts' !== entry.name ||
      !Array.isArray(command.usage) ||
      !command.usage.length ||
      command.usage.some(
        (line) =>
          typeof line !== 'string' ||
          !line.startsWith('crewmill ') ||
          /[\r\n\u2028\u2029]/.test(line),
      ) ||
      (command.installation !== undefined &&
        typeof command.installation !== 'boolean') ||
      typeof command.run !== 'function'
    )
      throw new Error(`factory: invalid command module ${entry.name}`);
    for (const name of command.names) {
      if (
        typeof name !== 'string' ||
        !/^[a-z][a-z0-9-]*$/.test(name) ||
        registry.has(name)
      )
        throw new Error(`factory: invalid or duplicate command name ${name}`);
      registry.set(name, command);
    }
  }
  return registry;
}

let registry: Promise<ReadonlyMap<string, Command>> | undefined;
export function commandRegistry() {
  return (registry ??= loadCommands());
}

/** Resolve the project home, preserving commands which read without making it. */
export async function commandPaths(ensure = true) {
  const { factoryPaths, ensureRoot } = await import('./log.ts');
  const paths = factoryPaths();
  if (ensure) ensureRoot(paths);
  return paths;
}

import { lstatSync, readdirSync, type Dirent } from 'node:fs';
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
const NAME = /^[a-z][a-z0-9-]*$/;
const FILE = /^[a-z][a-z0-9-]*\.ts$/;

// Only modules shipped in the factory's own command directory are loaded.
// Neither a project checkout nor a command-line argument supplies a path.
function commandFiles(): Dirent[] {
  if (!lstatSync(directory).isDirectory())
    throw new Error('factory: command directory is not a regular directory');
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

async function loadModule(entry: Dirent): Promise<Command> {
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
  for (const name of command.names)
    if (typeof name !== 'string' || !NAME.test(name))
      throw new Error(`factory: invalid or duplicate command name ${name}`);
  return command;
}

async function loadCommands(): Promise<ReadonlyMap<string, Command>> {
  const registry = new Map<string, Command>();
  for (const entry of commandFiles()) {
    if (!FILE.test(entry.name)) continue;
    const command = await loadModule(entry);
    for (const name of command.names) {
      if (registry.has(name))
        throw new Error(`factory: invalid or duplicate command name ${name}`);
      registry.set(name, command);
    }
  }
  return registry;
}

let registry: Promise<ReadonlyMap<string, Command>> | undefined;
/** Every command, loading every command module: for the reference and its checks. */
export function commandRegistry() {
  return (registry ??= loadCommands());
}

/**
 * The command a verb names, loading only its own module when it has one: each
 * start of the CLI pays for the command it runs, not for all of them. A verb
 * with no module of its name may be another module's alias, and a module that
 * declares aliases must not share one with another module, so both are looked
 * up in the whole registry. A verb that cannot be a command name (`--no-such-flag`)
 * loads nothing. A start of a module with one name does not see another module
 * that declares that name as an alias: the module named for the verb runs, and
 * the reference check in Factory CI (`command-reference.ts --check`), which
 * loads every module, is what refuses the collision.
 */
export async function commandFor(verb: string): Promise<Command | undefined> {
  if (!NAME.test(verb)) return undefined;
  const entry = commandFiles().find(({ name }) => name === verb + '.ts');
  if (entry) {
    const command = await loadModule(entry);
    if (command.names.length === 1) return command;
  }
  return (await commandRegistry()).get(verb);
}

/** Resolve the project home, preserving commands which read without making it. */
export async function commandPaths(ensure = true) {
  const { factoryPaths, ensureRoot } = await import('./log.ts');
  const paths = factoryPaths();
  if (ensure) ensureRoot(paths);
  return paths;
}

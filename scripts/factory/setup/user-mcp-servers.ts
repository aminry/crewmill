// The MCP servers a provider CLI loads from the operator's own configuration
// when a session runs with it, for the `runtime` step's warning about Paseo
// (docs/notes/setup.md). The standalone runtime keeps Claude Code and Codex
// turns to the role's servers (`--strict-mcp-config`, `--ignore-user-config`),
// but a session Paseo starts gets whatever these files hold, with the
// operator's credentials.
//
// It reads server names only: a server's command, arguments, headers,
// environment and tokens are never copied out of the parsed file, so no line
// can show them. A file it cannot read or parse is reported as unreadable, not
// as one that names no server.
//
// - Claude Code: `mcpServers` in `.claude.json` (user scope), the servers of
//   each plugin `settings.json` enables (`enabledPlugins`, found through
//   `plugins/installed_plugins.json`), and the plugins synced to the signed-in
//   account (`plugins/synced/<organization>_<account>/`). `CLAUDE_CONFIG_DIR`
//   moves all of them out of the home.
// - Codex: `mcp_servers` in `$CODEX_HOME/config.toml` (`~/.codex`), less those
//   with `enabled = false`, and the servers of each enabled plugin
//   (`[plugins."<name>@<marketplace>"]`) in `plugins/cache/`.
// - A plugin's servers are its `.mcp.json` (a `mcpServers` object, or the
//   servers themselves) and what its manifest's `mcpServers` names (an object,
//   a path to such a file, or a list of either).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { PaseoDetection } from '../runtime/paseo.ts';
import { isObject } from '../runtime/standalone/adapter.ts';

/** Where a provider CLI keeps its configuration, as its environment sets it. */
export interface ConfigEnv {
  HOME: string;
  CLAUDE_CONFIG_DIR?: string;
  CODEX_HOME?: string;
}

export interface UserMcpServers {
  /** Each source that names servers, with the names it gives, in order. */
  found: { source: string; servers: string[] }[];
  /** Each source that could not be read, as `<what> cannot be read (<why>)`. */
  unreadable: string[];
}

/** The environment variables of Paseo's provider settings that move a CLI's configuration. */
const CONFIG_ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

type Read<T> = { value: T } | { missing: true } | { unreadable: string };

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'error';
}

/** A file's text, or that it is not there, or why it cannot be read. */
function readText(path: string): Read<string> {
  try {
    return { value: readFileSync(path, 'utf8') };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { missing: true };
    return { unreadable: code };
  }
}

function readJson(path: string): Read<unknown> {
  const text = readText(path);
  if (!('value' in text)) return text;
  try {
    return { value: JSON.parse(text.value) as unknown };
  } catch {
    return { unreadable: 'not valid JSON' };
  }
}

/** A folder's entries, or that it is not there, or why it cannot be read. */
function readFolder(path: string): Read<string[]> {
  try {
    return { value: readdirSync(path).sort() };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { missing: true };
    return { unreadable: code };
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A server name as a line may show it: plain, or quoted when it holds anything odd. */
export function shownServerName(name: string): string {
  return /^[\w.@:/+-]{1,80}$/.test(name)
    ? name
    : JSON.stringify(name.length > 80 ? `${name.slice(0, 77)}...` : name);
}

/** The server names in an `.mcp.json`-shaped value: a `mcpServers` object, or the servers themselves. */
function namesInServerFile(value: unknown): string[] | null {
  if (!isObject(value)) return null;
  if ('mcpServers' in value)
    return isObject(value.mcpServers) ? Object.keys(value.mcpServers) : null;
  return Object.keys(value).filter((name) => isObject(value[name]));
}

class Collector implements UserMcpServers {
  found: { source: string; servers: string[] }[] = [];
  unreadable: string[] = [];

  add(source: string, servers: Iterable<string>) {
    const names = [...new Set(servers)];
    if (names.length) this.found.push({ source, servers: names });
  }

  cannotRead(what: string, why: string) {
    this.unreadable.push(`${what} cannot be read (${why})`);
  }

  /** A JSON file's value, or undefined when it is not there or cannot be read (and noted so). */
  json(path: string): unknown {
    const read = readJson(path);
    if ('unreadable' in read) this.cannotRead(path, read.unreadable);
    return 'value' in read ? read.value : undefined;
  }

  /**
   * One plugin's servers: its `.mcp.json` and whatever its manifest
   * (`<manifestFolder>/plugin.json`) names under `mcpServers`.
   */
  pluginServers(root: string, manifestFolder: string): string[] {
    const names = new Set<string>();
    const fromFile = (path: string) => {
      const value = this.json(path);
      if (value === undefined) return;
      const found = namesInServerFile(value);
      if (found === null) this.cannotRead(path, 'mcpServers is not an object');
      else for (const name of found) names.add(name);
    };
    fromFile(join(root, '.mcp.json'));
    const manifestPath = join(root, manifestFolder, 'plugin.json');
    const manifest = this.json(manifestPath);
    if (isObject(manifest) && manifest.mcpServers !== undefined) {
      const declared = manifest.mcpServers;
      for (const one of Array.isArray(declared) ? declared : [declared]) {
        if (typeof one === 'string') {
          // A manifest names a file of its own plugin, never one outside it.
          const path = resolve(root, one);
          const inside = relative(root, path);
          if (
            inside === '..' ||
            inside.startsWith(`..${sep}`) ||
            isAbsolute(inside)
          )
            this.cannotRead(
              manifestPath,
              'mcpServers names a file outside the plugin',
            );
          else fromFile(path);
        } else if (isObject(one))
          for (const name of namesInServerFile(one) ?? []) names.add(name);
        else this.cannotRead(manifestPath, 'mcpServers is not understood');
      }
    }
    return [...names];
  }
}

/** The MCP servers a Claude Code session loads from the operator's own configuration. */
export function claudeUserServers(env: ConfigEnv): UserMcpServers {
  const found = new Collector();
  const configDir = env.CLAUDE_CONFIG_DIR || join(env.HOME, '.claude');
  const globalPath = env.CLAUDE_CONFIG_DIR
    ? join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    : join(env.HOME, '.claude.json');

  const global = found.json(globalPath);
  if (isObject(global)) {
    if (isObject(global.mcpServers))
      found.add(globalPath, Object.keys(global.mcpServers));
    else if (global.mcpServers !== undefined)
      found.cannotRead(globalPath, 'mcpServers is not an object');
  } else if (global !== undefined)
    found.cannotRead(globalPath, 'not a JSON object');

  // Plugins the user settings enable, where they are installed.
  const settingsPath = join(configDir, 'settings.json');
  const settings = found.json(settingsPath);
  const enabledPlugins = isObject(settings) ? settings.enabledPlugins : null;
  const enabled = isObject(enabledPlugins)
    ? Object.keys(enabledPlugins).filter((id) => enabledPlugins[id] === true)
    : [];
  if (enabled.length) {
    const installedPath = join(configDir, 'plugins', 'installed_plugins.json');
    const installed = readJson(installedPath);
    const plugins =
      'missing' in installed
        ? {}
        : 'value' in installed && isObject(installed.value)
          ? installed.value.plugins
          : undefined;
    if ('unreadable' in installed)
      found.cannotRead(installedPath, installed.unreadable);
    else if (!isObject(plugins))
      found.cannotRead(installedPath, 'plugins is not an object');
    for (const id of isObject(plugins) ? enabled.sort() : []) {
      const entries = (plugins as Record<string, unknown>)[id];
      // A user-scope install; a project or local one serves only its folder.
      const roots = (Array.isArray(entries) ? entries : [entries])
        .filter(isObject)
        .filter((one) => one.scope !== 'project' && one.scope !== 'local')
        .map((one) => one.installPath)
        .filter((path): path is string => typeof path === 'string');
      const plugin = `enabled plugin ${shownServerName(id)}`;
      if (!roots.length) {
        found.cannotRead(plugin, `not installed in ${installedPath}`);
        continue;
      }
      const name = id.split('@')[0] || id;
      for (const root of roots) {
        if (!isFolder(root)) {
          found.cannotRead(plugin, `${root} is missing`);
          continue;
        }
        found.add(
          `plugin ${id}`,
          found
            .pluginServers(root, '.claude-plugin')
            .map((server) => `plugin:${name}:${server}`),
        );
      }
    }
  }

  // Plugins synced to the signed-in account, which load without an install.
  const account = isObject(global) ? global.oauthAccount : undefined;
  if (
    isObject(account) &&
    typeof account.organizationUuid === 'string' &&
    typeof account.accountUuid === 'string' &&
    /^[\w-]+$/.test(account.organizationUuid) &&
    /^[\w-]+$/.test(account.accountUuid)
  ) {
    const synced = join(
      configDir,
      'plugins',
      'synced',
      `${account.organizationUuid}_${account.accountUuid}`,
    );
    const entries = readFolder(synced);
    if ('unreadable' in entries) found.cannotRead(synced, entries.unreadable);
    const servers = new Set<string>();
    for (const entry of 'value' in entries ? entries.value : []) {
      const root = join(synced, entry);
      if (entry.startsWith('.') || !isFolder(root)) continue;
      // A later revision of a plugin sits beside it as `<name>~g<n>`.
      const name = entry.replace(/~g\d+$/, '');
      for (const server of found.pluginServers(root, '.claude-plugin'))
        servers.add(`plugin:${name}:${server}`);
    }
    found.add('plugins synced to the signed-in account', servers);
  }
  return found;
}

/** The MCP servers a Codex session loads from the operator's own configuration. */
export function codexUserServers(env: ConfigEnv): UserMcpServers {
  const found = new Collector();
  const codexHome = env.CODEX_HOME || join(env.HOME, '.codex');
  const configPath = join(codexHome, 'config.toml');
  const text = readText(configPath);
  if ('missing' in text) return found;
  if ('unreadable' in text) {
    found.cannotRead(configPath, text.unreadable);
    return found;
  }
  let config: Record<string, unknown>;
  try {
    config = parseToml(text.value);
  } catch {
    found.cannotRead(configPath, 'not valid TOML');
    return found;
  }

  const servers = config.mcp_servers;
  if (isObject(servers))
    found.add(
      configPath,
      Object.keys(servers).filter(
        (name) => !isObject(servers[name]) || servers[name].enabled !== false,
      ),
    );
  else if (servers !== undefined)
    found.cannotRead(configPath, 'mcp_servers is not a table');

  const plugins = config.plugins;
  if (plugins !== undefined && !isObject(plugins))
    found.cannotRead(configPath, 'plugins is not a table');
  for (const id of isObject(plugins) ? Object.keys(plugins).sort() : []) {
    const entry = (plugins as Record<string, unknown>)[id];
    if (isObject(entry) && entry.enabled === false) continue;
    const at = id.lastIndexOf('@');
    const name = at > 0 ? id.slice(0, at) : '';
    const marketplace = at > 0 ? id.slice(at + 1) : '';
    const unsafe = (part: string) => !part || /[/\\]|^\.\.?$/.test(part);
    if (unsafe(name) || unsafe(marketplace)) {
      found.cannotRead(
        `enabled plugin ${shownServerName(id)}`,
        'its id is not <name>@<marketplace>',
      );
      continue;
    }
    const folder = join(codexHome, 'plugins', 'cache', marketplace, name);
    const versions = readFolder(folder);
    const roots =
      'value' in versions
        ? versions.value
            .filter((version) => !version.startsWith('.'))
            .map((version) => join(folder, version))
            .filter(isFolder)
        : [];
    if (!roots.length) {
      found.cannotRead(
        `enabled plugin ${shownServerName(id)}`,
        'unreadable' in versions
          ? `${folder}: ${versions.unreadable}`
          : `${folder} is missing`,
      );
      continue;
    }
    // Every cached version: which one a session loads is Codex's choice.
    found.add(
      `plugin ${id}`,
      roots.flatMap((root) => found.pluginServers(root, '.codex-plugin')),
    );
  }
  return found;
}

/** The readers of the Paseo providers whose user servers the doctor knows. */
export const USER_SERVER_READERS: Record<
  string,
  { label: string; read: (env: ConfigEnv) => UserMcpServers }
> = {
  claude: { label: 'Claude Code', read: claudeUserServers },
  codex: { label: 'Codex', read: codexUserServers },
};

/** The reader for a provider id, looked up on the table's own keys only (never `constructor` and the like). */
function readerFor(
  provider: string,
): (typeof USER_SERVER_READERS)[string] | undefined {
  return Object.hasOwn(USER_SERVER_READERS, provider)
    ? USER_SERVER_READERS[provider]
    : undefined;
}

/** The variables of one Paseo provider entry's `env` that move a CLI's configuration. */
function configEnvOf(entry: unknown): Partial<ConfigEnv> {
  const given = isObject(entry) ? entry.env : undefined;
  const env: Partial<ConfigEnv> = {};
  if (isObject(given))
    for (const key of CONFIG_ENV_KEYS) {
      const value = given[key];
      if (typeof value === 'string' && isAbsolute(value)) env[key] = value;
    }
  return env;
}

/** How long a chain of `extends` may be before it reads as broken. */
const MAX_EXTENDS = 8;

/**
 * Which CLI one Paseo provider runs and what its settings set of the
 * variables that move that CLI's configuration: a provider the doctor has a
 * reader for, or one whose `extends` chain in Paseo's settings
 * (`agents.providers` in `<paseo home>/config.json`) reaches one, each entry's
 * `env` over its base's. Null for a provider that runs another CLI; `unknown`
 * for a chain that is broken or loops.
 */
export function paseoProviderBase(
  providers: Record<string, unknown>,
  provider: string,
):
  | { base: string; env: Partial<ConfigEnv>; command: unknown }
  | { unknown: string }
  | null {
  const chain: string[] = [];
  let current = provider;
  while (chain.length < MAX_EXTENDS) {
    if (chain.includes(current))
      return {
        unknown: `its extends chain loops (${[...chain, current].join(' -> ')})`,
      };
    chain.push(current);
    const entry = providers[current];
    const parent = isObject(entry) ? entry.extends : undefined;
    if (readerFor(current) || parent === undefined) {
      if (!readerFor(current)) return null;
      // Each entry's env over its base's, the provider's own last.
      const env: Partial<ConfigEnv> = {};
      let command: unknown;
      for (const id of [...chain].reverse()) {
        const item = providers[id];
        Object.assign(env, configEnvOf(item));
        if (isObject(item) && item.command !== undefined)
          command = item.command;
      }
      return { base: current, env, command };
    }
    if (typeof parent !== 'string' || !parent)
      return { unknown: 'its extends is not a provider id' };
    current = parent;
  }
  return { unknown: `its extends chain is longer than ${MAX_EXTENDS}` };
}

/** Paseo's provider settings (`agents.providers` in `<paseo home>/config.json`), or why they cannot be read. */
export function paseoProviderSettings(
  paseoHome: string,
): { providers: Record<string, unknown> } | { unreadable: string } {
  const path = join(paseoHome, 'config.json');
  const read = readJson(path);
  if ('missing' in read) return { providers: {} };
  if ('unreadable' in read)
    return { unreadable: `${path} cannot be read (${read.unreadable})` };
  const agents = isObject(read.value) ? read.value.agents : undefined;
  const providers = isObject(agents) ? agents.providers : undefined;
  if (providers === undefined) return { providers: {} };
  if (!isObject(providers))
    return {
      unreadable: `${path} cannot be read (agents.providers is not an object)`,
    };
  return { providers };
}

/** What a warning line tells the operator to do. */
export const PASEO_SERVERS_FIX =
  'run on the standalone runtime, or see "Paseo and the operator\'s MCP servers" in the factory reference';

/**
 * One warning line for a provider whose Paseo sessions would load the
 * operator's own MCP servers, or whose servers are unknown; null when it
 * would load none.
 */
export function userServersWarning(
  provider: string,
  label: string,
  servers: UserMcpServers,
  /** The home folder, shown as `~` in the paths of the line. */
  home?: string,
): string | null {
  const named = servers.found
    .map(
      (one) => `${one.source}: ${one.servers.map(shownServerName).join(', ')}`,
    )
    .join('; ');
  const unknown = servers.unreadable.join('; ');
  if (!named && !unknown) return null;
  const parts = [
    ...(named
      ? [
          `${label} sessions Paseo starts would load the operator's own MCP servers into every turn, with the operator's credentials (${named})`,
        ]
      : []),
    ...(unknown
      ? [
          named
            ? `more may be unknown: ${unknown}`
            : `the MCP servers ${label} sessions Paseo starts would load are unknown: ${unknown}`,
        ]
      : []),
  ];
  const line = `warning: ${provider}: ${parts.join('; ')}; ${PASEO_SERVERS_FIX}`;
  const shown = home && home !== '/' ? line.split(`${home}/`).join('~/') : line;
  // Plugin IDs and paths come from the operator's files and the plugins'
  // own: a control character in one must not reach the terminal as itself.
  return safeProviderLine(shown);
}

export function safeProviderLine(shown: string) {
  // eslint-disable-next-line no-control-regex
  return shown.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) =>
    character.charCodeAt(0) >= 0x7f
      ? '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')
      : JSON.stringify(character).slice(1, -1),
  );
}

/** Prefer the active daemon. Never read provider settings relative to a checkout. */
export function resolvePaseoHome(
  reported: string | null,
  env: NodeJS.ProcessEnv,
  userHome: string,
): string {
  if (reported && isAbsolute(reported)) return reported;
  return env.PASEO_HOME && isAbsolute(env.PASEO_HOME)
    ? env.PASEO_HOME
    : join(userHome, '.paseo');
}

/**
 * One warning line for each provider Paseo runs whose sessions would load the
 * operator's own MCP servers (or whose servers are unknown), in Paseo's order.
 * The CLI finds its configuration as Paseo's provider settings set it, else as
 * this environment does.
 */
export function paseoUserServerWarnings(
  paseo: Pick<PaseoDetection, 'home' | 'providers'>,
  env: NodeJS.ProcessEnv,
  userHome: string,
): string[] {
  const paseoHome = resolvePaseoHome(paseo.home, env, userHome);
  const settings = paseoProviderSettings(paseoHome);
  const lines: string[] = [];
  for (const provider of paseo.providers) {
    // With Paseo's settings unreadable, the CLI a provider without a reader
    // runs is unknown (it may extend one); a provider with one still gets its
    // line, which says the settings are unknown.
    const resolved =
      'providers' in settings
        ? paseoProviderBase(settings.providers, provider)
        : readerFor(provider)
          ? { base: provider, env: {} }
          : { unknown: settings.unreadable };
    if (resolved === null) continue;
    if ('unknown' in resolved) {
      const shown = shownServerName(provider);
      const line = userServersWarning(
        provider,
        shown,
        {
          found: [],
          unreadable: [
            `Paseo's settings for ${shown} cannot be read (${resolved.unknown})`,
          ],
        },
        userHome,
      );
      if (line) lines.push(line);
      continue;
    }
    const reader = readerFor(resolved.base)!;
    const configEnv: ConfigEnv = { HOME: userHome };
    for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const) {
      const value = env[key];
      if (value && isAbsolute(value)) configEnv[key] = value;
    }
    Object.assign(configEnv, resolved.env);
    const servers = reader.read(configEnv);
    if ('unreadable' in settings)
      servers.unreadable.unshift(
        `Paseo's provider settings: ${settings.unreadable}`,
      );
    const line = userServersWarning(provider, reader.label, servers, userHome);
    if (line) lines.push(line);
  }
  return lines;
}

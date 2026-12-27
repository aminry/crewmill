// What each role's standalone sessions may use (docs/plans/easy-setup-and-runtimes.md,
// "Tools and servers"): its MCP servers, its allowed and denied tools, and its
// turn time limit, from `<home>/runtime-roles.json`. A session gets exactly
// its role's servers and never the operator's own user-scope ones, so a role
// with no entry, in an installation with no file, gets no MCP server at all.
//
//   {
//     "version": 1,
//     "maxTurns": 4,
//     "roles": {
//       "default": { "turnMinutes": 240 },
//       "lead": {
//         "mcpServers": { "docs": { "type": "http", "url": "https://example.com/mcp" } },
//         "allowedTools": ["Bash(git *)"],
//         "disallowedTools": ["WebFetch"],
//         "turnMinutes": 120
//       }
//     }
//   }
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RuntimeError } from '../runtime.ts';

export const ROLES_FILE = 'runtime-roles.json';

/** How long a turn may run when the role does not say. */
export const DEFAULT_TURN_MINUTES = 240;
/** How many turns may run at once across the installation when the file does not say. */
export const DEFAULT_MAX_TURNS = 4;

export interface RoleConfig {
  /** MCP servers in Claude Code's `mcpServers` shape, by name. */
  mcpServers: Record<string, Record<string, unknown>>;
  allowedTools: string[];
  disallowedTools: string[];
  turnMinutes: number;
}

export interface RolesFile {
  version: 1;
  maxTurns: number;
  roles: Record<string, Partial<RoleConfig>>;
}

const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ROLE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (message: string): never => {
  throw new RuntimeError(`${ROLES_FILE}: ${message}`, {
    reason: 'invalid-shape',
  });
};

function toolList(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some(
      (tool) =>
        typeof tool !== 'string' ||
        !tool.trim() ||
        /[\n\r]/.test(tool) ||
        // The CLI would read it as a flag.
        tool.trimStart().startsWith('-'),
    )
  )
    fail(`${where} must be a list of tool names`);
  return value as string[];
}

function parseRole(value: unknown, name: string): Partial<RoleConfig> {
  if (!isObject(value)) return fail(`role ${name} must be an object`);
  const { mcpServers, allowedTools, disallowedTools, turnMinutes, ...extra } =
    value;
  const unknown = Object.keys(extra);
  if (unknown.length) fail(`role ${name} has an unknown key: ${unknown[0]}`);
  const role: Partial<RoleConfig> = {};
  if (mcpServers !== undefined) {
    if (!isObject(mcpServers))
      fail(`role ${name} mcpServers must be an object`);
    for (const [server, config] of Object.entries(
      mcpServers as Record<string, unknown>,
    )) {
      if (!SERVER_NAME.test(server))
        fail(`role ${name} has an invalid MCP server name: ${server}`);
      if (
        !isObject(config) ||
        (typeof config.command !== 'string' && typeof config.url !== 'string')
      )
        fail(`role ${name} MCP server ${server} needs a command or a url`);
    }
    role.mcpServers = mcpServers as RoleConfig['mcpServers'];
  }
  if (allowedTools !== undefined)
    role.allowedTools = toolList(allowedTools, `role ${name} allowedTools`);
  if (disallowedTools !== undefined)
    role.disallowedTools = toolList(
      disallowedTools,
      `role ${name} disallowedTools`,
    );
  if (turnMinutes !== undefined) {
    if (
      !Number.isInteger(turnMinutes) ||
      (turnMinutes as number) < 1 ||
      (turnMinutes as number) > 24 * 60
    )
      fail(`role ${name} turnMinutes must be a whole number from 1 to 1440`);
    role.turnMinutes = turnMinutes as number;
  }
  return role;
}

/** Parse the roles file's text. */
export function parseRolesFile(text: string): RolesFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('not valid JSON');
  }
  if (!isObject(raw)) return fail('must hold a JSON object');
  const { version, maxTurns, roles, ...extra } = raw;
  if (version !== 1) fail('version must be 1');
  const unknown = Object.keys(extra);
  if (unknown.length) fail(`unknown key: ${unknown[0]}`);
  if (
    maxTurns !== undefined &&
    (!Number.isInteger(maxTurns) ||
      (maxTurns as number) < 1 ||
      (maxTurns as number) > 64)
  )
    fail('maxTurns must be a whole number from 1 to 64');
  if (roles !== undefined && !isObject(roles)) fail('roles must be an object');
  const parsed: RolesFile['roles'] = {};
  for (const [name, role] of Object.entries(
    (roles ?? {}) as Record<string, unknown>,
  )) {
    if (!ROLE_NAME.test(name)) fail(`invalid role name: ${name}`);
    parsed[name] = parseRole(role, name);
  }
  return {
    version: 1,
    maxTurns: (maxTurns as number | undefined) ?? DEFAULT_MAX_TURNS,
    roles: parsed,
  };
}

/** The installation's roles file, or the defaults when it has none. */
export function readRolesFile(home: string): RolesFile {
  let text: string;
  try {
    text = readFileSync(join(home, ROLES_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { version: 1, maxTurns: DEFAULT_MAX_TURNS, roles: {} };
    throw error;
  }
  return parseRolesFile(text);
}

/**
 * A role's configuration: its own entry over the `default` entry, over the
 * built-in defaults. MCP servers are not merged: a role's own `mcpServers`
 * replaces the default's, so it gets exactly the servers it names.
 */
export function roleConfig(file: RolesFile, role: string): RoleConfig {
  const base = file.roles.default ?? {};
  const own = Object.hasOwn(file.roles, role) ? file.roles[role]! : {};
  return {
    mcpServers: own.mcpServers ?? base.mcpServers ?? {},
    allowedTools: own.allowedTools ?? base.allowedTools ?? [],
    disallowedTools: own.disallowedTools ?? base.disallowedTools ?? [],
    turnMinutes: own.turnMinutes ?? base.turnMinutes ?? DEFAULT_TURN_MINUTES,
  };
}

// Shell and git tools need these to reach the relay and authenticate.
// Stdio servers get only their own credentials, even for a relayed turn.
const geminiShellAccess = [
  'CREWMILL_RELAY_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'SSH_AUTH_SOCK',
];

function geminiServer(server: Record<string, unknown>) {
  if (typeof server.command !== 'string') return server;
  return {
    ...server,
    command: '/usr/bin/env',
    args: [
      ...[...geminiShellAccess, 'CREWMILL_SESSION_ID', 'GEMINI_API_KEY']
        .filter(
          (name) =>
            name === 'GEMINI_API_KEY' ||
            !isObject(server.env) ||
            !Object.hasOwn(server.env, name),
        )
        .flatMap((name) => ['-u', name]),
      '--',
      server.command,
      ...(Array.isArray(server.args) ? server.args : []),
    ],
  };
}

/** The role's servers and Gemini's private user settings. */
export function mcpConfigText(config: RoleConfig, provider?: string) {
  const servers = Object.entries(config.mcpServers);
  const settings =
    provider === 'gemini'
      ? {
          mcpServers: Object.fromEntries(
            servers.map(([name, server]) => [name, geminiServer(server)]),
          ),
          hooksConfig: { enabled: false },
          security: {
            environmentVariableRedaction: {
              enabled: true,
              allowed: geminiShellAccess,
            },
          },
        }
      : { mcpServers: config.mcpServers };
  return JSON.stringify(settings, null, 2) + '\n';
}

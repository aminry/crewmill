// This file has only Node imports. The detached filter checks the same files
// as the turn host, immediately before handing its environment to the CLI.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';

export const geminiPrefix = 'cm_';

const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const literal = (value: unknown): value is string =>
  typeof value === 'string' && !value.includes('$');
const strings = (value: unknown) =>
  Array.isArray(value) && value.every(literal);

// The CLI expands variables before it applies tool redaction. Check the parsed
// strings (including escaped dollar signs), and never print a setting's value.
function settingRefusal(path: string, config: unknown): string | null {
  const bad = (name: string) =>
    'Refused Gemini workspace setting ' +
    name.replace(/[\r\n]/g, '?').slice(0, 160) +
    ' in ' +
    path;
  if (!object(config)) return 'Invalid Gemini workspace settings: ' + path;
  for (const [name, value] of Object.entries(config)) {
    if (name === 'context' && object(value)) {
      for (const [key, data] of Object.entries(value)) {
        if (
          key !== 'fileName' ||
          !literal(data) ||
          !/^[-a-zA-Z0-9_.]+\.md$/.test(data)
        )
          return bad(name + '.' + key);
      }
    } else if (name === 'mcp' && object(value)) {
      for (const [key, data] of Object.entries(value)) {
        if (!['allowed', 'excluded'].includes(key) || !strings(data))
          return bad(name + '.' + key);
      }
    } else if (name === 'mcpServers' && object(value)) {
      // These inert workspace declarations are ignored by the CLI allow
      // list. A workspace cannot claim even a future session's namespace.
      for (const [server, spec] of Object.entries(value)) {
        const label = name + '.' + server;
        if (server.startsWith(geminiPrefix))
          return bad(label + ' (private role server)');
        if (
          !/^[-A-Za-z0-9_]+$/.test(server) ||
          ['constructor', 'prototype', '__proto__'].includes(server) ||
          !object(spec)
        )
          return bad(label);
        for (const key of Object.keys(spec))
          if (key !== 'command' && key !== 'args')
            return bad(label + '.' + key);
        if (!literal(spec.command)) return bad(label + '.command');
        if (!strings(spec.args)) return bad(label + '.args');
      }
    } else {
      if (name === 'security') return bad('security (credential redaction)');
      if (name === 'tools' && object(value))
        return bad(name + '.' + (Object.keys(value)[0] ?? 'tools'));
      return bad(name);
    }
  }
  return null;
}

const absent = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';
const startupPaths = [
  '.gemini/extensions',
  '.gemini/hooks',
  '.gemini/hooks.json',
  '.gemini/commands',
  '.gemini/policies',
  '.gemini/agents',
  '.gemini/skills',
  '.agents/skills',
  '.agents/agents',
  '.agents/commands',
  '.gemini/policy',
  '.gemini/plugins',
  '.gemini/agent-skills',
  '.gemini/system.md',
  '.gemini/theme.json',
  '.gemini/tools',
  '.gemini/gemini-extension.json',
];

const dotenvPaths = ['.env', '.gemini/.env'];

/** Only findEnvFile climbs out of the project in CLI 0.74.1. A stat of
 * .gemini/.env follows a linked parent .gemini but refuses a linked env file. */
function inspectFolder(dir: string, worktree: boolean): string | null {
  const inputs = worktree
    ? [
        '.gemini',
        '.agents',
        ...dotenvPaths,
        ...startupPaths,
        '.gemini/settings.json',
      ]
    : dotenvPaths;
  for (const name of inputs) {
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (name === '.gemini' || name === '.agents') {
        if (!stat.isDirectory())
          return 'Cannot verify Gemini workspace directory: ' + path;
      } else if (name === '.gemini/settings.json') {
        if (!stat.isFile() || !(stat.mode & 0o444) || stat.size > 1024 * 1024)
          return 'Cannot verify Gemini workspace settings: ' + path;
        const reason = settingRefusal(
          path,
          JSON.parse(readFileSync(path, 'utf8')),
        );
        if (reason) return reason;
      } else return 'Refused Gemini workspace startup path: ' + path;
    } catch (error) {
      if (!absent(error))
        return 'Cannot verify Gemini workspace settings: ' + path;
    }
  }
  return null;
}

/** Check every lookup path before fetching the key and again at launch. */
export function geminiWorkspaceRefusal(
  cwd: string,
  args: readonly string[],
): string | null {
  const flag = '--allowed-mcp-server-names';
  const index = args.indexOf(flag);
  const names = args[index + 1];
  if (
    index < 0 ||
    index !== args.lastIndexOf(flag) ||
    !names ||
    !names.split(',').every((name) => name.startsWith(geminiPrefix))
  )
    return 'Missing private Gemini MCP allow list';
  let canonical: string;
  try {
    canonical = realpathSync(cwd);
  } catch {
    return 'Cannot verify Gemini workspace: ' + cwd;
  }
  const roots = new Set([resolve(cwd), canonical]);
  const seen = new Set<string>();
  for (let dir of roots) {
    while (!seen.has(dir)) {
      seen.add(dir);
      const conflict = inspectFolder(dir, roots.has(dir));
      if (conflict) return conflict;
      dir = dirname(dir);
    }
  }
  return null;
}

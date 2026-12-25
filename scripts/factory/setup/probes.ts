// Shared read-only probes for agent runtimes and provider CLIs, used by the
// `runtime` and `accounts` setup steps. Never reads or logs credential values.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  ANTIGRAVITY_CLAUDE,
  ANTIGRAVITY_GEMINI,
  KNOWN_ACCOUNTS,
} from '../model-routes.ts';
import type { Runner } from '../runner.ts';

export const PROVIDER_CLIS = ['claude', 'codex', 'gemini'] as const;
export type ProviderCli = (typeof PROVIDER_CLIS)[number];

export interface PaseoDetection {
  installed: boolean;
  version: string | null;
  running: boolean;
  daemonVersion: string | null;
  providers: string[];
  usable: boolean;
}

export interface ProviderCliDetection {
  cli: ProviderCli;
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  detail: string;
}

export interface RuntimeProbe {
  paseo: PaseoDetection;
  clis: ProviderCliDetection[];
  standaloneUsable: boolean;
}

const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_METHOD = /^[A-Za-z0-9._-]{1,40}$/;

function firstLine(text: string): string | null {
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  return line ? line.slice(0, 80) : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseProvidersFromStatus(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const providers: string[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (
      row &&
      row.available === true &&
      typeof row.provider === 'string' &&
      PROVIDER_NAME.test(row.provider) &&
      !providers.includes(row.provider)
    )
      providers.push(row.provider);
  }
  return providers;
}

function parseProvidersFromList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const providers: string[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (!row || typeof row.provider !== 'string') continue;
    if (!PROVIDER_NAME.test(row.provider)) continue;
    const enabled = row.enabled !== 'Disabled' && row.enabled !== false;
    if (
      row.status === 'available' &&
      enabled &&
      !providers.includes(row.provider)
    )
      providers.push(row.provider);
  }
  return providers;
}

/** Detect Paseo CLI, daemon state and available providers through read-only calls. */
export function probePaseo(run: Runner): PaseoDetection {
  const versionResult = run('paseo', ['--version'], { timeoutMs: 10_000 });
  if (versionResult.code !== 0)
    return {
      installed: false,
      version: null,
      running: false,
      daemonVersion: null,
      providers: [],
      usable: false,
    };
  const version =
    firstLine(versionResult.stdout) ?? firstLine(versionResult.stderr);
  const statusResult = run('paseo', ['status', '--json'], {
    timeoutMs: 10_000,
  });
  const status =
    statusResult.code === 0 ? asRecord(parseJson(statusResult.stdout)) : null;
  const running = Boolean(
    status &&
    (status.localDaemon === 'running' ||
      status.connectedDaemon === 'reachable' ||
      (typeof status.pid === 'number' && status.pid > 0)),
  );
  const daemonVersion =
    status && typeof status.daemonVersion === 'string'
      ? status.daemonVersion.slice(0, 40)
      : null;
  let providers: string[] = [];
  if (running) {
    const fromStatus = status
      ? parseProvidersFromStatus(status.providers)
      : null;
    if (fromStatus !== null) providers = fromStatus;
    else {
      const listResult = run('paseo', ['provider', 'ls', '--json'], {
        timeoutMs: 10_000,
      });
      if (listResult.code === 0)
        providers = parseProvidersFromList(parseJson(listResult.stdout));
    }
  }
  return {
    installed: true,
    version,
    running,
    daemonVersion,
    providers,
    usable: running && providers.length > 0,
  };
}

function nonEmptyFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > 2;
  } catch {
    return false;
  }
}

/**
 * Whether Claude Code has any local configuration or API key in this home.
 * Running `claude auth status --json` against an empty `$HOME` initializes
 * `.claude.json` and `.claude/backups/`, so skip it when no config or key
 * exists (in which case Claude cannot be signed in).
 */
function hasClaudeState(env: NodeJS.ProcessEnv, userHome: string): boolean {
  if (env.ANTHROPIC_API_KEY?.trim()) return true;
  if (env.CLAUDE_CONFIG_DIR && existsSync(env.CLAUDE_CONFIG_DIR)) return true;
  if (!userHome) return false;
  return (
    existsSync(join(userHome, '.claude.json')) ||
    existsSync(join(userHome, '.claude'))
  );
}

/** Detect one provider CLI (`claude`, `codex` or `gemini`) and whether it is logged in. */
export function probeProviderCli(
  cli: ProviderCli,
  run: Runner,
  env: NodeJS.ProcessEnv,
  userHome: string,
): ProviderCliDetection {
  const versionResult = run(cli, ['--version'], { timeoutMs: 10_000 });
  if (versionResult.code !== 0)
    return {
      cli,
      installed: false,
      version: null,
      loggedIn: false,
      detail: 'not installed',
    };
  const version =
    firstLine(versionResult.stdout) ?? firstLine(versionResult.stderr);
  switch (cli) {
    case 'claude': {
      if (!hasClaudeState(env, userHome))
        return {
          cli,
          installed: true,
          version,
          loggedIn: false,
          detail: 'not logged in (run `claude auth login`)',
        };
      const auth = run('claude', ['auth', 'status', '--json'], {
        timeoutMs: 10_000,
      });
      const parsed = auth.code === 0 ? asRecord(parseJson(auth.stdout)) : null;
      const loggedIn = parsed?.loggedIn === true;
      const method =
        loggedIn &&
        typeof parsed?.authMethod === 'string' &&
        SAFE_METHOD.test(parsed.authMethod)
          ? ` (${parsed.authMethod})`
          : '';
      return {
        cli,
        installed: true,
        version,
        loggedIn,
        detail: loggedIn
          ? `logged in${method}`
          : 'not logged in (run `claude auth login`)',
      };
    }
    case 'codex': {
      const auth = run('codex', ['login', 'status'], { timeoutMs: 10_000 });
      const text = `${auth.stdout}\n${auth.stderr}`;
      const loggedIn =
        auth.code === 0 &&
        /\blogged in\b/i.test(text) &&
        !/\bnot logged in\b/i.test(text);
      return {
        cli,
        installed: true,
        version,
        loggedIn,
        detail: loggedIn ? 'logged in' : 'not logged in (run `codex login`)',
      };
    }
    case 'gemini': {
      const hasEnvKey = Boolean(
        env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim(),
      );
      const hasCreds =
        userHome !== '' &&
        (nonEmptyFile(join(userHome, '.gemini', 'oauth_creds.json')) ||
          nonEmptyFile(join(userHome, '.gemini', 'google_accounts.json')));
      const loggedIn = hasEnvKey || hasCreds;
      return {
        cli,
        installed: true,
        version,
        loggedIn,
        detail: loggedIn
          ? hasEnvKey
            ? 'logged in (API key)'
            : 'logged in'
          : 'not logged in (run `gemini` to sign in or set GEMINI_API_KEY)',
      };
    }
  }
}

export function probeRuntimes(
  run: Runner,
  env: NodeJS.ProcessEnv,
  userHome: string,
): RuntimeProbe {
  const paseo = probePaseo(run);
  const clis = PROVIDER_CLIS.map((cli) =>
    probeProviderCli(cli, run, env, userHome),
  );
  return {
    paseo,
    clis,
    standaloneUsable: clis.some((one) => one.installed && one.loggedIn),
  };
}

/** Crewmill quota accounts available through Paseo's enabled providers. */
export function paseoAccountsFor(providers: readonly string[]): string[] {
  const accounts: string[] = [];
  const add = (account: string) => {
    if (KNOWN_ACCOUNTS.includes(account) && !accounts.includes(account))
      accounts.push(account);
  };
  for (const provider of providers) {
    if (provider === 'antigravity') {
      add(ANTIGRAVITY_CLAUDE);
      add(ANTIGRAVITY_GEMINI);
    } else {
      add(provider);
    }
  }
  return accounts;
}

/** Crewmill quota accounts available through logged-in standalone CLIs. */
export function standaloneAccountsFor(
  clis: readonly ProviderCliDetection[],
): string[] {
  return clis
    .filter((one) => one.installed && one.loggedIn)
    .map((one) => one.cli);
}

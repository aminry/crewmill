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
import { probePaseo, type PaseoDetection } from '../runtime/paseo.ts';
import { knownVersion } from '../runtime/standalone/adapter.ts';
import { hasAntigravityLogin } from '../runtime/standalone/antigravity.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';

export { probePaseo, type PaseoDetection };

export const PROVIDER_CLIS = ['claude', 'codex', 'agy', 'gemini'] as const;
export type ProviderCli = (typeof PROVIDER_CLIS)[number];

/**
 * The standalone runtime's provider each CLI runs, or null for one it has no
 * adapter for yet: Antigravity's `agy` runs the factory's Gemini entries, and
 * the Gemini CLI (`gemini`) has no adapter.
 */
export const CLI_PROVIDER: Record<ProviderCli, string | null> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  gemini: null,
};

export interface ProviderCliDetection {
  cli: ProviderCli;
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  detail: string;
  /** The standalone provider this CLI runs, or null when no adapter runs it. */
  provider: string | null;
  /**
   * Whether the standalone adapter was checked against this version's
   * `major.minor` line; null when no adapter runs the CLI or its version is unread.
   */
  knownVersion: boolean | null;
  /** The `major.minor` lines the adapter knows, empty without one. */
  knownVersions: string[];
  /**
   * Why the standalone adapter runs no turn of this CLI on this Mac (the
   * adapter's host refusal), or null when it can or no adapter runs it.
   */
  standaloneRefusal: string | null;
}

export interface RuntimeProbe {
  paseo: PaseoDetection;
  clis: ProviderCliDetection[];
  standaloneUsable: boolean;
}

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

/** Detect one provider CLI (`claude`, `codex`, `agy` or `gemini`) and whether it is logged in. */
export function probeProviderCli(
  cli: ProviderCli,
  run: Runner,
  env: NodeJS.ProcessEnv,
  userHome: string,
): ProviderCliDetection {
  const detection = detectProviderCli(cli, run, env, userHome);
  const provider = CLI_PROVIDER[cli];
  const adapter = provider ? STANDALONE_ADAPTERS[provider] : undefined;
  const version =
    adapter && detection.version ? adapter.version(detection.version) : null;
  return {
    ...detection,
    provider: adapter ? provider : null,
    knownVersion: adapter && version ? knownVersion(adapter, version) : null,
    knownVersions: adapter ? [...adapter.knownVersions] : [],
    standaloneRefusal:
      adapter && detection.installed
        ? adapter.hostRefusal({ ...env, HOME: userHome })
        : null,
  };
}

function detectProviderCli(
  cli: ProviderCli,
  run: Runner,
  env: NodeJS.ProcessEnv,
  userHome: string,
): Omit<
  ProviderCliDetection,
  'provider' | 'knownVersion' | 'knownVersions' | 'standaloneRefusal'
> {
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
    case 'agy': {
      // `agy usage` writes Antigravity's state folders into a home with no
      // sign-in, so it runs only when the sign-in token is there.
      if (!hasAntigravityLogin(userHome))
        return {
          cli,
          installed: true,
          version,
          loggedIn: false,
          detail: 'not logged in (run `agy` to sign in)',
        };
      // It reads the account's quota, and asks to sign in without one.
      const usage = run('agy', ['usage'], { timeoutMs: 30_000 });
      const text = `${usage.stdout}\n${usage.stderr}`;
      const loggedIn =
        usage.code === 0 &&
        /Limit Remaining/i.test(text) &&
        !/sign in/i.test(text);
      return {
        cli,
        installed: true,
        version,
        loggedIn,
        detail: loggedIn ? 'logged in' : 'not logged in (run `agy` to sign in)',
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
    standaloneUsable: clis.some(standaloneRuns),
  };
}

/**
 * Whether the standalone runtime can run this CLI's sessions: it has an
 * adapter, is installed and logged in, and its adapter refuses nothing here.
 */
export function standaloneRuns(one: ProviderCliDetection): boolean {
  return (
    one.provider !== null &&
    one.installed &&
    one.loggedIn &&
    one.standaloneRefusal === null
  );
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

/**
 * Crewmill quota accounts available through logged-in standalone CLIs: a CLI
 * with no adapter (`gemini`) or one its adapter refuses gives none, and `agy`
 * gives both Antigravity pools.
 */
export function standaloneAccountsFor(
  clis: readonly ProviderCliDetection[],
): string[] {
  return paseoAccountsFor(
    clis.flatMap((one) =>
      standaloneRuns(one) && one.provider ? [one.provider] : [],
    ),
  );
}

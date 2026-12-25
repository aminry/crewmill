// The `prerequisites` setup step (docs/plans/easy-setup-and-runtimes.md,
// "The steps"): checks macOS, Git, the Node version in `.nvmrc`, pnpm, Python 3
// and `gh` with its login and scopes. Every missing or outdated tool is
// reported with its install command (Homebrew where it applies), and install
// commands run only when `--yes` is passed.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Runner } from '../../runner.ts';
import { shellLine } from '../changes.ts';
import {
  performAll,
  type Change,
  type Check,
  type SetupContext,
  type SetupStep,
} from '../step.ts';

const DEFAULT_NVMRC = fileURLToPath(
  new URL('../../../../.nvmrc', import.meta.url),
);
export const REQUIRED_GH_SCOPES = ['repo', 'workflow', 'read:org'] as const;

export interface ToolStatus {
  name: string;
  ok: boolean;
  installed: boolean;
  version: string | null;
  required?: string;
  installCommand: { command: string; args: string[] } | null;
  detail: string;
}

export interface GhAuthStatus {
  checked: boolean;
  loggedIn: boolean;
  scopes: string[] | null;
  missingScopes: string[];
  detail: string;
}

export interface PrerequisitesFacts {
  macos: {
    ok: boolean;
    platform: string;
    version: string | null;
  };
  brew: {
    installed: boolean;
    version: string | null;
  };
  tools: {
    git: ToolStatus;
    node: ToolStatus;
    pnpm: ToolStatus;
    python3: ToolStatus;
    gh: ToolStatus;
  };
  ghAuth: GhAuthStatus;
}

export interface PrerequisitesStepOptions {
  platform?: NodeJS.Platform;
  nvmrcPath?: string;
  requiredScopes?: readonly string[];
}

type Semver = readonly [number, number, number];

export function parseSemver(text: string): Semver | null {
  const match = /\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')];
}

export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

function readNvmrc(path: string): string {
  const raw = readFileSync(path, 'utf8').trim().replace(/^v/, '');
  if (!parseSemver(raw))
    throw new Error(`prerequisites: ${path} does not hold a Node version`);
  return raw;
}

function versionOf(
  run: Runner,
  command: string,
  args = ['--version'],
  env?: NodeJS.ProcessEnv,
): {
  installed: boolean;
  version: string | null;
} {
  const result = run(command, args, {
    timeoutMs: 10_000,
    ...(env ? { env } : {}),
  });
  if (result.code !== 0) return { installed: false, version: null };
  const text = `${result.stdout}\n${result.stderr}`;
  const semver = parseSemver(text);
  if (semver) return { installed: true, version: semver.join('.') };
  const first = text
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  return { installed: true, version: first ? first.slice(0, 60) : null };
}

/** Parse `gh auth status` output without retaining or echoing any token. */
export function parseGhAuthStatus(
  stdout: string,
  stderr: string,
  code: number,
  requiredScopes: readonly string[],
): GhAuthStatus {
  const combined = `${stdout}\n${stderr}`;
  const blocks = combined.split(
    /(?=✓\s+Logged in to github\.com\b|Logged in to github\.com\b)/,
  );
  const githubBlocks = blocks.filter((block) =>
    /Logged in to github\.com\b/.test(block),
  );
  if (githubBlocks.length === 0) {
    return {
      checked: true,
      loggedIn: false,
      scopes: null,
      missingScopes: [...requiredScopes],
      detail: `not logged in (run: gh auth login -h github.com -s ${requiredScopes.join(',')})`,
    };
  }
  // Prefer the active account block when multiple accounts are signed in.
  const active =
    githubBlocks.find((block) => /Active account:\s*true\b/i.test(block)) ??
    githubBlocks[0]!;
  const scopesMatch = /Token scopes:\s*(.+)/i.exec(active);
  if (!scopesMatch) {
    return {
      checked: true,
      loggedIn: code === 0,
      scopes: null,
      missingScopes: [],
      detail:
        code === 0
          ? 'logged in (token scopes not reported)'
          : `not logged in (run: gh auth login -h github.com -s ${requiredScopes.join(',')})`,
    };
  }
  const scopes = [
    ...scopesMatch[1]!.matchAll(/'([^']+)'|"([^"]+)"|([A-Za-z0-9:_-]+)/g),
  ]
    .map((match) => match[1] ?? match[2] ?? match[3]!)
    .filter((token) => token.length > 0);
  const missingScopes = requiredScopes.filter(
    (scope) => !scopes.includes(scope),
  );
  return {
    checked: true,
    loggedIn: true,
    scopes,
    missingScopes,
    detail:
      missingScopes.length === 0
        ? `logged in (scopes: ${scopes.join(', ')})`
        : `missing scopes ${missingScopes.join(', ')} (run: gh auth refresh -h github.com -s ${missingScopes.join(',')})`,
  };
}

function formatInstall(
  cmd: { command: string; args: string[] } | null,
): string {
  return cmd ? shellLine(cmd.command, cmd.args) : '';
}

function detectAll(
  context: SetupContext,
  options: PrerequisitesStepOptions,
): { facts: PrerequisitesFacts; lines: string[] } {
  const platform = options.platform ?? process.platform;
  const requiredNode = readNvmrc(options.nvmrcPath ?? DEFAULT_NVMRC);
  const requiredNodeSemver = parseSemver(requiredNode)!;
  const requiredScopes = options.requiredScopes ?? REQUIRED_GH_SCOPES;

  const isMac = platform === 'darwin';
  let macVersion: string | null = null;
  if (isMac) {
    const sw = context.run('sw_vers', ['-productVersion'], {
      timeoutMs: 10_000,
    });
    macVersion = sw.code === 0 ? sw.stdout.trim() || null : null;
  }
  const macos = { ok: isMac, platform, version: macVersion };

  // Point Homebrew's cache at /dev/null so `brew --version` writes nothing under $HOME.
  const brewProbe = isMac
    ? versionOf(context.run, 'brew', ['--version'], {
        ...context.env,
        HOMEBREW_CACHE: '/dev/null',
        HOMEBREW_NO_AUTO_UPDATE: '1',
      })
    : { installed: false, version: null };

  const simpleTool = (
    name: string,
    brewFormula: string,
    checkVersion?: (version: string | null) => { ok: boolean; note?: string },
    env?: NodeJS.ProcessEnv,
  ): ToolStatus => {
    const probe = versionOf(context.run, name, ['--version'], env);
    const install = { command: 'brew', args: ['install', brewFormula] };
    if (!probe.installed) {
      return {
        name,
        ok: false,
        installed: false,
        version: null,
        installCommand: install,
        detail: `missing (install: ${formatInstall(install)})`,
      };
    }
    const checked = checkVersion ? checkVersion(probe.version) : { ok: true };
    if (!checked.ok) {
      const upgrade = { command: 'brew', args: ['upgrade', brewFormula] };
      return {
        name,
        ok: false,
        installed: true,
        version: probe.version,
        installCommand: upgrade,
        detail: `${probe.version ?? 'unknown'}${checked.note ? `, ${checked.note}` : ''} (install: ${formatInstall(upgrade)})`,
      };
    }
    return {
      name,
      ok: true,
      installed: true,
      version: probe.version,
      installCommand: null,
      detail: `${probe.version ?? 'installed'}${checked.note ? ` (${checked.note})` : ''}`,
    };
  };

  const git = simpleTool('git', 'git');
  const nodeProbe = versionOf(context.run, 'node');
  const nodeSemver = nodeProbe.version ? parseSemver(nodeProbe.version) : null;
  const nodeOk =
    nodeProbe.installed &&
    nodeSemver !== null &&
    compareSemver(nodeSemver, requiredNodeSemver) >= 0;
  const nodeInstall = nodeProbe.installed
    ? { command: 'brew', args: ['upgrade', 'node'] }
    : { command: 'brew', args: ['install', 'node'] };
  const node: ToolStatus = {
    name: 'node',
    ok: nodeOk,
    installed: nodeProbe.installed,
    version: nodeProbe.version,
    required: requiredNode,
    installCommand: nodeOk ? null : nodeInstall,
    detail: nodeOk
      ? `${nodeProbe.version} (meets .nvmrc ${requiredNode})`
      : nodeProbe.installed
        ? `${nodeProbe.version ?? 'unknown'}, requires >= ${requiredNode} from .nvmrc (install: ${formatInstall(nodeInstall)})`
        : `missing, requires >= ${requiredNode} from .nvmrc (install: ${formatInstall(nodeInstall)})`,
  };
  // Disable Corepack network downloads and pnpm auto-download so probing stays read-only.
  const userHome = context.env.HOME || homedir();
  const hasCorepackCache =
    Boolean(
      context.env.COREPACK_HOME && existsSync(context.env.COREPACK_HOME),
    ) ||
    existsSync(join(userHome, '.cache', 'node', 'corepack')) ||
    existsSync(join(userHome, 'Library', 'Caches', 'node', 'corepack'));
  const pnpm = simpleTool('pnpm', 'pnpm', undefined, {
    ...context.env,
    COREPACK_ENABLE_NETWORK: '0',
    ...(hasCorepackCache ? {} : { COREPACK_HOME: '/dev/null' }),
    npm_config_manage_package_manager_versions: 'false',
  });
  const python3 = simpleTool('python3', 'python3', (version) => {
    const semver = version ? parseSemver(version) : null;
    return semver && semver[0] === 3
      ? { ok: true }
      : { ok: false, note: 'requires Python 3' };
  });
  const gh = simpleTool('gh', 'gh');

  let ghAuth: GhAuthStatus;
  if (!gh.ok) {
    ghAuth = {
      checked: false,
      loggedIn: false,
      scopes: null,
      missingScopes: [...requiredScopes],
      detail: `skipped (install gh first, then run: gh auth login -h github.com -s ${requiredScopes.join(',')})`,
    };
  } else {
    const authResult = context.run('gh', ['auth', 'status'], {
      timeoutMs: 10_000,
    });
    ghAuth = parseGhAuthStatus(
      authResult.stdout,
      authResult.stderr,
      authResult.code,
      requiredScopes,
    );
  }

  const facts: PrerequisitesFacts = {
    macos,
    brew: brewProbe,
    tools: { git, node, pnpm, python3, gh },
    ghAuth,
  };
  const lines = [
    macos.ok
      ? `macOS: ${macos.version ?? 'detected'}`
      : `macOS: unsupported platform ${macos.platform}`,
    `homebrew: ${brewProbe.installed ? (brewProbe.version ?? 'installed') : 'not installed'}`,
    `git: ${git.detail}`,
    `node: ${node.detail}`,
    `pnpm: ${pnpm.detail}`,
    `python3: ${python3.detail}`,
    `gh: ${gh.detail}`,
    `gh auth: ${ghAuth.detail}`,
  ];
  return { facts, lines };
}

export function createPrerequisitesStep(
  options: PrerequisitesStepOptions = {},
): SetupStep<PrerequisitesFacts> {
  const requiredScopes = options.requiredScopes ?? REQUIRED_GH_SCOPES;
  return {
    id: 'prerequisites',
    title: 'macOS, Git, Node, pnpm, Python 3 and the GitHub CLI',

    async detect(context) {
      return detectAll(context, options);
    },

    questions: () => [],

    plan(detected) {
      const { macos, brew, tools, ghAuth } = detected.facts;
      const changes: Change[] = [];
      if (!macos.ok) {
        changes.push({
          kind: 'manual',
          summary: `macOS is required (found ${macos.platform})`,
          instructions: ['Run Crewmill setup on macOS.'],
        });
      }
      const list = [tools.git, tools.node, tools.pnpm, tools.python3, tools.gh];
      for (const tool of list) {
        if (tool.ok || !tool.installCommand) continue;
        if (macos.ok && brew.installed) {
          changes.push({
            kind: 'command',
            summary: tool.installed
              ? `upgrade ${tool.name}`
              : `install ${tool.name}`,
            command: tool.installCommand.command,
            args: tool.installCommand.args,
            requireYes: true,
          });
        } else {
          changes.push({
            kind: 'manual',
            summary: tool.installed
              ? `upgrade ${tool.name}`
              : `install ${tool.name}`,
            instructions: [
              ...(macos.ok
                ? ['Install Homebrew from https://brew.sh, then run:']
                : []),
              `Run: ${formatInstall(tool.installCommand)}`,
            ],
          });
        }
      }
      if (tools.gh.ok && !ghAuth.loggedIn) {
        changes.push({
          kind: 'manual',
          summary: 'sign in to the GitHub CLI',
          instructions: [
            `Run: gh auth login -h github.com -s ${requiredScopes.join(',')}`,
          ],
        });
      } else if (tools.gh.ok && ghAuth.missingScopes.length > 0) {
        changes.push({
          kind: 'manual',
          summary: `add required GitHub CLI scopes (${ghAuth.missingScopes.join(', ')})`,
          instructions: [
            `Run: gh auth refresh -h github.com -s ${ghAuth.missingScopes.join(',')}`,
          ],
        });
      }
      return changes;
    },

    apply: performAll,

    async verify(context) {
      const { facts } = detectAll(context, options);
      const checks: Check[] = [
        {
          name: 'macOS',
          ok: facts.macos.ok,
          lines: [
            facts.macos.ok
              ? `macOS: ${facts.macos.version ?? 'detected'}`
              : `macOS: unsupported platform ${facts.macos.platform}`,
          ],
          ...(facts.macos.ok ? {} : { fix: 'Run Crewmill on macOS.' }),
        },
      ];
      for (const tool of [
        facts.tools.git,
        facts.tools.node,
        facts.tools.pnpm,
        facts.tools.python3,
        facts.tools.gh,
      ]) {
        checks.push({
          name: tool.name,
          ok: tool.ok,
          lines: [`${tool.name}: ${tool.detail}`],
          ...(tool.ok
            ? {}
            : {
                fix: tool.installCommand
                  ? `run ${formatInstall(tool.installCommand)} (or re-run crewmill setup --yes)`
                  : `install ${tool.name}`,
              }),
        });
      }
      const authOk =
        facts.tools.gh.ok &&
        facts.ghAuth.loggedIn &&
        facts.ghAuth.missingScopes.length === 0;
      checks.push({
        name: 'gh auth',
        ok: authOk,
        lines: [`gh auth: ${facts.ghAuth.detail}`],
        ...(authOk
          ? {}
          : {
              fix: !facts.ghAuth.loggedIn
                ? `run gh auth login -h github.com -s ${requiredScopes.join(',')}`
                : `run gh auth refresh -h github.com -s ${facts.ghAuth.missingScopes.join(',')}`,
            }),
      });
      return checks;
    },
  };
}

export const prerequisitesStep = createPrerequisitesStep();

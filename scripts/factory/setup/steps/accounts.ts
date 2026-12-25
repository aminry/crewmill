// The `accounts` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps"): detects the provider accounts the active runtime can use and their
// quota readings, asks for a routing preset (or custom provider assignment for
// lead, builders and reviewers), previews the exact routing patch and applies
// it through `crewmill config apply`.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  ownProjectRevision,
  productDirectory,
} from '../../project-bootstrap.ts';
import { loadProjectSnapshot } from '../../project-file.ts';
import {
  effectiveProjectConfig,
  operationsPath,
  readOperations,
  routingSettings,
} from '../../project-operations.ts';
import { createPaseoRuntime } from '../../runtime/paseo.ts';
import type { RuntimeKind } from '../../runtime/runtime.ts';
import {
  installationSettingsPath,
  isRuntimeKind,
  readInstallationSettings,
} from '../../runtime/settings.ts';
import { readUsage, type Reading } from '../../usage.ts';
import {
  paseoAccountsFor,
  probeRuntimes,
  standaloneAccountsFor,
} from '../probes.ts';
import {
  performAll,
  type Answers,
  type AnswerValue,
  type Change,
  type Check,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';

const APP_ROOT = resolve(
  fileURLToPath(new URL('../../../..', import.meta.url)),
);
const DEFAULT_FACTORY_CLI = fileURLToPath(
  new URL('../../factory.ts', import.meta.url),
);

export const ROUTING_PATCH_FILE = 'setup-routing-patch.json';
export const ROUTING_REASON = 'Configure routing from crewmill setup';

export interface RoutingSlice {
  preferred: string[];
  reserved: Record<string, string[]>;
  builderLastResort: string[];
}

export interface ProjectRolesInfo {
  desk: string;
  g5: string;
  g6: string;
  builders: string[];
}

export interface AccountsFacts {
  recordedRuntime: RuntimeKind | null;
  inferredRuntime: RuntimeKind | null;
  accountsByRuntime: {
    paseo: string[];
    standalone: string[];
  };
  readings: Reading[];
  projectConfigured: boolean;
  projectError: string | null;
  roles: ProjectRolesInfo | null;
  currentRouting: RoutingSlice | null;
  hasRoutingOverride: boolean;
  patchPath: string | null;
}

export interface AccountsStepOptions {
  userHome?: string;
  now?: () => Date;
  factoryCli?: string;
  productDir?: string;
}

function canonicalRouting(slice: RoutingSlice): RoutingSlice {
  const reserved: Record<string, string[]> = {};
  for (const key of Object.keys(slice.reserved).sort()) {
    const roles = slice.reserved[key]!;
    if (roles.length) reserved[key] = [...roles];
  }
  return {
    preferred: [...slice.preferred],
    reserved,
    builderLastResort: [...slice.builderLastResort],
  };
}

function mergeActiveReadings(
  cached: readonly Reading[],
  fresh: readonly Reading[],
  now: Date,
): Reading[] {
  const at = now.toISOString();
  const latest = new Map<string, Reading>();
  for (const one of [...cached, ...fresh]) {
    if (one.observedAt > at || one.resetsAt <= at) continue;
    const key = `${one.account}/${one.window}`;
    const prev = latest.get(key);
    if (!prev || one.observedAt > prev.observedAt) latest.set(key, one);
  }
  return [...latest.values()].sort(
    (a, b) =>
      a.account.localeCompare(b.account) || a.window.localeCompare(b.window),
  );
}

function formatReading(one: Reading): string {
  return `${one.window} ${Number(one.usedPct.toFixed(1))}% used (resets ${one.resetsAt})`;
}

function readProjectRouting(
  context: SetupContext,
  options: AccountsStepOptions,
): {
  projectConfigured: boolean;
  projectError: string | null;
  roles: ProjectRolesInfo | null;
  currentRouting: RoutingSlice | null;
  hasRoutingOverride: boolean;
} {
  try {
    const dir = options.productDir
      ? resolve(options.productDir)
      : productDirectory(APP_ROOT, context.env);
    const { config: defaults } = loadProjectSnapshot(
      dir,
      ownProjectRevision(dir, APP_ROOT),
    );
    const opsRoot = context.home
      ? resolve(context.env.FACTORY_INSTALLATION_HOME || context.home)
      : '';
    const overrides = opsRoot
      ? readOperations(
          operationsPath(opsRoot, defaults.product.repo),
          join(context.home, 'events.jsonl'),
        )
      : {};
    const effective = effectiveProjectConfig(defaults, overrides);
    const routing = routingSettings(effective.usage);
    return {
      projectConfigured: true,
      projectError: null,
      roles: {
        desk: effective.task.desk,
        g5: effective.review.roles.g5.label,
        g6: effective.review.roles.g6.label,
        builders: effective.builderSeats.map((seat) => seat.role),
      },
      currentRouting: canonicalRouting({
        preferred: [...routing.preferred],
        reserved: routing.reserved,
        builderLastResort: [...routing.builderLastResort],
      }),
      hasRoutingOverride: Object.hasOwn(overrides, 'routingPolicy'),
    };
  } catch (error) {
    return {
      projectConfigured: false,
      projectError: (error as Error).message,
      roles: null,
      currentRouting: null,
      hasRoutingOverride: false,
    };
  }
}

function detectAccounts(
  context: SetupContext,
  options: AccountsStepOptions,
): { facts: AccountsFacts; lines: string[] } {
  const now = (options.now ?? (() => new Date()))();
  const userHome = options.userHome ?? context.env.HOME ?? homedir();
  const recordedRuntime =
    context.home && existsSync(installationSettingsPath(context.home))
      ? readInstallationSettings(context.home).runtime
      : null;
  const probe = probeRuntimes(context.run, context.env, userHome);
  const paseoAccounts = paseoAccountsFor(probe.paseo.providers);
  const standaloneAccounts = standaloneAccountsFor(probe.clis);
  const inferredRuntime: RuntimeKind | null =
    recordedRuntime ??
    (probe.paseo.usable
      ? 'paseo'
      : probe.standaloneUsable
        ? 'standalone'
        : null);

  let freshReadings: Reading[] = [];
  if (probe.paseo.usable) {
    try {
      freshReadings = createPaseoRuntime(context.run).usage();
    } catch {
      // Paseo usage may be unavailable; keep cached readings only.
    }
  }
  const cachedReadings = context.home ? readUsage(context.home, now) : [];
  const readings = mergeActiveReadings(cachedReadings, freshReadings, now);

  const project = readProjectRouting(context, options);
  const activeAccounts =
    inferredRuntime === 'standalone'
      ? standaloneAccounts
      : inferredRuntime === 'paseo'
        ? paseoAccounts
        : [];
  const lines: string[] = [
    `active runtime: ${inferredRuntime ?? 'none'}`,
    `available accounts: ${activeAccounts.length ? activeAccounts.join(', ') : 'none'}`,
  ];
  for (const account of activeAccounts) {
    const accountReadings = readings.filter((one) => one.account === account);
    lines.push(
      `account ${account}: ${accountReadings.length ? accountReadings.map(formatReading).join(' | ') : 'no quota reading'}`,
    );
  }
  if (project.currentRouting) {
    const reservedText = Object.entries(project.currentRouting.reserved)
      .map(([account, roles]) => `${account}->${roles.join(',')}`)
      .join('; ');
    lines.push(
      `routing: preferred=[${project.currentRouting.preferred.join(', ')}]` +
        (reservedText ? `, reserved={${reservedText}}` : '') +
        (project.currentRouting.builderLastResort.length
          ? `, builderLastResort=[${project.currentRouting.builderLastResort.join(', ')}]`
          : ''),
    );
  } else if (project.projectError) {
    lines.push(`routing: unavailable (${project.projectError})`);
  }

  return {
    facts: {
      recordedRuntime,
      inferredRuntime,
      accountsByRuntime: {
        paseo: paseoAccounts,
        standalone: standaloneAccounts,
      },
      readings,
      projectConfigured: project.projectConfigured,
      projectError: project.projectError,
      roles: project.roles,
      currentRouting: project.currentRouting,
      hasRoutingOverride: project.hasRoutingOverride,
      patchPath: context.home ? join(context.home, ROUTING_PATCH_FILE) : null,
    },
    lines,
  };
}

function effectiveRuntime(
  facts: AccountsFacts,
  answers: Answers,
): RuntimeKind | null {
  if (isRuntimeKind(answers.runtime)) return answers.runtime;
  return facts.recordedRuntime ?? facts.inferredRuntime;
}

function accountsForAnswers(facts: AccountsFacts, answers: Answers): string[] {
  const runtime = effectiveRuntime(facts, answers);
  if (!runtime) return [];
  return facts.accountsByRuntime[runtime];
}

/** Pick the primary account for lead and reviewers (avoiding Codex when another is present). */
function primaryReviewAccount(accounts: readonly string[]): string {
  for (const candidate of ['claude', 'antigravity-claude']) {
    if (accounts.includes(candidate)) return candidate;
  }
  return accounts.find((account) => account !== 'codex') ?? accounts[0]!;
}

function reviewCapableAccounts(accounts: readonly string[]): string[] {
  const nonCodex = accounts.filter((account) => account !== 'codex');
  return nonCodex.length ? nonCodex : [...accounts];
}

interface CustomProviders {
  lead: string;
  builders: string[];
  reviewers: string[];
}

function parseProvidersObject(
  value: AnswerValue | undefined,
  accounts: readonly string[],
): CustomProviders | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { lead, builders, reviewers } = value;
  if (typeof lead !== 'string' || !accounts.includes(lead)) return null;
  const validList = (list: unknown): list is string[] =>
    Array.isArray(list) &&
    list.length > 0 &&
    list.every((item) => typeof item === 'string' && accounts.includes(item));
  if (!validList(builders) || !validList(reviewers)) return null;
  return {
    lead,
    builders: [...new Set(builders)],
    reviewers: [...new Set(reviewers)],
  };
}

function routingFromCustom(
  custom: CustomProviders,
  accounts: readonly string[],
  roles: ProjectRolesInfo,
): RoutingSlice {
  const preferred = [
    ...new Set([custom.lead, ...custom.reviewers, ...custom.builders]),
  ];
  const allRoles = [roles.desk, roles.g5, roles.g6, ...roles.builders];
  const reserved: Record<string, string[]> = {};
  for (const account of accounts) {
    const allowed: string[] = [];
    if (custom.lead === account) allowed.push(roles.desk);
    if (custom.reviewers.includes(account)) {
      allowed.push(roles.g5);
      if (account !== 'codex') allowed.push(roles.g6);
    }
    if (custom.builders.includes(account)) allowed.push(...roles.builders);
    const uniqueAllowed = [...new Set(allowed)];
    // Restrict accounts assigned to a non-empty strict subset of roles.
    if (
      uniqueAllowed.length > 0 &&
      uniqueAllowed.length < new Set(allRoles).size
    ) {
      reserved[account] = uniqueAllowed;
    }
  }
  return canonicalRouting({
    preferred,
    reserved,
    builderLastResort: [],
  });
}

function preferredBalanced(accounts: readonly string[]): string[] {
  const preferred = ['claude', 'antigravity-claude'].filter((account) =>
    accounts.includes(account),
  );
  return preferred.length ? preferred : [...accounts];
}

function routingForPreset(
  preset: string,
  accounts: readonly string[],
  roles: ProjectRolesInfo,
  answers: Answers,
): RoutingSlice | null {
  const primary = primaryReviewAccount(accounts);
  switch (preset) {
    case 'balanced':
      return canonicalRouting({
        preferred: preferredBalanced(accounts),
        reserved: {},
        builderLastResort: [],
      });
    case 'protect-reviews':
      return canonicalRouting({
        preferred: preferredBalanced(accounts),
        reserved: {},
        builderLastResort: [primary],
      });
    case 'dedicated-reviews':
      return canonicalRouting({
        preferred: preferredBalanced(accounts),
        reserved: { [primary]: [roles.desk, roles.g5, roles.g6] },
        builderLastResort: [],
      });
    case 'custom': {
      const lead = answers['providers.lead'];
      const builders = answers['providers.builders'];
      const reviewers = answers['providers.reviewers'];
      const parsed = parseProvidersObject(
        {
          lead: lead ?? null,
          builders: builders ?? null,
          reviewers: reviewers ?? null,
        },
        accounts,
      );
      return parsed ? routingFromCustom(parsed, accounts, roles) : null;
    }
    default:
      return null;
  }
}

function validateAccountList(
  value: AnswerValue,
  accounts: readonly string[],
): string | undefined {
  if (!Array.isArray(value) || value.length === 0)
    return `choose at least one of ${accounts.join(', ')}`;
  const invalid = value.filter(
    (item) => typeof item !== 'string' || !accounts.includes(item),
  );
  if (invalid.length)
    return `each account must be one of ${accounts.join(', ')}`;
  return undefined;
}

export function createAccountsStep(
  options: AccountsStepOptions = {},
): SetupStep<AccountsFacts> {
  const factoryCli = options.factoryCli ?? DEFAULT_FACTORY_CLI;
  return {
    id: 'accounts',
    title: 'provider accounts, quota readings and routing settings',

    async detect(context) {
      return detectAccounts(context, options);
    },

    questions(detected, answers) {
      const { facts } = detected;
      const accounts = accountsForAnswers(facts, answers);
      if (accounts.length === 0 || !facts.projectConfigured) return [];
      // Already configured through operating settings and no new selection was given.
      if (
        facts.hasRoutingOverride &&
        answers.routingPreset === undefined &&
        answers.providers === undefined
      )
        return [];
      // Accept a `providers: { lead, builders, reviewers }` block from an answers file directly.
      if (parseProvidersObject(answers.providers, accounts)) return [];

      const primary = primaryReviewAccount(accounts);
      const others = accounts.filter((account) => account !== primary);
      const canSeparate =
        accounts.length >= 2 && primary !== 'codex' && others.length > 0;
      const presetOptions: { value: string; label: string }[] = [
        {
          value: 'balanced',
          label: `Share all available accounts across lead, reviewers and builders (${accounts.join(', ')})`,
        },
        ...(canSeparate
          ? [
              {
                value: 'protect-reviews',
                label: `Keep ${primary} for lead and reviewers; builders prefer ${others.join(', ')} (${primary} as last resort)`,
              },
              {
                value: 'dedicated-reviews',
                label: `Reserve ${primary} exclusively for lead and reviewers; builders use ${others.join(', ')}`,
              },
            ]
          : []),
        ...(accounts.length >= 2
          ? [
              {
                value: 'custom',
                label:
                  'Choose providers for lead, builders and reviewers individually',
              },
            ]
          : []),
      ];

      const list: Question[] = [
        {
          id: 'routingPreset',
          prompt: 'Which routing preset should this installation use?',
          kind: 'choice',
          options: presetOptions,
          suggestion: 'balanced',
          reason: 'balances all available accounts by headroom',
        },
      ];

      if (answers.routingPreset === 'custom') {
        list.push(
          {
            id: 'providers.lead',
            prompt: 'Which provider account should serve the lead?',
            kind: 'choice',
            options: accounts.map((value) => ({ value, label: value })),
            suggestion: primary,
            reason: 'primary account for coordination and planning',
          },
          {
            id: 'providers.builders',
            prompt: `Which provider accounts should serve builders? (${accounts.join(', ')})`,
            kind: 'list',
            suggestion: [...accounts],
            reason: 'spreads builder sessions across available accounts',
            validate: (value) => validateAccountList(value, accounts),
          },
          {
            id: 'providers.reviewers',
            prompt: `Which provider accounts should serve reviewers? (${accounts.join(', ')}; G6 security reviews do not run on codex)`,
            kind: 'list',
            suggestion: reviewCapableAccounts(accounts),
            reason: 'keeps review gates on review-capable accounts',
            validate: (value) => validateAccountList(value, accounts),
          },
        );
      }
      return list;
    },

    plan(detected, answers) {
      const { facts } = detected;
      const accounts = accountsForAnswers(facts, answers);
      if (
        accounts.length === 0 ||
        !facts.projectConfigured ||
        !facts.roles ||
        !facts.patchPath
      )
        return [];

      const customFromObject = parseProvidersObject(
        answers.providers,
        accounts,
      );
      const desired = customFromObject
        ? routingFromCustom(customFromObject, accounts, facts.roles)
        : typeof answers.routingPreset === 'string'
          ? routingForPreset(
              answers.routingPreset,
              accounts,
              facts.roles,
              answers,
            )
          : null;
      if (!desired) return [];
      if (
        facts.currentRouting &&
        isDeepStrictEqual(canonicalRouting(facts.currentRouting), desired)
      )
        return [];

      const patch = { routingPolicy: desired };
      const changes: Change[] = [
        {
          kind: 'file',
          summary: 'write routing patch for crewmill config apply',
          path: facts.patchPath,
          content: `${JSON.stringify(patch, null, 2)}\n`,
          mode: 0o600,
        },
        {
          kind: 'command',
          summary: 'apply routing settings through crewmill config apply',
          command: process.execPath,
          args: [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            factoryCli,
            'config',
            'apply',
            '--file',
            facts.patchPath,
            '--reason',
            ROUTING_REASON,
          ],
        },
      ];
      return changes;
    },

    apply: performAll,

    async verify(context) {
      const { facts } = detectAccounts(context, options);
      const active =
        facts.inferredRuntime === 'standalone'
          ? facts.accountsByRuntime.standalone
          : facts.inferredRuntime === 'paseo'
            ? facts.accountsByRuntime.paseo
            : [];
      const checks: Check[] = [
        {
          name: 'provider accounts',
          ok: active.length > 0,
          lines: [
            active.length > 0
              ? `provider accounts (${facts.inferredRuntime}): ${active.join(', ')}`
              : 'provider accounts: none available for the active runtime',
          ],
          ...(active.length > 0
            ? {}
            : {
                fix: 'enable a provider in Paseo or sign in to a standalone provider CLI',
              }),
        },
      ];
      if (facts.projectConfigured && facts.currentRouting) {
        checks.push({
          name: 'routing settings',
          ok: true,
          lines: [
            `routing settings: preferred=[${facts.currentRouting.preferred.join(', ')}]`,
          ],
        });
      } else if (facts.projectError) {
        checks.push({
          name: 'routing settings',
          ok: false,
          lines: [`routing settings: ${facts.projectError}`],
          fix: 'configure a valid .factory/project.yml and run crewmill config show to check it',
        });
      }
      return checks;
    },
  };
}

export const accountsStep = createAccountsStep();

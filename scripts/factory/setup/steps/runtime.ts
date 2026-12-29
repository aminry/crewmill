// The `runtime` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps"): detects Paseo and its daemon plus each provider CLI (`claude`,
// `codex`, `agy`, `gemini`) with its login and whether the standalone
// runtime's adapter knows its version, offers only the runtimes usable on this
// Mac (suggesting Paseo when it is already running), and records the chosen
// runtime in `<home>/installation-settings.json`. On the standalone runtime,
// verify (and so the doctor) fails for a logged-in CLI whose version its
// adapter was not checked against (or could not be read), and for one its
// adapter refuses to run on this Mac (such as Antigravity with the operator's
// own MCP servers configured). When Paseo runs (or would run) the sessions,
// verify warns, without failing, for each provider whose Paseo sessions would
// load the operator's own MCP servers (`setup/user-mcp-servers.ts`).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  installationSettingsPath,
  installationSettingsText,
  isRuntimeKind,
  readInstallationSettings,
  type InboxAlerts,
  type RemoteHost,
} from '../../runtime/settings.ts';
import {
  IMPLEMENTED_RUNTIMES,
  type RuntimeKind,
} from '../../runtime/runtime.ts';
import {
  probeRuntimes,
  standaloneRuns,
  type PaseoDetection,
  type ProviderCliDetection,
} from '../probes.ts';
import {
  performAll,
  type Check,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';
import { versionIn } from '../../runtime/standalone/adapter.ts';
import { wrapperWarnings } from '../question-tools.ts';
import { paseoUserServerWarnings } from '../user-mcp-servers.ts';
import {
  REMOTE_SESSIONS_CHECK,
  remoteSessionsCheck,
} from '../remote-sessions.ts';

export interface RuntimeFacts {
  paseo: PaseoDetection;
  clis: ProviderCliDetection[];
  standaloneUsable: boolean;
  implementedRuntimes: RuntimeKind[];
  usableRuntimes: RuntimeKind[];
  recorded: RuntimeKind | null;
  /**
   * The remote hosts the settings list, which a recorded runtime keeps and
   * which only the standalone runtime runs, so Paseo is not offered beside them.
   */
  hosts: RemoteHost[];
  inboxAlerts?: InboxAlerts;
  settingsPath: string | null;
  /**
   * One warning per provider Paseo runs whose sessions would load the
   * operator's own MCP servers (or whose servers are unknown); empty when
   * Paseo is not usable.
   */
  paseoServerWarnings: string[];
  questionWarnings: string[];
}

export interface RuntimeStepOptions {
  userHome?: string;
  /** Runtimes whose adapter is implemented; defaults to IMPLEMENTED_RUNTIMES. */
  implementedRuntimes?: readonly RuntimeKind[];
}

function detectRuntime(
  context: SetupContext,
  options: RuntimeStepOptions,
): { facts: RuntimeFacts; lines: string[] } {
  const userHome = options.userHome ?? context.env.HOME ?? homedir();
  const implemented = [
    ...(options.implementedRuntimes ?? IMPLEMENTED_RUNTIMES),
  ];
  const probe = probeRuntimes(context.run, context.env, userHome);
  const settingsPath = context.home
    ? installationSettingsPath(context.home)
    : null;
  const settings =
    context.home && settingsPath && existsSync(settingsPath)
      ? readInstallationSettings(context.home)
      : null;
  const recorded = settings?.runtime ?? null;
  const hosts = settings?.hosts ?? [];
  const paseoUsable =
    probe.paseo.usable && implemented.includes('paseo') && !hosts.length;
  const standaloneUsable =
    probe.standaloneUsable && implemented.includes('standalone');
  const usableRuntimes: RuntimeKind[] = [
    ...(paseoUsable ? (['paseo'] as const) : []),
    ...(standaloneUsable ? (['standalone'] as const) : []),
  ];

  const loggedInClis = probe.clis.filter(standaloneRuns).map((one) => one.cli);
  const lines: string[] = [
    probe.paseo.installed
      ? probe.paseo.running
        ? `paseo: ${probe.paseo.version ?? 'installed'}, daemon running${probe.paseo.providers.length ? ` (providers: ${probe.paseo.providers.join(', ')})` : ' (no available providers)'}`
        : `paseo: ${probe.paseo.version ?? 'installed'}, daemon stopped (run \`paseo start\` to use Paseo)`
      : 'paseo: not installed',
    ...probe.clis.map((one) =>
      one.installed
        ? `${one.cli}: ${one.version ?? 'installed'}, ${one.detail}${adapterNote(one)}`
        : `${one.cli}: not installed${one.cli === 'gemini' ? ', ' + one.detail : ''}`,
    ),
    ...(probe.standaloneUsable && !implemented.includes('standalone')
      ? [
          `standalone: logged in (${loggedInClis.join(', ')}), not yet implemented in this version of Crewmill`,
        ]
      : []),
    ...(hosts.length && probe.paseo.usable && implemented.includes('paseo')
      ? [
          `paseo: not offered, since ${hosts.length === 1 ? 'a remote host is' : `${hosts.length} remote hosts are`} listed and only the standalone runtime runs sessions there`,
        ]
      : []),
    `usable runtimes: ${usableRuntimes.length ? usableRuntimes.join(', ') : 'none'}`,
    `recorded runtime: ${recorded ?? 'not set'}`,
  ];

  return {
    facts: {
      paseo: probe.paseo,
      clis: probe.clis,
      standaloneUsable,
      implementedRuntimes: implemented,
      usableRuntimes,
      recorded,
      hosts,
      ...(settings?.inboxAlerts ? { inboxAlerts: settings.inboxAlerts } : {}),
      settingsPath,
      questionWarnings: paseoUsable
        ? wrapperWarnings(
            probe.paseo.home ??
              context.env.PASEO_HOME ??
              join(userHome, '.paseo'),
            probe.paseo.providers,
          )
        : [],
      paseoServerWarnings: paseoUsable
        ? paseoUserServerWarnings(probe.paseo, context.env, userHome)
        : [],
    },
    lines,
  };
}

/** The versions an adapter knows, for a line about one it does not. */
const knows = (one: ProviderCliDetection) =>
  one.knownVersions.length
    ? `it knows ${one.knownVersions.join(', ')}`
    : 'it knows none yet: no version has passed its CLI contract test';

/** What the standalone runtime makes of an installed CLI, as the end of its line. */
function adapterNote(one: ProviderCliDetection): string {
  if (one.provider === null)
    return `; the standalone runtime has no ${one.cli} adapter yet`;
  const notes: string[] = [];
  if (one.knownVersion === false)
    notes.push(
      `the standalone ${one.provider} adapter does not know this version (${knows(one)})`,
    );
  if (one.standaloneRefusal) notes.push(one.standaloneRefusal);
  return notes.map((note) => `; ${note}`).join('');
}

/** The command that checks an adapter against the installed CLI. */
export const CLI_CONTRACT_COMMAND =
  'CREWMILL_CLI_CONTRACT=<provider> pnpm exec vitest run scripts/factory/test/standalone-cli-contract.test.ts';

/**
 * Each installed CLI's version against its standalone adapter. It fails only
 * on the standalone runtime, for a logged-in CLI whose version the adapter was
 * not checked against: flags and output may have changed under it.
 */
export function cliVersionsCheck(facts: RuntimeFacts): Check {
  const standalone = facts.recorded === 'standalone';
  const lines: string[] = [];
  const unknown: string[] = [];
  const refused: string[] = [];
  for (const one of facts.clis) {
    if (!one.installed) continue;
    if (
      one.cli === 'codex' &&
      !['0.171.0', '0.180.0'].includes(versionIn(one.version ?? '') ?? '')
    )
      lines.push(
        'warning: recheck tools.experimental_request_user_input.enabled on this Codex version before relying on unattended sessions (tested on 0.171.0 and 0.180.0)',
      );
    const named = one.version ? `${one.cli}: ${one.version},` : `${one.cli}:`;
    if (one.provider === null) {
      lines.push(
        `${named} the standalone runtime has no ${one.cli} adapter yet`,
      );
      continue;
    }
    if (one.standaloneRefusal) {
      lines.push(`${named} ${one.standaloneRefusal}`);
      if (one.loggedIn) refused.push(one.cli);
    }
    if (one.knownVersion === null) {
      // An unread version is one the adapter was not checked against either.
      lines.push(
        `${one.cli}: version not read, so not known to the standalone ${one.provider} adapter`,
      );
      if (one.loggedIn) unknown.push(one.provider);
    } else if (one.knownVersion)
      lines.push(`${named} known to the standalone ${one.provider} adapter`);
    else {
      lines.push(
        `${named} not a version the standalone ${one.provider} adapter knows (${knows(one)})`,
      );
      if (one.loggedIn) unknown.push(one.provider);
    }
  }
  const ok = !standalone || (unknown.length === 0 && refused.length === 0);
  const fixes = [
    ...(refused.length
      ? [
          `clear what ${refused.join(', ')} names above, or route its entries to another CLI`,
        ]
      : []),
    ...(unknown.length
      ? [
          `run ${CLI_CONTRACT_COMMAND.replace('<provider>', unknown.join(','))} from a factory checkout, then add the version's line to the adapter's knownVersions`,
        ]
      : []),
  ];
  return {
    name: 'provider CLIs',
    ok,
    lines: lines.length ? lines : ['no provider CLI installed'],
    ...(ok ? {} : { fix: fixes.join('; ') }),
  };
}

/**
 * The provider commands and MCP servers that sessions Paseo starts would load, when
 * Paseo runs the sessions (or would, with no runtime recorded): a warning, not
 * a failure, since the operator may mean them for the factory.
 */
export function paseoServersChecks(facts: RuntimeFacts): Check[] {
  const paseoRuns =
    facts.recorded === 'paseo' ||
    (facts.recorded === null && facts.usableRuntimes.includes('paseo'));
  const warnings = [...facts.paseoServerWarnings, ...facts.questionWarnings];
  return paseoRuns && warnings.length
    ? [
        {
          name: 'Paseo provider settings',
          ok: true,
          lines: warnings,
        },
      ]
    : [];
}

/** The sessions on a host no longer listed and the turns held as lost (remote-sessions.ts). */
function remoteSessionsChecks(
  context: SetupContext,
  facts: RuntimeFacts,
): Check[] {
  if (!context.home) return [];
  try {
    const check = remoteSessionsCheck(
      context.home,
      facts.hosts.map((host) => host.name),
      context.env,
    );
    return check ? [check] : [];
  } catch (error) {
    return [
      {
        name: REMOTE_SESSIONS_CHECK,
        ok: false,
        lines: ['remote sessions: the session records could not be read'],
        error: (error as Error).message,
      },
    ];
  }
}

function runtimeOptionLabel(kind: RuntimeKind, facts: RuntimeFacts): string {
  if (kind === 'paseo')
    return `Paseo daemon (providers: ${facts.paseo.providers.join(', ')})`;
  const loggedIn = facts.clis.filter(standaloneRuns).map((one) => one.cli);
  return `Standalone provider CLIs (logged in: ${loggedIn.join(', ')})`;
}

export function createRuntimeStep(
  options: RuntimeStepOptions = {},
): SetupStep<RuntimeFacts> {
  return {
    id: 'runtime',
    title: 'agent runtime (Paseo or standalone provider CLIs)',

    async detect(context) {
      return detectRuntime(context, options);
    },

    questions(detected, answers) {
      const { facts } = detected;
      if (facts.usableRuntimes.length === 0) return [];
      if (
        facts.recorded !== null &&
        facts.usableRuntimes.includes(facts.recorded) &&
        answers.runtime === undefined
      )
        return [];
      const suggestPaseo =
        facts.paseo.running && facts.usableRuntimes.includes('paseo');
      const suggestion: RuntimeKind = suggestPaseo
        ? 'paseo'
        : facts.usableRuntimes[0]!;
      const reason = suggestPaseo
        ? 'Paseo daemon is already running'
        : facts.usableRuntimes.length === 1
          ? 'only usable runtime on this Mac'
          : 'standalone needs no Paseo daemon';
      const question: Question = {
        id: 'runtime',
        prompt: 'Which agent runtime should this installation use?',
        kind: 'choice',
        options: facts.usableRuntimes.map((value) => ({
          value,
          label: runtimeOptionLabel(value, facts),
        })),
        suggestion,
        reason,
      };
      return [question];
    },

    plan(detected, answers) {
      const { facts } = detected;
      if (facts.usableRuntimes.length === 0 || !facts.settingsPath) return [];
      const chosen = isRuntimeKind(answers.runtime)
        ? answers.runtime
        : facts.recorded;
      if (!chosen || !facts.usableRuntimes.includes(chosen)) return [];
      if (facts.recorded === chosen) return [];
      return [
        {
          kind: 'file',
          summary: `record ${chosen} runtime in installation settings`,
          path: facts.settingsPath,
          // The hosts the file lists stay with the runtime it records.
          content: installationSettingsText({
            runtime: chosen,
            hosts: facts.hosts,
            inboxAlerts: facts.inboxAlerts,
          }),
          mode: 0o600,
        },
      ];
    },

    apply: performAll,

    async verify(context) {
      const { facts } = detectRuntime(context, options);
      const fix = facts.implementedRuntimes.includes('standalone')
        ? 'start Paseo (`paseo start`) with an available provider, or install and sign in to `claude`, `codex` or `agy`'
        : 'install and start Paseo (`paseo start`) with an available provider';
      if (facts.recorded !== null) {
        const ok = facts.usableRuntimes.includes(facts.recorded);
        const check: Check = {
          name: 'runtime',
          ok,
          lines: [
            ok
              ? `runtime: ${facts.recorded} (usable)`
              : `runtime: recorded ${facts.recorded} is not usable on this Mac`,
          ],
          ...(ok ? {} : { fix }),
        };
        return [
          check,
          cliVersionsCheck(facts),
          ...paseoServersChecks(facts),
          ...remoteSessionsChecks(context, facts),
        ];
      }
      const ok = facts.usableRuntimes.length > 0;
      return [
        {
          name: 'runtime',
          ok,
          lines: [
            ok
              ? `runtime: not recorded yet (usable: ${facts.usableRuntimes.join(', ')})`
              : 'runtime: no usable agent runtime found on this Mac',
          ],
          ...(ok ? {} : { fix }),
        },
        cliVersionsCheck(facts),
        ...paseoServersChecks(facts),
        ...remoteSessionsChecks(context, facts),
      ];
    },
  };
}

export const runtimeStep = createRuntimeStep();

// The `runtime` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps"): detects Paseo and its daemon plus each provider CLI (`claude`,
// `codex`, `gemini`) with its login, offers only the runtimes usable on this
// Mac (suggesting Paseo when it is already running), and records the chosen
// runtime in `<home>/installation-settings.json`.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  installationSettingsPath,
  isRuntimeKind,
  readInstallationSettings,
} from '../../runtime/settings.ts';
import {
  IMPLEMENTED_RUNTIMES,
  type RuntimeKind,
} from '../../runtime/runtime.ts';
import {
  probeRuntimes,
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

export interface RuntimeFacts {
  paseo: PaseoDetection;
  clis: ProviderCliDetection[];
  standaloneUsable: boolean;
  implementedRuntimes: RuntimeKind[];
  usableRuntimes: RuntimeKind[];
  recorded: RuntimeKind | null;
  settingsPath: string | null;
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
  const paseoUsable = probe.paseo.usable && implemented.includes('paseo');
  const standaloneUsable =
    probe.standaloneUsable && implemented.includes('standalone');
  const usableRuntimes: RuntimeKind[] = [
    ...(paseoUsable ? (['paseo'] as const) : []),
    ...(standaloneUsable ? (['standalone'] as const) : []),
  ];
  const settingsPath = context.home
    ? installationSettingsPath(context.home)
    : null;
  const recorded =
    context.home && settingsPath && existsSync(settingsPath)
      ? readInstallationSettings(context.home).runtime
      : null;

  const loggedInClis = probe.clis
    .filter((one) => one.installed && one.loggedIn)
    .map((one) => one.cli);
  const lines: string[] = [
    probe.paseo.installed
      ? probe.paseo.running
        ? `paseo: ${probe.paseo.version ?? 'installed'}, daemon running${probe.paseo.providers.length ? ` (providers: ${probe.paseo.providers.join(', ')})` : ' (no available providers)'}`
        : `paseo: ${probe.paseo.version ?? 'installed'}, daemon stopped (run \`paseo start\` to use Paseo)`
      : 'paseo: not installed',
    ...probe.clis.map((one) =>
      one.installed
        ? `${one.cli}: ${one.version ?? 'installed'}, ${one.detail}`
        : `${one.cli}: not installed`,
    ),
    ...(probe.standaloneUsable && !implemented.includes('standalone')
      ? [
          `standalone: logged in (${loggedInClis.join(', ')}), not yet implemented in this version of Crewmill`,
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
      settingsPath,
    },
    lines,
  };
}

function runtimeOptionLabel(kind: RuntimeKind, facts: RuntimeFacts): string {
  if (kind === 'paseo')
    return `Paseo daemon (providers: ${facts.paseo.providers.join(', ')})`;
  const loggedIn = facts.clis
    .filter((one) => one.installed && one.loggedIn)
    .map((one) => one.cli);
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
          content: `${JSON.stringify({ version: 1, runtime: chosen }, null, 2)}\n`,
          mode: 0o600,
        },
      ];
    },

    apply: performAll,

    async verify(context) {
      const { facts } = detectRuntime(context, options);
      const fix = facts.implementedRuntimes.includes('standalone')
        ? 'start Paseo (`paseo start`) with an available provider, or install and sign in to `claude`, `codex` or `gemini`'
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
        return [check];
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
      ];
    },
  };
}

export const runtimeStep = createRuntimeStep();

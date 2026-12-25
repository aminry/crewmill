// The `jobs` setup step (docs/plans/easy-setup-and-runtimes.md, "The steps",
// step 10): detect the installation's launchd agents and their switches, ask
// for optional jobs with a preset-based suggestion, install missing jobs
// through each job's installer (with the task runner starting `dry`), and
// verify the loaded agents.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { installationName, jobPrefixWithName } from '../../installation.ts';
import { loadLegacyInstallation } from '../../legacy-installation.ts';
import {
  CREWMILL_JOB_PREFIX,
  FACTORY_HOME,
  PRODUCT_DIR,
  factoryJobPrefixes,
} from '../../project-bootstrap.ts';
import { PRESETS, type Preset } from '../../project-defaults.ts';
import { loadProjectSnapshot } from '../../project-file.ts';
import { launchdPlistPath } from '../changes.ts';
import {
  performAll,
  type Answers,
  type AnswerValue,
  type Change,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';

export const CORE_JOBS = [
  'collect',
  'watch',
  'recycle',
  'reviews',
  'sweep',
  'workspace-sweep',
] as const;
export type CoreJobId = (typeof CORE_JOBS)[number];

export const OPTIONAL_JOBS = ['dashboard', 'cost', 'backup'] as const;
export type OptionalJobId = (typeof OPTIONAL_JOBS)[number];

export type JobId = CoreJobId | OptionalJobId;

interface AgentSpec {
  /** Suffix appended to the installation's launchd job prefix. */
  name: string;
  /** Mode variable read from the plist's EnvironmentVariables, if any. */
  modeEnv?: string;
  /** Pause marker file in the installation home, if any. */
  offFile?: string;
}

interface JobSpec {
  id: JobId;
  category: 'core' | 'optional';
  /** Installer path relative to `scripts/factory`, or null when another installer owns it. */
  installer: string | null;
  /** Arguments passed to the installer when installing a missing job. */
  installArgs: readonly string[];
  /** Human description used in the preview heading. */
  description: string;
  /** Extra switch note shown in the preview, when the job has a mode switch. */
  switchNote?: string;
  agents: readonly AgentSpec[];
}

const JOB_SPECS: readonly JobSpec[] = [
  {
    id: 'collect',
    category: 'core',
    installer: 'install.sh',
    installArgs: [],
    description: 'install collect job',
    agents: [{ name: 'collect' }],
  },
  {
    id: 'watch',
    category: 'core',
    installer: 'watch/install.sh',
    installArgs: [],
    description: 'install watch job',
    agents: [{ name: 'watch' }],
  },
  {
    id: 'recycle',
    category: 'core',
    installer: 'recycle/install.sh',
    // The task runner always starts dry in `jobs`; only the verify step
    // switches it on after the owner's confirmation.
    installArgs: ['dry'],
    description: 'install task runner dry',
    agents: [{ name: 'recycle', modeEnv: 'FACTORY_RECYCLE' }],
  },
  {
    id: 'reviews',
    category: 'core',
    // `recycle/install.sh dry` does not load reviews; `recycle/install.sh on`
    // in the verify step loads it beside recycle.
    installer: null,
    installArgs: [],
    description: 'review dispatch job',
    agents: [{ name: 'reviews', modeEnv: 'FACTORY_RECYCLE' }],
  },
  {
    id: 'sweep',
    category: 'core',
    installer: 'sweep/install.sh',
    installArgs: ['on'],
    description: 'install scratch sweep job',
    switchNote: 'FACTORY_SWEEP=on (first pass is dry)',
    agents: [
      {
        name: 'sweep',
        modeEnv: 'FACTORY_SWEEP',
        offFile: 'scratch-sweep.off',
      },
    ],
  },
  {
    id: 'workspace-sweep',
    category: 'core',
    installer: 'workspace-sweep/install.sh',
    installArgs: ['on'],
    description: 'install workspace sweep job',
    switchNote: 'FACTORY_WORKSPACE_SWEEP=on (first pass is dry)',
    agents: [
      {
        name: 'workspace-sweep',
        modeEnv: 'FACTORY_WORKSPACE_SWEEP',
        offFile: 'workspace-sweep.off',
      },
    ],
  },
  {
    id: 'dashboard',
    category: 'optional',
    installer: 'dashboard/install.sh',
    installArgs: [],
    description: 'install dashboard and truth jobs',
    agents: [{ name: 'dashboard' }, { name: 'truth' }],
  },
  {
    id: 'cost',
    category: 'optional',
    installer: 'cost/install.sh',
    installArgs: [],
    description: 'install cost job',
    agents: [{ name: 'cost' }],
  },
  {
    id: 'backup',
    category: 'optional',
    installer: 'backup/install.sh',
    installArgs: ['on'],
    description: 'install backup job',
    agents: [{ name: 'backup', offFile: 'backup.off' }],
  },
];

const OPTIONAL_SET = new Set<string>(OPTIONAL_JOBS);
const PRESET_SET = new Set<string>(PRESETS);
const MAX_PLIST_BYTES = 256 * 1024;

export interface DetectedAgent {
  name: string;
  label: string;
  plist: string;
  plistPresent: boolean;
  loaded: boolean;
  mode: string | null;
  pausedBy: string | null;
}

export interface DetectedJob {
  category: 'core' | 'optional';
  installed: boolean;
  agents: DetectedAgent[];
}

export interface JobsFacts {
  installation: string | null;
  prefix: string;
  userHome: string;
  agentsDir: string;
  scriptsDir: string;
  detectedPreset: Preset | null;
  jobs: Record<JobId, DetectedJob>;
}

export interface JobsStepOptions {
  /** Product checkout to read `.factory/project.yml` from; defaults to FACTORY_PRODUCT_DIR, the installation home, or PRODUCT_DIR. */
  checkout?: string;
  /** Directory holding `install.sh` and job installers; defaults to `<home>/app/scripts/factory` or this checkout. */
  scriptsDir?: string;
}

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Read one string key from a launchd XML plist's EnvironmentVariables. */
export function readPlistEnv(plistText: string, key: string): string | null {
  const withoutComments = plistText.replace(/<!--[\s\S]*?-->/g, '');
  const match = new RegExp(
    `<key>${escapeRegex(key)}</key>\\s*<string>([^<]*)</string>`,
  ).exec(withoutComments);
  return match ? match[1]!.trim() || null : null;
}

function readRegularFileCapped(path: string): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_PLIST_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveCheckout(
  context: SetupContext,
  userHome: string,
  installation: string | undefined,
  override?: string,
): string | undefined {
  if (override) return override;
  if (context.env.FACTORY_PRODUCT_DIR)
    return resolve(context.env.FACTORY_PRODUCT_DIR);
  if (context.home) {
    const homeProduct = join(context.home, 'product');
    if (existsSync(homeProduct)) return homeProduct;
  }
  const isDefaultHome =
    !installation &&
    (!context.home ||
      resolve(context.home) === resolve(userHome, FACTORY_HOME));
  return isDefaultHome && existsSync(PRODUCT_DIR) ? PRODUCT_DIR : undefined;
}

function resolveScriptsDir(context: SetupContext, override?: string): string {
  if (override) return override;
  if (context.home) {
    const appScripts = join(context.home, 'app', 'scripts', 'factory');
    if (existsSync(join(appScripts, 'install.sh'))) return appScripts;
  }
  return resolve(import.meta.dirname, '../..');
}

function detectProjectSettings(
  context: SetupContext,
  userHome: string,
  installation: string | undefined,
  checkoutOverride?: string,
): { prefix: string; detectedPreset: Preset | null } {
  let basePrefix = CREWMILL_JOB_PREFIX;
  let detectedPreset: Preset | null = null;
  const checkout = resolveCheckout(
    context,
    userHome,
    installation,
    checkoutOverride,
  );
  if (checkout) {
    try {
      const { config } = loadProjectSnapshot(checkout);
      detectedPreset = config.preset ?? null;
      const configured = config.factoryJobPrefix;
      let legacyPrefix: string | undefined;
      if (!installation && context.home) {
        try {
          const legacy = loadLegacyInstallation(checkout);
          if (
            legacy &&
            legacy.repo !== config.product.repo.toLowerCase() &&
            config.factoryPaths.home === FACTORY_HOME &&
            resolve(context.home) === resolve(userHome, legacy.home)
          )
            legacyPrefix = legacy.jobPrefix;
        } catch {
          // Ignore invalid legacy declarations while detecting job prefixes.
        }
      }
      basePrefix =
        legacyPrefix && factoryJobPrefixes().includes(configured)
          ? legacyPrefix
          : configured;
    } catch {
      // Unreadable or absent project config falls back to the default prefix.
    }
  }
  const prefix = installation
    ? jobPrefixWithName(basePrefix, installation)
    : basePrefix;
  return { prefix, detectedPreset };
}

function isPreset(value: unknown): value is Preset {
  return typeof value === 'string' && PRESET_SET.has(value);
}

function effectivePreset(facts: JobsFacts, answers: Answers): Preset {
  if (isPreset(answers.preset)) return answers.preset;
  if (facts.detectedPreset) return facts.detectedPreset;
  return 'custom';
}

/** Suggested optional jobs for a preset. */
export function presetOptionalJobs(preset: Preset): OptionalJobId[] {
  return preset === 'team' ? [...OPTIONAL_JOBS] : [];
}

function presetReason(preset: Preset): string {
  switch (preset) {
    case 'solo':
      return 'solo preset installs core jobs only';
    case 'team':
      return 'team preset installs core jobs plus dashboard, cost and backup';
    case 'custom':
      return 'custom preset: list any optional jobs to install (dashboard, cost, backup)';
  }
}

/** Validate the `jobs` optional-job list answer. */
export function validateOptionalJobs(value: AnswerValue): string | undefined {
  if (!Array.isArray(value)) return 'the answer is a list of names';
  const items = value as string[];
  if (items.includes('none')) {
    if (items.length > 1)
      return 'cannot combine "none" with optional job names';
    return undefined;
  }
  const unknown = items.filter((item) => !OPTIONAL_SET.has(item));
  if (unknown.length > 0)
    return `unknown optional job ${unknown.map((name) => JSON.stringify(name)).join(', ')}; choose from ${OPTIONAL_JOBS.join(', ')} (or none)`;
  return undefined;
}

function selectedOptionalJobs(
  facts: JobsFacts,
  answers: Answers,
): Set<OptionalJobId> {
  const answer = answers.jobs;
  if (Array.isArray(answer) && validateOptionalJobs(answer) === undefined) {
    return new Set(
      (answer as string[]).filter((item): item is OptionalJobId =>
        OPTIONAL_SET.has(item),
      ),
    );
  }
  return new Set(presetOptionalJobs(effectivePreset(facts, answers)));
}

function formatAgentStatus(agent: DetectedAgent, modeEnv?: string): string {
  const details: string[] = [];
  if (agent.mode && modeEnv) details.push(`${modeEnv}=${agent.mode}`);
  else if (agent.mode) details.push(`switch: ${agent.mode}`);
  if (agent.pausedBy) details.push(`paused by ${agent.pausedBy}`);
  const suffix = details.length ? ` (${details.join(', ')})` : '';
  if (agent.plistPresent && agent.loaded) return `loaded${suffix}`;
  if (agent.plistPresent) return `plist present, not loaded${suffix}`;
  return 'not installed';
}

function detectJobLine(
  spec: JobSpec,
  state: DetectedJob,
  recycleAgent: DetectedAgent,
): string {
  const labels = state.agents.map((agent) => agent.label).join(', ');
  if (spec.id === 'reviews') {
    const agent = state.agents[0]!;
    if (agent.plistPresent && agent.loaded)
      return `reviews (${agent.label}): ${formatAgentStatus(agent, spec.agents[0]!.modeEnv)}`;
    if (agent.plistPresent)
      return `reviews (${agent.label}): ${formatAgentStatus(agent, spec.agents[0]!.modeEnv)}`;
    if (recycleAgent.loaded && recycleAgent.mode === 'on')
      return `reviews (${agent.label}): not installed (recycle is on)`;
    return `reviews (${agent.label}): not installed (starts when recycle is switched on)`;
  }
  if (state.agents.length === 1) {
    const agent = state.agents[0]!;
    return `${spec.id} (${agent.label}): ${formatAgentStatus(agent, spec.agents[0]!.modeEnv)}`;
  }
  if (state.installed) return `${spec.id} (${labels}): loaded`;
  if (state.agents.every((agent) => !agent.plistPresent))
    return `${spec.id} (${labels}): not installed`;
  const parts = state.agents.map(
    (agent, index) =>
      `${agent.name}: ${formatAgentStatus(agent, spec.agents[index]!.modeEnv)}`,
  );
  return `${spec.id} (${labels}): ${parts.join('; ')}`;
}

export function createJobsStep(
  options: JobsStepOptions = {},
): SetupStep<JobsFacts> {
  return {
    id: 'jobs',
    title: 'the installation launchd jobs',

    async detect(context): Promise<Detected<JobsFacts>> {
      const userHome = context.userHome ?? context.env.HOME ?? homedir();
      const uid = context.uid ?? process.getuid?.() ?? 0;
      const installation = installationName(context.env) ?? null;
      const { prefix, detectedPreset } = detectProjectSettings(
        context,
        userHome,
        installation ?? undefined,
        options.checkout,
      );
      const agentsDir = join(userHome, 'Library', 'LaunchAgents');
      const scriptsDir = resolveScriptsDir(context, options.scriptsDir);
      const jobs = {} as Record<JobId, DetectedJob>;

      for (const spec of JOB_SPECS) {
        const agents: DetectedAgent[] = spec.agents.map((agentSpec) => {
          const label = `${prefix}${agentSpec.name}`;
          const plist = launchdPlistPath(userHome, label);
          const plistPresent = isRegularFile(plist);
          let loaded = false;
          let mode: string | null = null;
          if (plistPresent) {
            const printed = context.run(
              'launchctl',
              ['print', `gui/${uid}/${label}`],
              { env: context.env },
            );
            loaded = printed.code === 0;
            if (agentSpec.modeEnv) {
              const text = readRegularFileCapped(plist);
              if (text !== null) mode = readPlistEnv(text, agentSpec.modeEnv);
            }
          }
          const pausedBy =
            agentSpec.offFile &&
            context.home &&
            existsSync(join(context.home, agentSpec.offFile))
              ? agentSpec.offFile
              : null;
          return {
            name: agentSpec.name,
            label,
            plist,
            plistPresent,
            loaded,
            mode,
            pausedBy,
          };
        });
        jobs[spec.id] = {
          category: spec.category,
          installed: agents.every(
            (agent) => agent.plistPresent && agent.loaded,
          ),
          agents,
        };
      }

      const facts: JobsFacts = {
        installation,
        prefix,
        userHome,
        agentsDir,
        scriptsDir,
        detectedPreset,
        jobs,
      };
      const recycleAgent = jobs.recycle.agents[0]!;
      const lines = [
        `installation: ${installation ?? 'default'} (job prefix ${prefix})`,
        `preset: ${detectedPreset ?? 'custom (default)'}`,
        ...JOB_SPECS.map((spec) =>
          detectJobLine(spec, jobs[spec.id], recycleAgent),
        ),
      ];
      return { facts, lines };
    },

    questions(detected, answers): Question[] {
      const { facts } = detected;
      const allInstallableInstalled = JOB_SPECS.filter(
        (spec) => spec.installer !== null,
      ).every((spec) => facts.jobs[spec.id].installed);
      if (allInstallableInstalled && !Object.hasOwn(answers, 'jobs')) return [];
      const preset = effectivePreset(facts, answers);
      return [
        {
          id: 'jobs',
          prompt: `Optional jobs besides core (collect, watch, recycle [dry], sweeps): ${OPTIONAL_JOBS.join(', ')} (or none)`,
          kind: 'list',
          suggestion: presetOptionalJobs(preset),
          reason: presetReason(preset),
          validate: validateOptionalJobs,
        },
      ];
    },

    plan(detected, answers): Change[] {
      const { facts } = detected;
      const optional = selectedOptionalJobs(facts, answers);
      const reviewsAgent = facts.jobs.reviews.agents[0]!;
      const changes: Change[] = [];

      for (const spec of JOB_SPECS) {
        if (spec.installer === null) continue;
        if (
          spec.category === 'optional' &&
          !optional.has(spec.id as OptionalJobId)
        )
          continue;
        const state = facts.jobs[spec.id];
        if (state.installed) continue;
        // Never downgrade a task runner already configured `on` on disk to `dry`,
        // and never run `recycle/install.sh on` from the `jobs` step.
        if (
          spec.id === 'recycle' &&
          state.agents[0]!.plistPresent &&
          state.agents[0]!.mode === 'on'
        )
          continue;

        const labels = state.agents.map((agent) => agent.label).join(', ');
        const detail: string[] = [];
        for (const agent of state.agents) {
          detail.push(`label: ${agent.label}`, `plist: ${agent.plist}`);
        }
        if (spec.id === 'recycle') {
          detail.push(
            `switch: FACTORY_RECYCLE=dry (verify switches it on after owner confirmation, which also loads ${reviewsAgent.label} from ${reviewsAgent.plist})`,
          );
        } else if (spec.switchNote) {
          detail.push(`switch: ${spec.switchNote}`);
        }

        changes.push({
          kind: 'command',
          summary: `${spec.description} (${labels})`,
          command: 'bash',
          args: [join(facts.scriptsDir, spec.installer), ...spec.installArgs],
          detail,
        });
      }
      return changes;
    },

    apply: performAll,

    async verify(context): Promise<Check[]> {
      const { facts } = await this.detect(context);
      const checks: Check[] = [];
      const recycleAgent = facts.jobs.recycle.agents[0]!;
      const explicitOptional =
        context.answers &&
        Array.isArray(context.answers.jobs) &&
        validateOptionalJobs(context.answers.jobs) === undefined
          ? new Set(
              (context.answers.jobs as string[]).filter(
                (item): item is OptionalJobId => OPTIONAL_SET.has(item),
              ),
            )
          : new Set<OptionalJobId>();

      for (const spec of JOB_SPECS) {
        const state = facts.jobs[spec.id];
        if (spec.id === 'reviews') {
          const agent = state.agents[0]!;
          if (recycleAgent.loaded && recycleAgent.mode === 'on') {
            const ok = agent.plistPresent && agent.loaded;
            checks.push({
              name: 'reviews',
              ok,
              lines: [
                `reviews (${agent.label}): ${formatAgentStatus(agent, spec.agents[0]!.modeEnv)}`,
              ],
              ...(ok
                ? {}
                : {
                    fix: `run ${join(facts.scriptsDir, 'recycle/install.sh')} on to load ${agent.label}`,
                  }),
            });
          } else {
            checks.push({
              name: 'reviews',
              ok: true,
              lines: [
                agent.plistPresent && agent.loaded
                  ? `reviews (${agent.label}): ${formatAgentStatus(agent, spec.agents[0]!.modeEnv)}`
                  : `reviews (${agent.label}): waiting for verify to switch recycle on`,
              ],
            });
          }
          continue;
        }

        if (spec.category === 'optional') {
          const selected = explicitOptional.has(spec.id as OptionalJobId);
          const anyPlist = state.agents.some((agent) => agent.plistPresent);
          if (!selected && !anyPlist) continue;
        }

        if (spec.id === 'recycle') {
          const agent = state.agents[0]!;
          const validMode = agent.mode === 'dry' || agent.mode === 'on';
          const ok = agent.plistPresent && agent.loaded && validMode;
          const line = detectJobLine(spec, state, recycleAgent);
          let fix: string | undefined;
          if (!ok) {
            if (agent.plistPresent && agent.mode === 'on' && !agent.loaded) {
              fix = `load ${agent.label} (or run ${join(facts.scriptsDir, 'recycle/install.sh')} on after owner confirmation)`;
            } else {
              fix = `run crewmill setup --only jobs (or ${join(facts.scriptsDir, 'recycle/install.sh')} dry)`;
            }
          }
          checks.push({
            name: 'recycle',
            ok,
            lines: [line],
            ...(fix ? { fix } : {}),
          });
          continue;
        }

        const ok = state.installed;
        const line = detectJobLine(spec, state, recycleAgent);
        const installerCmd = [
          join(facts.scriptsDir, spec.installer!),
          ...spec.installArgs,
        ].join(' ');
        checks.push({
          name: spec.id,
          ok,
          lines: [line],
          ...(ok
            ? {}
            : {
                fix: `run crewmill setup --only jobs (or ${installerCmd})`,
              }),
        });
      }

      return checks;
    },
  };
}

export const jobsStep = createJobsStep();

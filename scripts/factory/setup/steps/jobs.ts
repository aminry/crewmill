// The `jobs` setup step (docs/plans/easy-setup-and-runtimes.md, "The steps",
// step 10): detect the installation's launchd agents and their switches, ask
// for optional jobs with a preset-based suggestion, install missing jobs
// through each job's installer (with the task runner starting `dry`), and
// verify the loaded agents.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { installationName } from '../../installation.ts';
import {
  loadLegacyInstallation,
  resolveJobPrefix,
  selectLegacyInstallation,
} from '../../legacy-installation.ts';
import {
  CREWMILL_JOB_PREFIX,
  FACTORY_HOME,
  PRODUCT_DIR,
} from '../../project-bootstrap.ts';
import { PRESETS, type Preset } from '../../project-defaults.ts';
import { loadProjectSnapshot } from '../../project-file.ts';
import { configuredRuntimeKind } from '../../runtime/settings.ts';
import type { RuntimeKind } from '../../runtime/runtime.ts';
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
  'agents',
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
  /** Installer path relative to `scripts/factory`, or null when another step/installer owns it. */
  installer: string | null;
  /** Arguments passed to the installer when installing a missing job. */
  installArgs: readonly string[];
  /** Human description used in the preview heading. */
  description: string;
  /** Extra switch note shown in the preview, when the job has a mode switch. */
  switchNote?: string;
  /** The agent runtime the job is for, when it runs on one only. */
  runtime?: RuntimeKind;
  agents: readonly AgentSpec[];
}

const JOB_SPECS: readonly JobSpec[] = [
  {
    id: 'collect',
    category: 'core',
    // Owned by the top-level `install.sh` (the installation step), which also
    // updates `app`, installs commands and dependencies, and unloads retired
    // agents; `jobs` detects and verifies `collect` without running it.
    installer: null,
    installArgs: [],
    description: 'collect job',
    agents: [{ name: 'collect' }],
  },
  {
    // The standalone runtime's supervisor, which runs every session's turns.
    id: 'agents',
    category: 'core',
    installer: 'agents/install.sh',
    installArgs: ['on'],
    description: 'install the standalone supervisor',
    runtime: 'standalone',
    agents: [{ name: 'agents' }],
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
    // The task runner always starts dry in `jobs`; only the planned verify step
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
  /** Whether `<home>/app/.git` exists so job installers can run. */
  appPresent: boolean;
  detectedPreset: Preset | null;
  /** The installation's agent runtime, which some jobs are for alone. */
  runtime: RuntimeKind;
  jobs: Record<JobId, DetectedJob>;
}

/** The jobs an installation on `runtime` has. */
const specsFor = (runtime: RuntimeKind) =>
  JOB_SPECS.filter((spec) => !spec.runtime || spec.runtime === runtime);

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
  let configuredPrefix = CREWMILL_JOB_PREFIX;
  let legacyPrefix: string | undefined;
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
      configuredPrefix = config.factoryJobPrefix;
      if (!installation) {
        try {
          const legacy = loadLegacyInstallation(checkout);
          legacyPrefix = selectLegacyInstallation({
            legacy,
            productRepo: config.product.repo,
            configuredHome: config.factoryPaths.home,
            installation,
            userHome,
            factoryHome: context.env.FACTORY_HOME,
            checkout,
          })?.jobPrefix;
        } catch {
          // Ignore invalid legacy declarations while detecting job prefixes.
        }
      }
    } catch {
      // Unreadable or absent project config falls back to the default prefix.
    }
  }
  const prefix = resolveJobPrefix(configuredPrefix, {
    legacyPrefix,
    installation,
  });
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
  if (agent.loaded) return `loaded without plist${suffix}`;
  return 'not installed';
}

function detectJobLine(
  spec: JobSpec,
  state: DetectedJob,
  recycleAgent: DetectedAgent,
): string {
  const labels = state.agents.map((agent) => agent.label).join(', ');
  if (spec.id === 'collect') {
    const agent = state.agents[0]!;
    if (!agent.plistPresent && !agent.loaded)
      return `collect (${agent.label}): not installed (installed by scripts/factory/install.sh)`;
    return `collect (${agent.label}): ${formatAgentStatus(agent)}`;
  }
  if (spec.id === 'reviews') {
    const agent = state.agents[0]!;
    if (agent.plistPresent || agent.loaded)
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

/** Whether a job already has any plist on disk, so `jobs` leaves it alone. */
function hasExistingPlist(state: DetectedJob): boolean {
  return state.agents.some((agent) => agent.plistPresent);
}

export function createJobsStep(
  options: JobsStepOptions = {},
): SetupStep<JobsFacts> {
  return {
    id: 'jobs',
    title: 'the installation launchd jobs',
    approval: 'installs or switches launchd jobs',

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
      const agentsDirPresent = existsSync(agentsDir);
      const appDir = context.home ? join(context.home, 'app') : '';
      const appPresent = Boolean(appDir) && existsSync(join(appDir, '.git'));
      const scriptsDir = resolveScriptsDir(context, options.scriptsDir);
      const runtime = configuredRuntimeKind({
        ...(context.home ? { root: context.home } : {}),
        env: context.env,
      });
      const jobs = {} as Record<JobId, DetectedJob>;

      for (const spec of specsFor(runtime)) {
        const agents: DetectedAgent[] = spec.agents.map((agentSpec) => {
          const label = `${prefix}${agentSpec.name}`;
          const plist = launchdPlistPath(userHome, label);
          const plistPresent = isRegularFile(plist);
          let loaded = false;
          let mode: string | null = null;
          // Probe launchctl whenever a plist or LaunchAgents folder exists so
          // loaded agents without a plist (such as orphan reviews or a job
          // loaded from elsewhere) are detected and never silently overwritten.
          if (plistPresent || agentsDirPresent) {
            const printed = context.run(
              'launchctl',
              ['print', `gui/${uid}/${label}`],
              { env: context.env },
            );
            loaded = printed.code === 0;
          }
          if (plistPresent && agentSpec.modeEnv) {
            const text = readRegularFileCapped(plist);
            if (text !== null) mode = readPlistEnv(text, agentSpec.modeEnv);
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
        appPresent,
        detectedPreset,
        runtime,
        jobs,
      };
      const recycleAgent = jobs.recycle.agents[0]!;
      const appLine = appPresent
        ? `app checkout ${appDir}: present`
        : `app checkout ${appDir || '<home>/app'}: missing (run ${join(scriptsDir, 'install.sh')} first)`;
      const lines = [
        `installation: ${installation ?? 'default'} (job prefix ${prefix})`,
        appLine,
        `preset: ${detectedPreset ?? 'custom (default)'}`,
        ...specsFor(runtime).map((spec) =>
          detectJobLine(spec, jobs[spec.id], recycleAgent),
        ),
      ];
      return { facts, lines };
    },

    questions(detected, answers): Question[] {
      const { facts } = detected;
      const allInstallablePresent = specsFor(facts.runtime)
        .filter((spec) => spec.installer !== null)
        .every(
          (spec) =>
            hasExistingPlist(facts.jobs[spec.id]) ||
            facts.jobs[spec.id].agents.some((agent) => agent.loaded),
        );
      if (
        (!facts.appPresent || allInstallablePresent) &&
        !Object.hasOwn(answers, 'jobs')
      )
        return [];
      const preset = effectivePreset(facts, answers);
      return [
        {
          id: 'jobs',
          prompt: `Optional jobs besides core (watch, recycle [dry], sweeps): ${OPTIONAL_JOBS.join(', ')} (or none)`,
          kind: 'list',
          suggestion: presetOptionalJobs(preset),
          reason: presetReason(preset),
          validate: validateOptionalJobs,
        },
      ];
    },

    plan(detected, answers): Change[] {
      const { facts } = detected;
      // Every job installer requires `<home>/app` created by top-level `install.sh`.
      if (!facts.appPresent) return [];
      const optional = selectedOptionalJobs(facts, answers);
      const reviewsAgent = facts.jobs.reviews.agents[0]!;
      const changes: Change[] = [];

      for (const spec of specsFor(facts.runtime)) {
        if (spec.installer === null) continue;
        if (
          spec.category === 'optional' &&
          !optional.has(spec.id as OptionalJobId)
        )
          continue;
        const state = facts.jobs[spec.id];
        // Leave alone any job already installed, loaded, or with an existing
        // plist on disk so an owner's switch (such as dry) or bootout stays intact.
        if (
          state.installed ||
          hasExistingPlist(state) ||
          state.agents.some((agent) => agent.loaded)
        )
          continue;
        // `recycle/install.sh dry` boots out and deletes `reviews`, so never
        // run it while `reviews` exists on disk or is loaded in launchd.
        if (
          spec.id === 'recycle' &&
          (reviewsAgent.plistPresent || reviewsAgent.loaded)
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
      const uid = context.uid ?? process.getuid?.() ?? 0;
      const { facts } = await this.detect(context);
      const checks: Check[] = [];
      if (!facts.appPresent) {
        const collectLabel = facts.jobs.collect.agents[0]!.label;
        const installerPath = join(facts.scriptsDir, 'install.sh');
        checks.push({
          name: 'app',
          ok: false,
          lines: [
            `app checkout ${context.home ? join(context.home, 'app') : '<home>/app'}: missing`,
          ],
          fix: `run ${installerPath} to install the installation and ${collectLabel}`,
        });
      }
      const recycleAgent = facts.jobs.recycle.agents[0]!;
      const reviewsAgent = facts.jobs.reviews.agents[0]!;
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

      for (const spec of specsFor(facts.runtime)) {
        const state = facts.jobs[spec.id];
        if (spec.id === 'collect') {
          const agent = state.agents[0]!;
          const ok = agent.plistPresent && agent.loaded;
          const installerPath = join(facts.scriptsDir, 'install.sh');
          const fix = ok
            ? undefined
            : agent.plistPresent
              ? `load ${agent.label} with launchctl bootstrap gui/${uid} ${agent.plist} (or run ${installerPath})`
              : `run ${installerPath} to install the installation and ${agent.label}`;
          checks.push({
            name: 'collect',
            ok,
            lines: [detectJobLine(spec, state, recycleAgent)],
            ...(fix ? { fix } : {}),
          });
          continue;
        }

        if (spec.id === 'reviews') {
          const agent = state.agents[0]!;
          const recycleInstaller = join(facts.scriptsDir, 'recycle/install.sh');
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
                    fix: `run ${recycleInstaller} on to load ${agent.label}`,
                  }),
            });
          } else if (!agent.plistPresent && agent.loaded) {
            checks.push({
              name: 'reviews',
              ok: false,
              lines: [
                `reviews (${agent.label}): ${formatAgentStatus(agent, spec.agents[0]!.modeEnv)}`,
              ],
              fix: `run ${recycleInstaller} on after owner confirmation, or ${recycleInstaller} off to unload ${agent.label}`,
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
          const anyPresentOrLoaded =
            hasExistingPlist(state) ||
            state.agents.some((agent) => agent.loaded);
          if (!selected && !anyPresentOrLoaded) continue;
        }

        if (spec.id === 'recycle') {
          const agent = state.agents[0]!;
          const validMode = agent.mode === 'dry' || agent.mode === 'on';
          const ok = agent.plistPresent && agent.loaded && validMode;
          const line = detectJobLine(spec, state, recycleAgent);
          const recycleInstaller = join(facts.scriptsDir, 'recycle/install.sh');
          let fix: string | undefined;
          if (!ok) {
            if (!facts.appPresent) {
              fix = `run ${join(facts.scriptsDir, 'install.sh')} first, then crewmill setup --only jobs`;
            } else if (
              !agent.plistPresent &&
              (reviewsAgent.plistPresent || reviewsAgent.loaded)
            ) {
              fix = `${reviewsAgent.label} is present or loaded without ${agent.label}; run ${recycleInstaller} on after owner confirmation, or ${recycleInstaller} off before installing dry`;
            } else if (!agent.plistPresent && agent.loaded) {
              fix = `inspect ${agent.label} and run ${recycleInstaller} dry (or on after owner confirmation, or off to unload)`;
            } else if (agent.plistPresent && !agent.loaded) {
              fix =
                agent.mode === 'on'
                  ? `load ${agent.label} with launchctl bootstrap gui/${uid} ${agent.plist} (or run ${recycleInstaller} on after owner confirmation)`
                  : `inspect ${agent.plist} and load ${agent.label} with launchctl bootstrap gui/${uid} ${agent.plist} (or run ${recycleInstaller} dry, or on after owner confirmation)`;
            } else if (agent.plistPresent && agent.loaded && !validMode) {
              fix = `inspect ${agent.plist} and run ${recycleInstaller} dry (or on after owner confirmation)`;
            } else {
              fix = `run crewmill setup --only jobs (or ${recycleInstaller} dry)`;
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
        const anyPlist = hasExistingPlist(state);
        const anyLoaded = state.agents.some((agent) => agent.loaded);
        const existingMode =
          state.agents.length === 1 ? state.agents[0]!.mode : null;
        const installerArgs =
          existingMode && spec.installArgs.length > 0
            ? [existingMode]
            : spec.installArgs;
        const installerCmd = [
          join(facts.scriptsDir, spec.installer!),
          ...installerArgs,
        ].join(' ');
        let fix: string | undefined;
        if (!ok) {
          if (!facts.appPresent) {
            fix = `run ${join(facts.scriptsDir, 'install.sh')} first, then crewmill setup --only jobs`;
          } else if (anyPlist || anyLoaded) {
            const unloaded = state.agents.filter(
              (agent) => agent.plistPresent && !agent.loaded,
            );
            fix =
              unloaded.length === 1 && state.agents.length === 1
                ? `load ${unloaded[0]!.label} with launchctl bootstrap gui/${uid} ${unloaded[0]!.plist} (or run ${installerCmd})`
                : `run ${installerCmd} to restore ${state.agents.map((agent) => agent.label).join(', ')}`;
          } else {
            fix = `run crewmill setup --only jobs (or ${installerCmd})`;
          }
        }
        checks.push({
          name: spec.id,
          ok,
          lines: [line],
          ...(fix ? { fix } : {}),
        });
      }

      return checks;
    },
  };
}

export const jobsStep = createJobsStep();

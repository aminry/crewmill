import { dashboardResponds } from '../../dashboard-probe.ts';
import { pathsWithName } from '../../installation.ts';
import { readInstallations } from '../../installation-registry.ts';
import {
  checkInstallationName,
  jobPrefixWithName,
} from '../../installation.ts';
// The `jobs` setup step (docs/plans/easy-setup-and-runtimes.md, "The steps",
// step 10): detect the installation's jobs (launchd agents on macOS, systemd
// user units on Linux: platform/scheduler.ts) and their switches, ask for
// optional jobs with a preset-based suggestion, install missing jobs through
// each job's installer (with the task runner starting `dry`), and verify the
// loaded jobs.
import { secretIn } from '../../secrets.ts';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { installationName } from '../../installation.ts';
import {
  loadLegacyInstallation,
  resolveJobPrefix,
  selectLegacyInstallation,
} from '../../legacy-installation.ts';
import {
  CREWMILL_JOB_PREFIX,
  FACTORY_CONFIG,
  FACTORY_HOME,
  PRODUCT_DIR,
} from '../../project-bootstrap.ts';
import { PRESETS, type Preset } from '../../project-defaults.ts';
import { loadProjectSnapshot } from '../../project-file.ts';
import { configuredRuntimeKind } from '../../runtime/settings.ts';
import type { RuntimeKind } from '../../runtime/runtime.ts';
import { createScheduler, type Scheduler } from '../../platform/index.ts';
import {
  OPTIONAL_JOBS,
  FACTORY_JOBS,
  setupJobs,
  type JobId,
  type OptionalJobId,
} from '../../platform/jobs.ts';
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

export {
  CORE_JOBS,
  OPTIONAL_JOBS,
  type CoreJobId,
  type JobId,
  type OptionalJobId,
} from '../../platform/jobs.ts';

type JobSpec = ReturnType<typeof setupJobs>[number];

const OPTIONAL_SET = new Set<string>(OPTIONAL_JOBS);
const PRESET_SET = new Set<string>(PRESETS);

export interface DetectedAgent {
  name: string;
  label: string;
  /** The file that defines the job: its property list or its systemd unit. */
  definition: string;
  defined: boolean;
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
  dashboardConfig: string;
  userHome: string;
  /** launchd or systemd. */
  scheduler: Scheduler['kind'];
  definitionsDir: string;
  scriptsDir: string;
  /** Whether `<home>/app/.git` exists so job installers can run. */
  appPresent: boolean;
  detectedPreset: Preset | null;
  /** The installation's agent runtime, which some jobs are for alone. */
  runtime: RuntimeKind;
  jobs: Record<JobId, DetectedJob>;
}

/** The jobs an installation on `runtime` has. */
const specsFor = (runtime: RuntimeKind) => setupJobs(runtime);

export interface JobsStepOptions {
  /** Product checkout to read `.factory/project.yml` from; defaults to FACTORY_PRODUCT_DIR, the installation home, or PRODUCT_DIR. */
  checkout?: string;
  /** Directory holding `install.sh` and job installers; defaults to `<home>/app/scripts/factory` or this checkout. */
  scriptsDir?: string;
}

/** Read one string key from a launchd XML plist's EnvironmentVariables. */
export { readPlistEnv } from '../../platform/launchd.ts';

/** The scheduler a setup step reads the installation's jobs through. */
export function setupScheduler(context: SetupContext): Scheduler {
  return createScheduler({
    run: context.run,
    userHome: context.userHome ?? context.env.HOME ?? homedir(),
    uid: context.uid ?? process.getuid?.() ?? 0,
    env: context.env,
  });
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
): { prefix: string; dashboardConfig: string; detectedPreset: Preset | null } {
  let paths = {
    configDir: FACTORY_CONFIG,
    dashboardConfig: join(FACTORY_CONFIG, 'dashboard.json'),
  };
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
      paths = config.factoryPaths;
      configuredPrefix = config.factoryJobPrefix;
      if (!installation) {
        try {
          const legacy = loadLegacyInstallation(checkout);
          const selected = selectLegacyInstallation({
            legacy,
            productRepo: config.product.repo,
            configuredHome: config.factoryPaths.home,
            installation,
            userHome,
            factoryHome: context.env.FACTORY_HOME,
            checkout,
          });
          legacyPrefix = selected?.jobPrefix;
          if (
            selected &&
            paths.dashboardConfig.startsWith(FACTORY_CONFIG + '/')
          )
            paths = {
              ...paths,
              dashboardConfig:
                selected.configDir +
                paths.dashboardConfig.slice(FACTORY_CONFIG.length),
            };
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
  const dashboardConfig = installation
    ? pathsWithName(
        { ...paths, home: '', heavySlots: '', scratch: '' },
        installation,
      ).dashboardConfig
    : paths.dashboardConfig;
  return {
    prefix,
    detectedPreset,
    dashboardConfig:
      context.env.FACTORY_DASHBOARD_CONFIG ?? join(userHome, dashboardConfig),
  };
}

function isPreset(value: unknown): value is Preset {
  return typeof value === 'string' && PRESET_SET.has(value);
}

function effectivePreset(facts: JobsFacts, answers: Answers): Preset {
  if (isPreset(answers.preset)) return answers.preset;
  if (facts.detectedPreset) return facts.detectedPreset;
  return 'custom';
}

const presetJobs: Record<Preset, readonly OptionalJobId[]> = {
  solo: OPTIONAL_JOBS,
  team: OPTIONAL_JOBS,
  custom: OPTIONAL_JOBS,
};

export function presetOptionalJobs(preset: Preset): OptionalJobId[] {
  return [...presetJobs[preset]];
}

const jobDescriptions: Record<OptionalJobId, string> = {
  dashboard: 'Run a web server and query GitHub every 15 minutes',
  cost: 'Log usage hourly and write daily reports to local disk',
  backup: 'Keep 14 days of daily program and state snapshots on disk',
};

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

/** What the scheduler's job definition is called in a status line. */
function definitionWord(kind: Scheduler['kind']) {
  return kind === 'launchd' ? 'plist' : 'unit file';
}

function formatAgentStatus(
  agent: DetectedAgent,
  word: string,
  modeEnv?: string,
): string {
  const details: string[] = [];
  if (agent.mode && modeEnv) details.push(`${modeEnv}=${agent.mode}`);
  else if (agent.mode) details.push(`switch: ${agent.mode}`);
  if (agent.pausedBy) details.push(`paused by ${agent.pausedBy}`);
  const suffix = details.length ? ` (${details.join(', ')})` : '';
  if (agent.defined && agent.loaded) return `loaded${suffix}`;
  if (agent.defined) return `${word} present, not loaded${suffix}`;
  if (agent.loaded) return `loaded without ${word}${suffix}`;
  return 'not installed';
}

function detectJobLine(
  spec: JobSpec,
  state: DetectedJob,
  recycleAgent: DetectedAgent,
  word: string,
): string {
  const labels = state.agents.map((agent) => agent.label).join(', ');
  if (spec.id === 'collect') {
    const agent = state.agents[0]!;
    if (!agent.defined && !agent.loaded)
      return `collect (${agent.label}): not installed (installed by scripts/factory/install.sh)`;
    return `collect (${agent.label}): ${formatAgentStatus(agent, word)}`;
  }
  if (spec.id === 'reviews') {
    const agent = state.agents[0]!;
    if (agent.defined || agent.loaded)
      return `reviews (${agent.label}): ${formatAgentStatus(agent, word, spec.agents[0]!.modeEnv)}`;
    if (recycleAgent.loaded && recycleAgent.mode === 'on')
      return `reviews (${agent.label}): not installed (recycle is on)`;
    return `reviews (${agent.label}): not installed (starts when recycle is switched on)`;
  }
  if (state.agents.length === 1) {
    const agent = state.agents[0]!;
    return `${spec.id} (${agent.label}): ${formatAgentStatus(agent, word, spec.agents[0]!.modeEnv)}`;
  }
  if (state.installed) return `${spec.id} (${labels}): loaded`;
  if (state.agents.every((agent) => !agent.defined))
    return `${spec.id} (${labels}): not installed`;
  const parts = state.agents.map(
    (agent, index) =>
      `${agent.name}: ${formatAgentStatus(agent, word, spec.agents[index]!.modeEnv)}`,
  );
  return `${spec.id} (${labels}): ${parts.join('; ')}`;
}

/** Whether a job already has any definition on disk, so `jobs` leaves it alone. */
function hasExistingDefinition(state: DetectedJob): boolean {
  return state.agents.some((agent) => agent.defined);
}

function canonicalDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function lastJobLine(path: string): string | undefined {
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return;
      const tail = Buffer.alloc(Math.min(stat.size, 8192));
      const offset = stat.size - tail.length;
      const bytes = readSync(fd, tail, 0, tail.length, offset);
      const text = tail.toString('utf8', 0, bytes).trimEnd();
      if (offset > 0 && !text.includes('\n')) return '[line too long]';
      const line = text.split('\n').at(-1);
      return line && secretIn(line) ? '[redacted]' : line?.slice(0, 500);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function failedJobs(
  facts: JobsFacts,
  scheduler: Scheduler,
  home: string,
  verifiedLabel?: string,
): Check[] {
  const failures: Check[] = [];
  for (const spec of specsFor(facts.runtime)) {
    for (const agent of facts.jobs[spec.id].agents) {
      if (!agent.loaded || agent.label === verifiedLabel) continue;
      const read = scheduler.read(agent.label);
      if (!read.ok) {
        failures.push({
          name: agent.label,
          ok: false,
          lines: [`${agent.label}: could not read job status: ${read.error}`],
          fix: `check ${scheduler.inspectCommand(agent.label)}`,
        });
        continue;
      }
      const { lastExit, signal, log } = read.state;
      if (!signal && (lastExit === null || lastExit === 0)) continue;
      const lines = [
        `${agent.label}: ${signal ? 'terminated by signal' : 'last exit'} ${lastExit ?? 'unknown'}`,
      ];
      if (
        home &&
        log &&
        canonicalDirectory(dirname(log)) === canonicalDirectory(home) &&
        log.endsWith('.log')
      ) {
        const line = lastJobLine(log);
        if (line) lines.push(line);
      }
      failures.push({
        name: agent.label,
        ok: false,
        lines,
        fix: `check ${scheduler.inspectCommand(agent.label)}`,
      });
    }
  }
  return failures;
}

export function createJobsStep(
  options: JobsStepOptions = {},
): SetupStep<JobsFacts> {
  return {
    id: 'jobs',
    title: "the installation's jobs (launchd or systemd)",
    approval: "installs or switches the installation's jobs",

    async detect(context): Promise<Detected<JobsFacts>> {
      const userHome = context.userHome ?? context.env.HOME ?? homedir();
      const installation = installationName(context.env) ?? null;
      const { prefix, detectedPreset, dashboardConfig } = detectProjectSettings(
        context,
        userHome,
        installation ?? undefined,
        options.checkout,
      );
      const scheduler = setupScheduler({ ...context, userHome });
      const definitionsDirPresent = existsSync(scheduler.dir);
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
          const definition = scheduler.definitionPath(label);
          const defined = scheduler.defined(label);
          // Ask the scheduler whenever a definition or its folder exists so
          // jobs loaded without a definition (such as orphan reviews or a job
          // loaded from elsewhere) are detected and never silently overwritten.
          const loaded =
            (defined || definitionsDirPresent) && scheduler.loaded(label);
          const mode =
            defined && agentSpec.modeEnv
              ? scheduler.env(label, agentSpec.modeEnv)
              : null;
          const pausedBy =
            agentSpec.offFile &&
            context.home &&
            existsSync(join(context.home, agentSpec.offFile))
              ? agentSpec.offFile
              : null;
          return {
            name: agentSpec.name,
            label,
            definition,
            defined,
            loaded,
            mode,
            pausedBy,
          };
        });
        jobs[spec.id] = {
          category: spec.category,
          installed: agents.every((agent) => agent.defined && agent.loaded),
          agents,
        };
      }

      const facts: JobsFacts = {
        installation,
        prefix,
        dashboardConfig,
        userHome,
        scheduler: scheduler.kind,
        definitionsDir: scheduler.dir,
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
        `scheduler: ${scheduler.kind} (${scheduler.dir})`,
        ...specsFor(runtime).map((spec) =>
          detectJobLine(
            spec,
            jobs[spec.id],
            recycleAgent,
            definitionWord(scheduler.kind),
          ),
        ),
      ];
      return { facts, lines };
    },

    questions(detected, answers): Question[] {
      const { facts } = detected;
      const allInstallablePresent = specsFor(facts.runtime)
        .filter((spec) => spec.setup.installArgs !== null)
        .every(
          (spec) =>
            hasExistingDefinition(facts.jobs[spec.id]) ||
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
          prompt: 'Optional jobs (Space toggles, Enter accepts)',
          options: OPTIONAL_JOBS.map((value) => ({
            value,
            label: jobDescriptions[value],
          })),
          kind: 'list',
          suggestion: presetOptionalJobs(preset),
          reason: `${preset} preset includes all optional jobs by default`,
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
        const installArgs = spec.setup.installArgs;
        if (installArgs === null) continue;
        if (
          spec.category === 'optional' &&
          !optional.has(spec.id as OptionalJobId)
        )
          continue;
        const state = facts.jobs[spec.id];
        // Leave alone any job already installed, loaded, or with an existing
        // definition on disk so an owner's switch (such as dry) or bootout stays intact.
        if (
          state.installed ||
          hasExistingDefinition(state) ||
          state.agents.some((agent) => agent.loaded)
        )
          continue;
        // `recycle/install.sh dry` boots out and deletes `reviews`, so never
        // run it while `reviews` exists on disk or is loaded.
        if (
          spec.id === 'recycle' &&
          (reviewsAgent.defined || reviewsAgent.loaded)
        )
          continue;

        const labels = state.agents.map((agent) => agent.label).join(', ');
        const detail: string[] = [];
        for (const agent of state.agents) {
          detail.push(
            `label: ${agent.label}`,
            `${definitionWord(facts.scheduler)}: ${agent.definition}`,
          );
        }
        if (spec.id === 'recycle') {
          detail.push(
            `switch: FACTORY_RECYCLE=dry (verify switches it on after owner confirmation, which also loads ${reviewsAgent.label} from ${reviewsAgent.definition})`,
          );
        } else if (spec.setup.switchNote) {
          detail.push(`switch: ${spec.setup.switchNote}`);
        }

        changes.push({
          kind: 'command',
          summary: `${spec.setup.description} (${labels})`,
          command: 'bash',
          args: [join(facts.scriptsDir, spec.installer), ...installArgs],
          detail,
        });
      }
      return changes;
    },

    apply: performAll,

    async verify(context): Promise<Check[]> {
      const { facts } = await this.detect(context);
      const scheduler = setupScheduler(context);
      const word = definitionWord(scheduler.kind);
      const load = (agent: DetectedAgent) =>
        `load ${agent.label} with ${scheduler.loadCommand(agent.label)}`;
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
      const userHome = context.userHome ?? context.env.HOME ?? homedir();
      const targets = new Map([[facts.prefix, facts.installation]]);
      if (!facts.installation) {
        let entries: ReturnType<typeof readInstallations>['installations'] = [];
        try {
          entries = readInstallations(userHome).installations;
        } catch (error) {
          checks.push({
            name: 'installation-registry',
            ok: false,
            lines: [`Cannot read installation registry: ${String(error)}`],
            fix: 'repair installations.json and run doctor again',
          });
        }
        for (const { name, home } of entries) {
          if (name === 'default') continue;
          const settings = detectProjectSettings(
            context,
            userHome,
            name,
            join(home, 'product'),
          );
          targets.set(settings.prefix, name);
        }
        // An earlier uninstall may have released the registry entry first.
        const suffixes = new Set(
          FACTORY_JOBS.flatMap((job) => job.agents.map((agent) => agent.name)),
        );
        const longestFirst = [...suffixes].sort((a, b) => b.length - a.length);
        const bases = new Set([CREWMILL_JOB_PREFIX, facts.prefix]);
        for (const label of scheduler.labels()) {
          for (const base of bases) {
            if (
              label.startsWith(base) &&
              suffixes.has(label.slice(base.length))
            )
              continue;
            const stem = jobPrefixWithName(base, '');
            const start = stem.slice(0, -1);
            if (!label.startsWith(start)) continue;
            const suffix = longestFirst.find((agent) =>
              label.endsWith(stem.slice(-1) + agent),
            );
            if (!suffix) continue;
            const name = label.slice(
              start.length,
              label.length - suffix.length - 1,
            );
            try {
              checkInstallationName(name);
            } catch {
              continue;
            }
            targets.set(jobPrefixWithName(base, name), name);
          }
        }
      }
      for (const [prefix, installation] of targets) {
        const wrapper = join(
          userHome,
          '.local/bin',
          installation ? `crewmill-${installation}` : 'crewmill',
        );
        if (existsSync(wrapper)) continue;
        const remaining = FACTORY_JOBS.flatMap((job) => job.agents)
          .map((agent) => prefix + agent.name)
          .filter(
            (label) =>
              scheduler.defined(label) ||
              (existsSync(scheduler.dir) && scheduler.loaded(label)),
          );
        if (remaining.length) {
          checks.push({
            name: 'orphan-jobs',
            ok: false,
            lines: [
              `Missing ${wrapper} with jobs left behind: ${remaining.join(', ')}`,
            ],
            fix: `run ${installation ? `FACTORY_INSTALLATION=${installation} ` : ''}${join(facts.scriptsDir, 'install.sh')} --uninstall to finish removal`,
          });
        }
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
        if (spec.id === 'sweep') {
          const agent = state.agents[0]!;
          if (
            agent.defined &&
            agent.loaded &&
            scheduler.env(agent.label, 'FACTORY_SWEEP_WAKE') !== '300'
          )
            checks.push({
              name: 'sweep-interval',
              ok: false,
              lines: [
                'scratch sweep job is out of date: still wakes every hour',
              ],
              fix: `run ${join(facts.scriptsDir, spec.installer)} ${agent.mode === 'on' ? 'on' : 'dry'} to wake every five minutes`,
            });
        }
        if (spec.id === 'collect') {
          const agent = state.agents[0]!;
          const ok = agent.defined && agent.loaded;
          const installerPath = join(facts.scriptsDir, 'install.sh');
          const fix = ok
            ? undefined
            : agent.defined
              ? `${load(agent)} (or run ${installerPath})`
              : `run ${installerPath} to install the installation and ${agent.label}`;
          checks.push({
            name: 'collect',
            ok,
            lines: [detectJobLine(spec, state, recycleAgent, word)],
            ...(fix ? { fix } : {}),
          });
          continue;
        }

        if (spec.id === 'reviews') {
          const agent = state.agents[0]!;
          const recycleInstaller = join(facts.scriptsDir, 'recycle/install.sh');
          if (recycleAgent.loaded && recycleAgent.mode === 'on') {
            const ok = agent.defined && agent.loaded;
            checks.push({
              name: 'reviews',
              ok,
              lines: [
                `reviews (${agent.label}): ${formatAgentStatus(agent, word, spec.agents[0]!.modeEnv)}`,
              ],
              ...(ok
                ? {}
                : {
                    fix: `run ${recycleInstaller} on to load ${agent.label}`,
                  }),
            });
          } else if (!agent.defined && agent.loaded) {
            checks.push({
              name: 'reviews',
              ok: false,
              lines: [
                `reviews (${agent.label}): ${formatAgentStatus(agent, word, spec.agents[0]!.modeEnv)}`,
              ],
              fix: `run ${recycleInstaller} on after owner confirmation, or ${recycleInstaller} off to unload ${agent.label}`,
            });
          } else {
            checks.push({
              name: 'reviews',
              ok: true,
              lines: [
                agent.defined && agent.loaded
                  ? `reviews (${agent.label}): ${formatAgentStatus(agent, word, spec.agents[0]!.modeEnv)}`
                  : `reviews (${agent.label}): waiting for verify to switch recycle on`,
              ],
            });
          }
          continue;
        }

        if (spec.category === 'optional') {
          const selected = explicitOptional.has(spec.id as OptionalJobId);
          const anyPresentOrLoaded =
            hasExistingDefinition(state) ||
            state.agents.some((agent) => agent.loaded);
          if (!selected && !anyPresentOrLoaded) continue;
        }

        if (spec.id === 'recycle') {
          const agent = state.agents[0]!;
          const validMode = agent.mode === 'dry' || agent.mode === 'on';
          const ok = agent.defined && agent.loaded && validMode;
          const line = detectJobLine(spec, state, recycleAgent, word);
          const recycleInstaller = join(facts.scriptsDir, 'recycle/install.sh');
          let fix: string | undefined;
          if (!ok) {
            if (!facts.appPresent) {
              fix = `run ${join(facts.scriptsDir, 'install.sh')} first, then crewmill setup --only jobs`;
            } else if (
              !agent.defined &&
              (reviewsAgent.defined || reviewsAgent.loaded)
            ) {
              fix = `${reviewsAgent.label} is present or loaded without ${agent.label}; run ${recycleInstaller} on after owner confirmation, or ${recycleInstaller} off before installing dry`;
            } else if (!agent.defined && agent.loaded) {
              fix = `inspect ${agent.label} and run ${recycleInstaller} dry (or on after owner confirmation, or off to unload)`;
            } else if (agent.defined && !agent.loaded) {
              fix =
                agent.mode === 'on'
                  ? `${load(agent)} (or run ${recycleInstaller} on after owner confirmation)`
                  : `inspect ${agent.definition} and ${load(agent)} (or run ${recycleInstaller} dry, or on after owner confirmation)`;
            } else if (agent.defined && agent.loaded && !validMode) {
              fix = `inspect ${agent.definition} and run ${recycleInstaller} dry (or on after owner confirmation)`;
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

        // Setup may have just installed the job. Probe the running service on doctor passes.
        const unresponsive =
          context.checking === true &&
          spec.id === 'dashboard' &&
          state.installed &&
          !dashboardResponds(context.run, facts.dashboardConfig, context.env);
        const ok = state.installed && !unresponsive;
        const line = detectJobLine(spec, state, recycleAgent, word);
        const anyDefined = hasExistingDefinition(state);
        const anyLoaded = state.agents.some((agent) => agent.loaded);
        const existingMode =
          state.agents.length === 1 ? state.agents[0]!.mode : null;
        const setupArgs = spec.setup.installArgs ?? [];
        const installerArgs =
          existingMode && setupArgs.length > 0 ? [existingMode] : setupArgs;
        const installerCmd = [
          join(facts.scriptsDir, spec.installer),
          ...installerArgs,
        ].join(' ');
        let fix: string | undefined;
        if (unresponsive) {
          fix = 'check the dashboard log and its configured local port';
        } else if (!ok) {
          if (!facts.appPresent) {
            fix = `run ${join(facts.scriptsDir, 'install.sh')} first, then crewmill setup --only jobs`;
          } else if (anyDefined || anyLoaded) {
            const unloaded = state.agents.filter(
              (agent) => agent.defined && !agent.loaded,
            );
            fix =
              unloaded.length === 1 && state.agents.length === 1
                ? `${load(unloaded[0]!)} (or run ${installerCmd})`
                : `run ${installerCmd} to restore ${state.agents.map((agent) => agent.label).join(', ')}`;
          } else {
            fix = `run crewmill setup --only jobs (or ${installerCmd})`;
          }
        }
        checks.push({
          name: spec.id,
          ...(spec.id === 'dashboard'
            ? { result: { dashboard: state.installed } }
            : {}),
          ok,
          lines: unresponsive
            ? [line, 'dashboard did not answer its local HTTP probe']
            : [line],
          ...(fix ? { fix } : {}),
        });
      }

      return [...checks, ...failedJobs(facts, scheduler, context.home)];
    },
  };
}

export const jobsStep = createJobsStep();

import { commitIdentity } from './commit-identity.ts';
import {
  legacyInstallation,
  loadLegacyInstallation,
  resolveJobPrefix,
  selectLegacyInstallation,
} from './legacy-installation.ts';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  effectiveProjectConfig,
  mainSafetySettings,
  mainSafetySuiteRoots,
  watchRepairMode,
  noticeSettings,
  operationsPath,
  readOperations,
  reviewSessionSettings,
} from './project-operations.ts';
import {
  defaultBranch,
  FACTORY_CI,
  FACTORY_CONFIG,
  PRODUCT_DIR,
  settingsRevision,
} from './project-bootstrap.ts';
import { installationName, pathsWithName } from './installation.ts';
import { protectedIndex, readReminders } from './role-reminders.ts';
import { loadProjectSnapshot } from './project-file.ts';
import {
  factoryLandingQueue,
  NO_RUNNER_FLEET,
  productLandingQueue,
} from './project-defaults.ts';
export { GITHUB_ACTIONS_APP_ID } from './project-file.ts';
import { deriveProjectRoles, withSecondSeats } from './project-roles.ts';
import { compiledReviewPolicy } from './review-policy.ts';
import { claudeMemoryDir } from './local-settings.ts';
import type {
  BuilderSeat,
  LandingQueue,
  Project,
  ProjectConfig,
  RegexSpec,
} from './project-types.ts';

export type {
  BuilderKey,
  BuilderRole,
  BuilderSeat,
  LandingQueue,
  Project,
  ProjectConfig,
  RequiredCheck,
  Reviewer,
  Role,
} from './project-types.ts';
export { FACTORY_CI };

// The project file is read at the tip of the checkout's default branch, or,
// for the factory's own project, at the running app's commit on that branch;
// the legacy files at the same tip, resolved once for both (settingsRevision
// and settingsBranch in project-bootstrap.ts).
const {
  config: defaults,
  commit,
  deprecations,
  warnings,
} = loadProjectSnapshot(PRODUCT_DIR, settingsRevision());
// Legacy entrypoints stay on the one existing installation if the product
// configuration moves ahead of the Mac cutover. Custom projects keep their paths.
const legacy = legacyInstallation();
if (legacy?.repo === defaults.product.repo.toLowerCase())
  throw new Error(
    'The legacy factory repository must differ from the product repository',
  );
// A named installation (FACTORY_INSTALLATION) puts its name on every path it
// owns, so it shares nothing with the default one (installation.ts).
const installation = installationName();
const legacyPaths = selectLegacyInstallation({
  legacy,
  productRepo: defaults.product.repo,
  configuredHome: defaults.factoryPaths.home,
  installation,
  userHome: homedir(),
  factoryHome: process.env.FACTORY_HOME,
  checkout: PRODUCT_DIR,
});
const basePaths = legacyPaths
  ? {
      ...defaults.factoryPaths,
      home: legacyPaths.home,
      configDir:
        defaults.factoryPaths.configDir === FACTORY_CONFIG
          ? legacyPaths.configDir
          : defaults.factoryPaths.configDir,
      dashboardConfig: defaults.factoryPaths.dashboardConfig.startsWith(
        FACTORY_CONFIG + '/',
      )
        ? legacyPaths.configDir +
          defaults.factoryPaths.dashboardConfig.slice(FACTORY_CONFIG.length)
        : defaults.factoryPaths.dashboardConfig,
    }
  : defaults.factoryPaths;
export const FACTORY_PATHS = installation
  ? pathsWithName(basePaths, installation)
  : basePaths;
export const PROJECT_DEFAULTS = defaults;
const projectHome = resolve(
  process.env.FACTORY_HOME ||
    resolve(process.env.HOME || homedir(), FACTORY_PATHS.home),
);
export const OPERATIONS_PATH = operationsPath(
  resolve(process.env.FACTORY_INSTALLATION_HOME || projectHome),
  defaults.product.repo,
);
const operations = readOperations(
  OPERATIONS_PATH,
  resolve(projectHome, 'events.jsonl'),
);
export const COMMIT_IDENTITY = commitIdentity(operations.commitIdentity);
export const PROJECT_CONFIG = effectiveProjectConfig(defaults, operations);
const config = PROJECT_CONFIG;
export const PRODUCT_CONFIG_COMMIT = commit;
/** Deprecation notices for legacy settings read from `.factory/project.yml`. */
export const PROJECT_DEPRECATIONS: readonly string[] = deprecations;
/** Operational warnings for settings read from `.factory/project.yml`. */
export const PROJECT_WARNINGS: readonly string[] = warnings;

const regexp = ({ source, flags }: RegexSpec, field: string) => {
  try {
    return new RegExp(source, flags);
  } catch {
    throw new Error(
      '.factory/project.yml: project.' +
        field +
        ' is not a valid regular expression',
    );
  }
};

/**
 * The jobs a green nightly must have run and passed before a task closes
 * (close-tasks.ts); undefined when the project names none, which closes none.
 */
export const NIGHTLY_DEFERRED_JOBS: readonly RegExp[] | undefined =
  config.product.nightlyDeferredJobs?.map((spec, i) =>
    regexp(spec, `product.nightlyDeferredJobs[${i}]`),
  );

/** A merge-queue run's browser report jobs (queue-runs.ts); none when unset. */
export const BROWSER_REPORT_JOBS: readonly RegExp[] = (
  config.product.browserReportJobs ?? []
).map((spec, i) => regexp(spec, `product.browserReportJobs[${i}]`));

const ci = config.product.ci ?? {};

/**
 * The product's CI job and step names (`product.ci`), compiled. An unset
 * field is empty or undefined: the factory then knows no such job or step.
 * The CI readers (ci-jobs.ts, queue-runs.ts, main-safety-github.ts) read it.
 */
export const PRODUCT_CI = {
  rollUps: new Map<string, RegExp>(
    (ci.rollUps ?? []).map(({ job, reports }, i) => [
      job,
      regexp(reports, `product.ci.rollUps[${i}].reports`),
    ]),
  ),
  noVerdictJobs: (ci.noVerdictJobs ?? []).map((spec, i) =>
    regexp(spec, `product.ci.noVerdictJobs[${i}]`),
  ),
  queuePropagation: (ci.queuePropagation ?? []).map(
    ({ job, step, producers, browserReports }, i) => ({
      job,
      step,
      producers: [
        ...producers.map((spec, n) =>
          regexp(spec, `product.ci.queuePropagation[${i}].producers[${n}]`),
        ),
        ...(browserReports ? BROWSER_REPORT_JOBS : []),
      ],
    }),
  ),
  resultJob: ci.resultJob,
  pathsJob: ci.pathsJob,
  equivalentCheckoutStep: ci.equivalentCheckoutStep,
  laneSelector: ci.laneSelector,
  failureList: ci.failureList,
  fullRunInputs: ci.fullRunInputs ?? [],
} as const;

export const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const PRODUCT_LANDING_QUEUE: LandingQueue = productLandingQueue(config);
export const FACTORY_LANDING_QUEUE: LandingQueue = factoryLandingQueue(config);

const productMergeQueue =
  PRODUCT_LANDING_QUEUE.engine === 'mergify'
    ? {
        bot: PRODUCT_LANDING_QUEUE.bot,
        branchPrefix: PRODUCT_LANDING_QUEUE.branchPrefix,
        variable: PRODUCT_LANDING_QUEUE.variable,
        value: PRODUCT_LANDING_QUEUE.value,
      }
    : PRODUCT_LANDING_QUEUE.engine === 'github'
      ? {
          bot: '',
          branchPrefix: PRODUCT_LANDING_QUEUE.branchPrefix,
          variable: '',
          value: '',
        }
      : { bot: '', branchPrefix: '', variable: '', value: '' };

// An installation-local field the project file and the installation's
// operating settings both leave out is derived (local-settings.ts): the memory
// folder from the checkout, and an empty Paseo project ID or worktree folder,
// which the commands that need one resolve from Paseo's own listing.
// A product-only part the file leaves out is none (project-defaults.ts), read
// here as an empty value so the exported types stay those of a file that
// states it: no input command, no reset worker package, no train log issue.
export const PRODUCT = {
  ...config.product,
  mergeQueue: productMergeQueue,
  inputScript: config.product.inputScript ?? '',
  workerPackage: config.product.workerPackage ?? '',
  trainLogIssue: config.product.trainLogIssue ?? 0,
  paseoProjectId: config.product.paseoProjectId ?? '',
  paseoWorktrees: config.product.paseoWorktrees ?? '',
  memoryDir:
    config.product.memoryDir ??
    claudeMemoryDir(process.env.HOME || homedir(), config.product.checkout),
};
export const PRODUCT_REPO = PRODUCT.repo;
/** The configured builder seats. */
export const SEATS = config.builderSeats;
/** Every builder role: the configured seats, then their second sessions'. */
export const BUILDER_SEATS = withSecondSeats(SEATS);

export const projectRoles = <Seat extends BuilderSeat>(
  seats: readonly Seat[],
) =>
  deriveProjectRoles(seats, {
    quality: config.review.roles.g5.label,
    security: config.review.roles.g6.label,
  });

export const {
  BUILDERS,
  ROLE_LABEL,
  ROLE_NAMES,
  ROW,
  GATE_ROLES,
  KEY,
  NOTICE_ROLES,
  WRITER_ROLES,
  rosterRoleFor,
  isBuilderRole,
  seatOf,
  pairedRole,
} = projectRoles(SEATS);

/** The factory role of a Paseo role label that gets the notice, or undefined (own keys only: a label is Paseo data). */
export const noticeRole = (label: string): string | undefined =>
  Object.hasOwn(NOTICE_ROLES, label) ? NOTICE_ROLES[label] : undefined;

export const PROJECT: ProjectConfig = {
  ...config.project,
  roleLabels: Object.freeze(
    Object.fromEntries(
      Object.entries(ROLE_NAMES).map(([name, role]) => [
        name,
        ROLE_LABEL[role] ?? name,
      ]),
    ),
  ),
};

export const PLAN_ID = {
  source: config.planId.source,
  report: config.planId.report,
  wave: regexp(config.planId.wave, 'planId.wave'),
  taskWave: config.planId.taskWave
    ? regexp(config.planId.taskWave, 'planId.taskWave')
    : null,
  exact: regexp(config.planId.exact, 'planId.exact'),
  title: regexp(config.planId.title, 'planId.title'),
  criterion: regexp(config.planId.criterion, 'planId.criterion'),
  words: regexp(config.planId.words, 'planId.words'),
  coverageTask: regexp(config.planId.coverageTask, 'planId.coverageTask'),
  coverageRefs: regexp(config.planId.coverageRefs, 'planId.coverageRefs'),
};

export const OWNER_MARKER_NAMES = {
  session: 'factory-owner',
  role: 'factory-owner-role',
  project: 'factory-owner-project',
} as const;

type OwnerMarker = keyof typeof OWNER_MARKER_NAMES;

const OWNER_MARKER = {
  session: new RegExp(
    `<!-- ${OWNER_MARKER_NAMES.session}: ([A-Za-z0-9-]+) -->`,
  ),
  role: new RegExp(`<!-- ${OWNER_MARKER_NAMES.role}: ([a-z][a-z0-9-]*) -->`),
  // The project's session team (`project.team`, a slug).
  project: new RegExp(
    `<!-- ${OWNER_MARKER_NAMES.project}: ([a-z][a-z0-9-]*) -->`,
  ),
};

/** A project marker value already in the opaque form. */
const OPAQUE_PROJECT = /^p-[0-9a-f]{12}$/;

/**
 * The value a body's project marker carries for a session team: a stable
 * pseudonym, so the factory's public repository does not name the project. It
 * hides the name from a reader, not from somebody who guesses it.
 */
export const projectMarkerValue = (team: string) =>
  OPAQUE_PROJECT.test(team)
    ? team
    : `p-${createHash('sha256').update(`crewmill-project:${team}`).digest('hex').slice(0, 12)}`;

/**
 * Whether a project marker's value names this session team: the opaque form,
 * or the team itself as bodies stamped before it carry, so an open pull
 * request keeps its project through and after the switch.
 */
export const namesTeam = (value: string | null | undefined, team: string) =>
  value != null && (value === team || value === projectMarkerValue(team));

export const ownerMarker = (kind: OwnerMarker, value: string) =>
  `<!-- ${OWNER_MARKER_NAMES[kind]}: ${kind === 'project' ? projectMarkerValue(value) : value} -->`;

export function matchOwnerMarker(
  kind: OwnerMarker,
  body: string,
): RegExpExecArray | null {
  return OWNER_MARKER[kind].exec(body);
}

/** A release branch a fix may land on: exactly `release/<name>`. */
const RELEASE_BASE = /^release\/[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * A base the factory queues a product pull request into: the product's base,
 * or a release branch for a cherry-picked fix (issue 505, release flow). Only
 * admission uses it; anything that means "this changes the base branch"
 * (issue closing, the release log, main-revert) still asks for PRODUCT.base.
 */
export const isLandingBase = (ref: unknown): ref is string =>
  ref === PRODUCT.base ||
  (typeof ref === 'string' && RELEASE_BASE.test(ref) && !ref.includes('..'));

export const ownerOf = (body: string | null | undefined) =>
  matchOwnerMarker('session', body ?? '')?.[1] ?? null;

/** The session team a pull request body names as its project: `<!-- factory-owner-project: shop -->`. */
export const ownerProjectOf = (body: string | null | undefined) =>
  matchOwnerMarker('project', body ?? '')?.[1] ?? null;

/**
 * Whether a role line or a branch (`platform/...`) on a pull request of this
 * project's repository may name a builder of this project. The builders of an
 * installation's projects share role names, and the factory repository holds
 * every project's factory pull requests (issue 342), so the body must name
 * this project (`factory-owner-project`). A body without that line, from
 * before it existed, may name one only in a project's own repository, which no
 * other project's seat opens pull requests in; in the factory repository it is
 * owned only by the session its `factory-owner` line names.
 */
export function namesThisProject(body: string | null | undefined): boolean {
  return pullOfProject(body, PROJECT.team, sharedRepository());
}

/** Whether this project's repository is the factory's, which every project's seats open pull requests in. */
export const sharedRepository = () =>
  PRODUCT.repo.toLowerCase() === FACTORY.repo.toLowerCase();

/** namesThisProject for a project's session team, in a repository shared with other projects or not. */
export function pullOfProject(
  body: string | null | undefined,
  team: string,
  shared: boolean,
): boolean {
  const project = ownerProjectOf(body);
  return project === null ? !shared : namesTeam(project, team);
}

export const FACTORY_JOB_PREFIX = resolveJobPrefix(config.factoryJobPrefix, {
  legacyPrefix: legacyPaths?.jobPrefix,
  installation,
});

/** Scheduled installation-wide jobs use the root product's reviewed settings,
 * exactly as the installer does. A secondary project can have its own prefix. */
export function installationJobPrefix(root: string): string | undefined {
  const home = resolve(root);
  const checkout = resolve(home, 'product');
  if (home === projectHome && PRODUCT_DIR === checkout)
    return FACTORY_JOB_PREFIX;
  try {
    const tip = defaultBranch(checkout);
    const { config: rootConfig } = loadProjectSnapshot(checkout, tip);
    const legacy = loadLegacyInstallation(checkout, undefined, () => tip);
    if (legacy?.repo === rootConfig.product.repo.toLowerCase())
      return undefined;
    const selected = selectLegacyInstallation({
      legacy,
      productRepo: rootConfig.product.repo,
      configuredHome: rootConfig.factoryPaths.home,
      installation,
      userHome: homedir(),
      factoryHome: home,
      checkout,
    });
    return resolveJobPrefix(rootConfig.factoryJobPrefix, {
      legacyPrefix: selected?.jobPrefix,
      installation,
    });
  } catch {
    // An unreadable root configuration cannot establish a live shared job.
    return undefined;
  }
}
// The retired agents are the default installation's; a named one never had them.
export const RETIRED_JOBS = installation ? [] : config.retiredJobs;
export const DASHBOARD_NAME = config.dashboardName;
/** The project's runner fleet: no hosts, pool or label when it has none. */
export const RUNNER_CONFIG = config.runner ?? NO_RUNNER_FLEET;
export const G6_APPROVAL = config.review.g6Approval;
export const REVIEW_SESSION_LIMITS = reviewSessionSettings(config.review);
export const reviewSessionLimit = (reviewer: 'g5' | 'g6') =>
  REVIEW_SESSION_LIMITS[reviewer];

const { g5, g6 } = config.factory.reviewers;
/** G6's reviewer name in FACTORY.reviewers (fork-release.ts). */
export const G6_NAME = g6.name;
export const REVIEW_COMMENT = {
  g5: regexp(g5.header, 'factory.reviewers.g5.header'),
  g5Verdict: regexp(g5.verdict.word, 'factory.reviewers.g5.verdict.word'),
  g6: regexp(g6.header, 'factory.reviewers.g6.header'),
};

const reviewRoles = config.review.roles;
export const REVIEW_ROLES = {
  g5: {
    role: 'qualityReviewer',
    label: reviewRoles.g5.label,
    header: (number: number, head: string) =>
      reviewRoles.g5.header
        .replaceAll('{number}', () => String(number))
        .replaceAll('{head}', () => head),
  },
  g6: {
    role: 'securityReviewer',
    label: reviewRoles.g6.label,
    header: (_number: number, head: string, verdict: string) =>
      reviewRoles.g6.header
        .replaceAll(
          '{verdict}',
          () =>
            reviewRoles.g6.verdicts[
              verdict as keyof typeof reviewRoles.g6.verdicts
            ] ?? verdict.toLowerCase(),
        )
        .replaceAll('{head}', () => head),
  },
} as const;

export const STANDING: Readonly<
  Record<string, (typeof config.standing)['reviewer']>
> = {
  [REVIEW_ROLES.g5.label]: config.standing.reviewer,
  [REVIEW_ROLES.g6.label]: config.standing.security,
};
export const REPORT_ONLY_ROLES = new Set(config.reportOnlyRoles);
export const GATES = [REVIEW_ROLES.g5.label, REVIEW_ROLES.g6.label] as const;
export const RETIRED_ROLES = config.retiredRoles;

export const G6_EXEMPT: readonly RegExp[] = config.review.exempt.map(
  (spec, index) => regexp(spec, 'review.exempt[' + index + ']'),
);

export const REVIEW_POLICY = compiledReviewPolicy(config.review);
export const gatesForPaths = REVIEW_POLICY.gatesForPaths;
export const needsG6Review = (path: string) =>
  REVIEW_POLICY.gatesForPath(path).includes('g6');

const reminderIndex = protectedIndex(defaults) && protectedIndex(config);

export function withRoleReminders(
  prompt: string,
  role: string,
  now = new Date(),
) {
  if (!reminderIndex) return prompt;
  const target =
    SEATS.find((seat) => seat.role === seatOf(role))?.label ?? role;
  const block = readReminders(
    PRODUCT_DIR,
    PRODUCT_CONFIG_COMMIT,
    reminderIndex,
    target,
    now,
  );
  return block ? prompt + '\n\n' + block : prompt;
}

const { landing, ...factoryRest } = config.factory;
delete factoryRest.mergeQueue;
const factoryMergeQueue =
  FACTORY_LANDING_QUEUE.engine === 'mergify'
    ? {
        bot: FACTORY_LANDING_QUEUE.bot,
        branchPrefix: FACTORY_LANDING_QUEUE.branchPrefix,
        variable: FACTORY_LANDING_QUEUE.variable,
        value: FACTORY_LANDING_QUEUE.value,
        ...(FACTORY_LANDING_QUEUE.freezeVariable !== undefined
          ? { freezeVariable: FACTORY_LANDING_QUEUE.freezeVariable }
          : {}),
      }
    : undefined;
export const FACTORY: Project = {
  ...factoryRest,
  ...(config.product.repo === factoryRest.repo &&
  config.review.policy?.carryPaths
    ? { carryPaths: config.review.policy.carryPaths }
    : {}),
  ...(factoryMergeQueue ? { mergeQueue: factoryMergeQueue } : {}),
  ...(FACTORY_LANDING_QUEUE.engine !== 'none'
    ? { landingQueue: FACTORY_LANDING_QUEUE }
    : {}),
  reviewers: [
    {
      name: g5.name,
      header: REVIEW_COMMENT.g5,
      verdict: {
        approves: regexp(
          g5.verdict.approves,
          'factory.reviewers.g5.verdict.approves',
        ),
        word: REVIEW_COMMENT.g5Verdict,
      },
      needed: REVIEW_POLICY.gateNeeded('g5'),
      inDefault: REVIEW_POLICY.gateInDefault('g5'),
    },
    {
      name: g6.name,
      header: REVIEW_COMMENT.g6,
      needed: REVIEW_POLICY.gateNeeded('g6'),
      inDefault: REVIEW_POLICY.gateInDefault('g6'),
      requiresCleanMerge: true,
      ...(config.product.repo.toLowerCase() ===
        factoryRest.repo.toLowerCase() && reminderIndex
        ? { exactHeadPath: reminderIndex }
        : {}),
    },
  ],
  landing: landing && {
    issueRepo: landing.issueRepo,
    fixLine: regexp(landing.fixLine, 'factory.landing.fixLine'),
  },
};

// The factory owns its check even when the factory itself is the product.
export function reviewGateFor(
  repo: string,
  factory: Pick<Project, 'repo' | 'gateCheck'> = FACTORY,
  product: Pick<typeof PRODUCT, 'repo' | 'reviewGates'> = PRODUCT,
) {
  if (repo.toLowerCase() === factory.repo.toLowerCase() && factory.gateCheck)
    return { name: factory.gateCheck.name, appId: factory.gateCheck.app.id };
  return repo.toLowerCase() === product.repo.toLowerCase()
    ? product.reviewGates
    : undefined;
}

export const TASK_PROJECT = {
  ...config.task,
  urgentFastStart: config.task.urgentFastStart ?? true,
  capabilities: config.task.capabilities ?? [],
  bundleChangedLines: config.task.bundleChangedLines ?? 600,
  verificationIssue: config.task.verificationIssue ?? null,
  name: PRODUCT.name,
  team: PROJECT.team,
  factoryNotes: fileURLToPath(
    new URL('../../docs/notes/README.md', import.meta.url),
  ),
  /** How the lead runs setup for the owner, which the lead's prompts name. */
  setupNote: fileURLToPath(
    new URL('../../docs/notes/setup.md', import.meta.url),
  ),
  costFactor: PROJECT.costNoteMultiple,
  taskBackstopMs: 3 * 60 * 60_000,
  maxResumes: config.task.maxResumes ?? 2,
  taskHardStopMs: 8 * 60 * 60_000,
};

export const WATCH_ROUTE_OVERRIDES = config.watch?.routes ?? {};
/** Whether the watch job runs lead-safe doctor repairs: off, dry or on. */
export const WATCH_REPAIRS = watchRepairMode(config);

export const DEPLOYMENT_SETTINGS = {
  stagingHealth: Boolean(PRODUCT.health?.staging),
  productionHealth: Boolean(PRODUCT.health?.production),
  stagingWorkflow: Boolean(PRODUCT.workflows.staging),
  productionSmoke: Boolean(PRODUCT.workflows.productionSmoke),
};

export const MAIN_HEALTH = config.mainHealth ?? null;
/** Heavy checks a builder requests per head; null runs them on every push as today. */
export const CHECK_REQUEST = config.checks?.request ?? null;
export const MAIN_SAFETY = mainSafetySettings(config);
export const MAIN_SAFETY_SUITE_ROOTS = mainSafetySuiteRoots(config);
export const NOTICE_SETTINGS = noticeSettings(config);
export const USAGE_POLICY = config.usage;
// The reset job pins the recipe bytes, including the inline string lists.
export const RESET_RECIPES_TEXT =
  config.resetRecipes &&
  JSON.stringify(config.resetRecipes, null, 2).replace(
    /\[\n(?: +".*",?\n)+ +\]/g,
    (list) =>
      '[' +
      (JSON.parse(list) as string[])
        .map((item) => JSON.stringify(item))
        .join(', ') +
      ']',
  ) + '\n';
export const OPS_HOOKS = config.ops;

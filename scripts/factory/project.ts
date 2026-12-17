import { legacyInstallation } from './legacy-installation.ts';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  effectiveProjectConfig,
  operationsPath,
  readOperations,
} from './project-operations.ts';
import {
  FACTORY_CI,
  FACTORY_CONFIG,
  FACTORY_HOME,
  PRODUCT_DIR,
  factoryJobPrefixes,
} from './project-bootstrap.ts';
import {
  installationName,
  jobPrefixWithName,
  pathsWithName,
} from './installation.ts';
import { loadProjectSnapshot } from './project-file.ts';
export { GITHUB_ACTIONS_APP_ID } from './project-file.ts';
import { deriveProjectRoles, withSecondSeats } from './project-roles.ts';
import type {
  BuilderSeat,
  Project,
  ProjectConfig,
  RegexSpec,
} from './project-types.ts';

export type {
  BuilderKey,
  BuilderRole,
  BuilderSeat,
  Project,
  ProjectConfig,
  RequiredCheck,
  Reviewer,
  Role,
} from './project-types.ts';
export { FACTORY_CI };

const { config: defaults, commit } = loadProjectSnapshot(PRODUCT_DIR);
// Legacy entrypoints stay on the one existing installation if the product
// configuration moves ahead of the Mac cutover. Custom projects keep their paths.
const legacy = legacyInstallation();
if (legacy?.repo === defaults.product.repo.toLowerCase())
  throw new Error(
    'The legacy factory repository must differ from the product repository',
  );
const legacyHome = legacy && resolve(homedir(), legacy.home);
const legacyPaths =
  legacy &&
  legacyHome &&
  !installationName() &&
  defaults.factoryPaths.home === FACTORY_HOME &&
  (process.env.FACTORY_HOME
    ? resolve(process.env.FACTORY_HOME) === legacyHome
    : PRODUCT_DIR === resolve(legacyHome, 'product'))
    ? legacy
    : undefined;
// A named installation (FACTORY_INSTALLATION) puts its name on every path it
// owns, so it shares nothing with the default one (installation.ts).
const installation = installationName();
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
export const PROJECT_CONFIG = effectiveProjectConfig(
  defaults,
  readOperations(OPERATIONS_PATH, resolve(projectHome, 'events.jsonl')),
);
const config = PROJECT_CONFIG;
export const PRODUCT_CONFIG_COMMIT = commit;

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

export const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const PRODUCT = config.product;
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
} as const;

type OwnerMarker = keyof typeof OWNER_MARKER_NAMES;

const OWNER_MARKER = {
  session: new RegExp(
    `<!-- ${OWNER_MARKER_NAMES.session}: ([A-Za-z0-9-]+) -->`,
  ),
  role: new RegExp(`<!-- ${OWNER_MARKER_NAMES.role}: ([a-z][a-z0-9-]*) -->`),
};

export const ownerMarker = (kind: OwnerMarker, value: string) =>
  `<!-- ${OWNER_MARKER_NAMES[kind]}: ${value} -->`;

export function matchOwnerMarker(
  kind: OwnerMarker,
  body: string,
): RegExpExecArray | null {
  return OWNER_MARKER[kind].exec(body);
}

export const ownerOf = (body: string | null | undefined) =>
  matchOwnerMarker('session', body ?? '')?.[1] ?? null;

const basePrefix =
  legacyPaths && factoryJobPrefixes().includes(config.factoryJobPrefix)
    ? legacyPaths.jobPrefix
    : config.factoryJobPrefix;
export const FACTORY_JOB_PREFIX = installation
  ? jobPrefixWithName(basePrefix, installation)
  : basePrefix;
// The retired agents are the default installation's; a named one never had them.
export const RETIRED_JOBS = installation ? [] : config.retiredJobs;
export const DASHBOARD_NAME = config.dashboardName;
export const RUNNER_CONFIG = config.runner;
export const G6_APPROVAL = config.review.g6Approval;

const { g5, g6 } = config.factory.reviewers;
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

const scriptReadMarkdown = config.review.scriptReadMarkdown;
export const G6_EXEMPT: readonly RegExp[] = config.review.exempt.map(
  (spec, index) => regexp(spec, 'review.exempt[' + index + ']'),
);

export const needsG6Review = (path: string) =>
  path.split('/').includes('..') ||
  scriptReadMarkdown.includes(path) ||
  !G6_EXEMPT.some((exempt) => exempt.test(path));

const { landing } = config.factory;
export const FACTORY: Project = {
  ...config.factory,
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
    },
    {
      name: g6.name,
      header: REVIEW_COMMENT.g6,
      needed: needsG6Review,
      requiresCleanMerge: true,
    },
  ],
  landing: landing && {
    issueRepo: landing.issueRepo,
    fixLine: regexp(landing.fixLine, 'factory.landing.fixLine'),
  },
};

export const TASK_PROJECT = {
  ...config.task,
  capabilities: config.task.capabilities ?? [],
  bundleChangedLines: config.task.bundleChangedLines ?? 600,
  verificationIssue: config.task.verificationIssue ?? null,
  name: PRODUCT.name,
  team: PROJECT.team,
  factoryNotes: fileURLToPath(
    new URL('../../docs/notes/README.md', import.meta.url),
  ),
  costFactor: PROJECT.costNoteMultiple,
  taskBackstopMs: 3 * 60 * 60_000,
  taskHardStopMs: 8 * 60 * 60_000,
};

export const MAIN_HEALTH = config.mainHealth ?? null;
export const USAGE_POLICY = config.usage;
// The reset job pins the recipe bytes, including the inline string lists.
export const RESET_RECIPES_TEXT =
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

// The defaults layer of `.factory/project.yml` (docs/reference/project-file-defaults.md).
// A project file states only what is its own: every section it leaves out takes
// the default below, and a section that serves only some products (a runner
// fleet, staging, resets, databases, a train log, a reset worker) defaults to
// none, so that part of the factory stays off. `preset` picks the defaults
// that depend on how the project is run: its review policy.
//
// The loader checks the file against the schema first, so a misspelt field
// still fails with its path, then fills in what the file leaves out. A file
// that states every field loads exactly as written.
import {
  CREWMILL_JOB_PREFIX,
  FACTORY_CI,
  FACTORY_CONFIG,
  FACTORY_HOME,
  FACTORY_SCRATCH,
} from './project-bootstrap.ts';
import type {
  BuilderSeat,
  LandingQueue,
  ProjectFile,
  RegexSpec,
  ReviewPolicy,
} from './project-types.ts';

/** Default draft branch prefix for GitHub's native merge queue. */
export const DEFAULT_GITHUB_QUEUE_PREFIX = 'gh-readonly-queue/';

/** Default Mergify settings when `landing.queue.engine` is `mergify`. */
export const DEFAULT_MERGIFY_QUEUE = {
  bot: 'mergify[bot]',
  branchPrefix: 'mergify/merge-queue/',
  variable: 'MERGE_QUEUE',
  value: 'mergify',
} as const;

/** What the schema lets a project file write under `landing.queue`. */
export type LandingQueueInput =
  | { engine: 'none' }
  | {
      engine: 'github';
      branchPrefix?: string;
      freezeVariable?: string;
    }
  | {
      engine: 'mergify';
      bot?: string;
      branchPrefix?: string;
      variable?: string;
      value?: string;
      freezeVariable?: string;
    };

/** How a project is run: `custom` (or no preset) adds no review policy of its own. */
export const PRESETS = ['solo', 'team', 'custom'] as const;
export type Preset = (typeof PRESETS)[number];

export const GITHUB_ACTIONS_APP_ID = 15368;

/**
 * The app ID of the review-gates check a project that publishes none takes:
 * GraphQL's largest Int, which no GitHub App has, so the factory reads no
 * review-gates check for it and a check of that name from any app is not one.
 */
export const NO_REVIEW_GATES_APP_ID = 2147483647;

/**
 * The runner settings of a project with no self-hosted CI fleet: no hosts, no
 * pool and no fleet label, which the fleet watchdog, the hardware probe and a
 * nightly dispatch take as none (project.ts `RUNNER_CONFIG`).
 */
export const NO_RUNNER_FLEET: NonNullable<ProjectFile['runner']> = {
  project: '',
  bakeProject: '',
  userdataContext: '',
  hosts: [],
  rootCollectorHosts: [],
  nightlyPool: '',
  fleetLabels: { train: '', light: '' },
};

/** A seat of the file: `slots` of one role, each with a derived row and key. */
export interface BuilderSeatInput {
  role: string;
  row?: string;
  key?: string;
  label?: string;
  slots?: number;
}

type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

/** What the schema lets a project file say: `ProjectFile` with its defaults left out. */
export type ProjectFileInput = Optional<
  Omit<
    ProjectFile,
    | 'landing'
    | 'product'
    | 'builderSeats'
    | 'project'
    | 'factoryPaths'
    | 'review'
    | 'standing'
    | 'task'
    | 'usage'
    | 'ops'
  >,
  | 'planId'
  | 'factoryJobPrefix'
  | 'retiredJobs'
  | 'dashboardName'
  | 'reportOnlyRoles'
  | 'retiredRoles'
  | 'factory'
> & {
  landing?: {
    queue: LandingQueueInput;
  };
  product: Optional<
    Omit<ProjectFile['product'], 'labels' | 'workflows'>,
    | 'owner'
    | 'name'
    | 'paseoProject'
    | 'paseoWorktreeRoot'
    | 'checkout'
    | 'programDir'
    | 'checkoutFromProgram'
    | 'plansDir'
    | 'teamDoc'
    | 'ledger'
    | 'releaseLog'
    | 'reviewGates'
    | 'prCheck'
    | 'mergeQueue'
  > & {
    labels?: Partial<ProjectFile['product']['labels']>;
    workflows?: Partial<ProjectFile['product']['workflows']>;
  };
  builderSeats: BuilderSeatInput[];
  project?: Partial<ProjectFile['project']>;
  factoryPaths?: Partial<ProjectFile['factoryPaths']>;
  review?: Optional<
    Omit<ProjectFile['review'], 'policy'>,
    'g6Approval' | 'roles' | 'exempt' | 'scriptReadMarkdown'
  > & { policy?: Optional<ReviewPolicy, 'maxRounds' | 'classes'> };
  standing?: Partial<ProjectFile['standing']>;
  task?: Partial<ProjectFile['task']>;
  usage?: Partial<ProjectFile['usage']>;
  ops?: Partial<ProjectFile['ops']>;
};

const regex = (source: string, flags = ''): RegexSpec => ({ source, flags });

const DEFAULT_LABELS: ProjectFile['product']['labels'] = {
  role: 'role:',
  size: 'size:',
  wave: 'wave:',
  epic: 'epic:',
  type: 'type:',
  task: 'type:task',
  epicType: 'type:epic',
  deferred: ['parked'],
  blocked: 'blocked',
  trainPriority: 'train-priority',
  releaseCritical: 'release-critical',
  flaky: 'flaky',
  bug: 'bug',
  ready: 'ready',
  noTask: 'no-task',
  needsG6: 'needs-g6',
  risk: 'risk:',
  taskSession: 'task',
};

/**
 * Plan IDs such as `p1-AUTH-01`: wave `p1`, epic `AUTH`, task 01. A project
 * with no plans has no task with such an ID, so they name nothing.
 */
const DEFAULT_PLAN_ID: ProjectFile['planId'] = {
  source: String.raw`p[1-9]-[A-Z][A-Z0-9]*-\d{2}`,
  wave: regex('^p[1-9]$'),
  taskWave: regex('^(p[1-9])-'),
  report: '^p[1-9]-[A-Z][A-Z0-9]*-[0-9]{2}$',
  exact: regex(String.raw`^p[1-9]-[A-Z][A-Z0-9]*-\d{2}$`),
  coverageTask: regex(String.raw`^p[1-9]-[A-Z][A-Z0-9]*-\d{2}$`),
  coverageRefs: regex(
    String.raw`\brefs:?[ \t]+([\w-]+(?:\.AC\d+)?(?:(?:[ \t]*,[ \t]*|[ \t]+and[ \t]+)p[1-9]-[\w-]*(?:\.AC\d+)?)*)`,
    'gi',
  ),
  title: regex(String.raw`^(p[1-9]-[A-Z][A-Z0-9]*-\d{2})\b`),
  criterion: regex(String.raw`^(p[1-9]-[A-Z][A-Z0-9]*-\d{2})\.`),
  words: regex(String.raw`\bp[1-9]-[A-Z][A-Z0-9]*-\d{2}\b`, 'g'),
};

const DEFAULT_REVIEW_ROLES: ProjectFile['review']['roles'] = {
  g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
  g6: {
    label: 'security',
    header: 'g6-{verdict} {head}',
    verdicts: {
      APPROVE: 'approved',
      CHANGES: 'changes',
      WITHDRAWN: 'withdrawn',
    },
  },
};

/** How the G5 and G6 verdict comments the factory posts read. */
const DEFAULT_REVIEWERS: ProjectFile['factory']['reviewers'] = {
  g5: {
    name: 'G5',
    header: regex(
      String.raw`^\s*### G5 (?:scoped )?(?:review|re-review|re-check|re-confirm|re-approve|re-approval) of #(?<number>\d+) at (?<sha>[0-9a-f]{40})`,
    ),
    verdict: {
      approves: regex('^APPROVE$'),
      word: regex(String.raw`\*\*(APPROVE|CHANGES|WITHDRAWN)`),
    },
  },
  g6: {
    name: 'G6',
    header: regex(
      String.raw`^\s*(?:g6-approved|g6-(?<negative>changes|withdrawn)) (?<sha>[0-9a-f]{40})\b`,
    ),
  },
};

/**
 * Documentation: `docs/` and Markdown, but for agent configuration, which
 * sessions load as instructions: no path with a part that starts with a dot
 * (`.claude/` commands and skills, `.github/` instructions, `.cursor/` rules)
 * and no `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` in any folder.
 */
const DOCS_PATHS = [
  regex(
    String.raw`^(?!(?:.*/)?\.)(?!(?:.*/)?(?:AGENTS|CLAUDE|GEMINI)\.md$)(?:docs/|.*\.md$)`,
  ),
];

/**
 * The paths a `team` project's G6 reviews besides G5: workflows, the
 * project's factory and merge queue settings, CODEOWNERS, package manifests
 * and lockfiles, and any path with an auth (authn, authz, authentication,
 * authorization, oauth), crypto, security, secrets or credentials part.
 */
const TEAM_G6_PATHS = [
  regex(String.raw`^\.github/`),
  regex(String.raw`^\.factory/`),
  regex(String.raw`^\.mergify\.yml$`),
  regex(String.raw`(?:^|/)CODEOWNERS$`),
  regex(
    String.raw`(?:^|/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|Gemfile(?:\.lock)?|go\.(?:mod|sum)|Cargo\.(?:toml|lock))$`,
  ),
  regex(
    String.raw`(?:^|/)(?:[Oo]?[Aa]uth(?:[nNzZ]|entication|orization)?|[Cc]rypto(?:graphy)?|[Ss]ecurity|[Ss]ecrets?|[Cc]redentials?)(?:/|[._-]|$)`,
  ),
];

/** The review policy each preset takes when the file sets none. */
export const PRESET_REVIEW_POLICY: Record<
  Exclude<Preset, 'custom'>,
  ReviewPolicy
> = {
  // Owner decision 4 of the easy-setup plan: G5 on every code change, and a
  // documentation-only change lands on green CI.
  solo: {
    maxRounds: 2,
    default: ['g5'],
    classes: [{ name: 'docs', paths: DOCS_PATHS, gates: [] }],
  },
  team: {
    maxRounds: 2,
    default: ['g5', 'g6'],
    classes: [
      { name: 'sensitive', paths: TEAM_G6_PATHS, gates: ['g5', 'g6'] },
      { name: 'other', paths: [regex('^')], gates: ['g5'] },
    ],
  },
};

const titleCase = (part: string) =>
  part.charAt(0).toUpperCase() + part.slice(1);

const roleParts = (role: string) => role.split('-').filter(Boolean);

/** `platform-a`: row `Platform A`. */
export const seatRow = (role: string) =>
  roleParts(role).map(titleCase).join(' ');

/** `platform-a`: key `platformA`. */
export const seatKey = (role: string) =>
  roleParts(role)
    .map((part, index) => (index ? titleCase(part) : part))
    .join('');

/**
 * The seats a file's entry stands for. One slot is the role itself; more are
 * `<role>-a`, `<role>-b` and so on, each with its own row and key and the
 * role as their shared issue label (`role:<role>`).
 */
export function expandSeat(seat: BuilderSeatInput): BuilderSeat[] {
  const { slots, ...rest } = seat;
  const one = (role: string, row?: string, key?: string): BuilderSeat => ({
    ...rest,
    role,
    row: row ?? seatRow(role),
    key: key ?? seatKey(role),
    label: seat.label ?? seat.role,
  });
  if (slots === undefined || slots === 1)
    return [one(seat.role, seat.row, seat.key)];
  return Array.from({ length: slots }, (_, index) => {
    const letter = String.fromCharCode(97 + index);
    const role = `${seat.role}-${letter}`;
    return one(
      role,
      seat.row && `${seat.row} ${letter.toUpperCase()}`,
      seat.key && `${seat.key}${letter.toUpperCase()}`,
    );
  });
}

/** A slug of the repository's name for `project.team` and `task.prefix`. */
export function repositorySlug(name: string) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'project';
  return /^[a-z]/.test(slug) ? slug : `p-${slug}`;
}

const programDepth = (programDir: string) =>
  programDir
    .split('/')
    .map(() => '..')
    .join('/');

function reviewPolicy(
  preset: Preset | undefined,
  policy: NonNullable<ProjectFileInput['review']>['policy'],
): ReviewPolicy | undefined {
  const base =
    preset && preset !== 'custom' ? PRESET_REVIEW_POLICY[preset] : undefined;
  if (!policy) return base;
  return {
    ...policy,
    maxRounds:
      policy.maxRounds !== undefined
        ? policy.maxRounds
        : (base?.maxRounds ?? 2),
    classes: policy.classes ?? base?.classes ?? [],
  };
}

/** A review section's own fields, besides its policy, which has defaults of its own. */
function withoutPolicy(review: ProjectFileInput['review']) {
  const fields = { ...review };
  delete fields.policy;
  return fields as Omit<NonNullable<ProjectFileInput['review']>, 'policy'>;
}

/** Fill engine-specific defaults on a `landing.queue` declaration. */
export function normalizeLandingQueue(input: LandingQueueInput): LandingQueue {
  if (input.engine === 'none') return { engine: 'none' };
  if (input.engine === 'github') {
    return {
      engine: 'github',
      branchPrefix: input.branchPrefix ?? DEFAULT_GITHUB_QUEUE_PREFIX,
      ...(input.freezeVariable !== undefined
        ? { freezeVariable: input.freezeVariable }
        : {}),
    };
  }
  return {
    engine: 'mergify',
    bot: input.bot ?? DEFAULT_MERGIFY_QUEUE.bot,
    branchPrefix: input.branchPrefix ?? DEFAULT_MERGIFY_QUEUE.branchPrefix,
    variable: input.variable ?? DEFAULT_MERGIFY_QUEUE.variable,
    value: input.value ?? DEFAULT_MERGIFY_QUEUE.value,
    ...(input.freezeVariable !== undefined
      ? { freezeVariable: input.freezeVariable }
      : {}),
  };
}

/** The effective landing queue of a project file (new `landing.queue` or legacy fallback). */
export function resolveLandingQueue(config: ProjectFile): LandingQueue {
  if (config.landing) return config.landing.queue;
  if (config.factory.mergeQueue)
    return { engine: 'mergify', ...config.factory.mergeQueue };
  if (config.product.mergeQueue)
    return { engine: 'mergify', ...config.product.mergeQueue };
  return { engine: 'none' };
}

/** The effective merge-queue configuration for the product repository. */
export function productLandingQueue(config: ProjectFile): LandingQueue {
  if (config.landing) return config.landing.queue;
  if (config.product.mergeQueue)
    return { engine: 'mergify', ...config.product.mergeQueue };
  if (
    config.factory.mergeQueue &&
    config.product.repo.toLowerCase() === config.factory.repo.toLowerCase()
  )
    return { engine: 'mergify', ...config.factory.mergeQueue };
  return { engine: 'none' };
}

/**
 * The effective merge-queue configuration for the factory merge job's
 * repository (`config.factory.repo`). When `landing.queue` is set and the
 * factory repository is a separate repository, `landing.queue` applies to the
 * product repository alone so the separate factory repository stays `none`.
 */
export function factoryLandingQueue(config: ProjectFile): LandingQueue {
  if (config.landing) {
    return config.factory.repo.toLowerCase() ===
      config.product.repo.toLowerCase()
      ? config.landing.queue
      : { engine: 'none' };
  }
  if (config.factory.mergeQueue)
    return { engine: 'mergify', ...config.factory.mergeQueue };
  return { engine: 'none' };
}

/**
 * The project file with every default filled in. The file has passed the
 * schema; what it states stays as it is, and a file that states every field
 * comes back equal to itself.
 */
export function withProjectDefaults(file: ProjectFileInput): ProjectFile {
  const [repoOwner = '', repoName = ''] = file.product.repo.split('/');
  const given = file.product;
  const owner = given.owner ?? repoOwner;
  const name = given.name ?? repoName;
  const programDir = given.programDir ?? '.superpowers/program';
  const product: ProjectFile['product'] = {
    ...given,
    owner,
    name,
    paseoProject: given.paseoProject ?? repoName,
    paseoWorktreeRoot: given.paseoWorktreeRoot ?? '.paseo/worktrees',
    checkout: given.checkout ?? `repo/${repoName}`,
    programDir,
    checkoutFromProgram: given.checkoutFromProgram ?? programDepth(programDir),
    plansDir: given.plansDir ?? 'docs/plans',
    teamDoc: given.teamDoc ?? 'docs/program/team.md',
    ledger: given.ledger ?? 'ledger.md',
    releaseLog: given.releaseLog ?? 'release-log.md',
    labels: { ...DEFAULT_LABELS, ...given.labels },
    workflows: {
      ...given.workflows,
      ci: given.workflows?.ci ?? FACTORY_CI,
      reviewGates: given.workflows?.reviewGates ?? 'review-gates.yml',
    },
    reviewGates: given.reviewGates ?? {
      name: 'Review gates',
      appId: NO_REVIEW_GATES_APP_ID,
    },
    prCheck: given.prCheck ?? {
      start: '=== pr:check v1 ===',
      end: '=== end pr:check ===',
    },
  };

  const { landing: givenLanding, ...restFile } = file;
  const hasLegacyQueue =
    given.mergeQueue !== undefined || file.factory?.mergeQueue !== undefined;
  const landing: ProjectFile['landing'] = givenLanding
    ? { queue: normalizeLandingQueue(givenLanding.queue) }
    : hasLegacyQueue
      ? undefined
      : { queue: { engine: 'none' } };

  const builderSeats = file.builderSeats.flatMap(expandSeat);
  const team = file.project?.team ?? repositorySlug(repoName);
  const roles = file.review?.roles ?? DEFAULT_REVIEW_ROLES;
  const policy = reviewPolicy(file.preset, file.review?.policy);
  const rules = file.task?.rules ?? 'AGENTS.md';
  const areas = file.task?.areas ?? 'docs/agents/README.md';
  const review: ProjectFile['review'] = {
    ...withoutPolicy(file.review),
    g6Approval: file.review?.g6Approval ?? 'g6-approved',
    roles,
    exempt: file.review?.exempt ?? DOCS_PATHS,
    // Every session loads these as its rules, so a change to one needs the
    // policy's default gates, whatever class its path is in.
    scriptReadMarkdown: file.review?.scriptReadMarkdown ?? [
      ...new Set(['AGENTS.md', 'CLAUDE.md', rules, areas]),
    ],
    ...(policy ? { policy } : {}),
  };

  if (!file.factory && !product.queueChecks.length)
    throw new Error(
      'project.product.queueChecks must name a check when project.factory is left out',
    );
  const configDir = file.factoryPaths?.configDir ?? FACTORY_CONFIG;
  const config: ProjectFile = {
    ...restFile,
    ...(landing ? { landing } : {}),
    product,
    builderSeats,
    project: {
      ownerBranches: ['owner'],
      costNoteMultiple: 3,
      ...file.project,
      team,
    },
    planId: file.planId ?? DEFAULT_PLAN_ID,
    factoryPaths: {
      home: FACTORY_HOME,
      dashboardConfig: `${configDir}/dashboard.json`,
      heavySlots: 'crewmill-heavy',
      scratch: FACTORY_SCRATCH,
      ...file.factoryPaths,
      configDir,
    },
    factoryJobPrefix: file.factoryJobPrefix ?? CREWMILL_JOB_PREFIX,
    retiredJobs: file.retiredJobs ?? [],
    dashboardName: file.dashboardName ?? 'Crewmill',
    review,
    standing: {
      reviewer: {
        role: 'g5',
        title: 'G5 quality reviewer',
        handovers: ['g5.md'],
      },
      security: {
        role: 'g6',
        title: 'G6 security reviewer',
        handovers: ['g6.md'],
      },
      ...file.standing,
    },
    reportOnlyRoles: file.reportOnlyRoles ?? [
      'lead',
      roles.g5.label,
      roles.g6.label,
    ],
    retiredRoles: file.retiredRoles ?? [],
    // The project's pull requests land through the factory merge job, as the
    // factory's own do: reviewed by the verdict comments of the repository
    // owner's login, on green required checks from GitHub Actions.
    factory: file.factory ?? {
      repo: product.repo,
      label: name,
      base: product.base,
      reviewerLogin: owner,
      reviewers: DEFAULT_REVIEWERS,
      requiredChecks: product.queueChecks.map((check) => ({
        name: check,
        app: { id: GITHUB_ACTIONS_APP_ID, slug: 'github-actions' },
      })),
      mergeMethod: 'squash',
      holdLabel: 'hold',
    },
    task: {
      startsPerTick: builderSeats.length,
      maxBuilderSessions: builderSeats.length,
      desk: 'lead',
      costSamples: 5,
      ...file.task,
      prefix: file.task?.prefix ?? team,
      rules,
      areas,
    },
    usage: {
      pollMs: 300_000,
      sessionPct: 85,
      weeklyPct: 90,
      weeklyPaceMarginPct: 15,
      ...file.usage,
    },
    ops: { scheduled: [], watchProbes: [], ...file.ops },
  };
  // A copy that shares nothing, with itself or with the defaults: no caller
  // can change a default through the settings it was given, and the settings
  // are a tree, as the file they come from is (the loader takes no aliases).
  return JSON.parse(JSON.stringify(config)) as ProjectFile;
}

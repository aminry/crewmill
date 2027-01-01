import type { ModelRoute } from './model-routes.ts';
import type { Preset } from './project-defaults.ts';

/** One builder role. */
export interface BuilderSeat {
  /**
   * The factory's name for the role: its Paseo `role` label, its `FACTORY_AGENT_ROLE`
   * for `crewmill-task`, its `agent:<role>` subject, its handover file and its
   * `crewmill send` name.
   */
  readonly role: string;
  /** Its display name in the factory roster and former stop records. */
  readonly row: string;
  /** Its key in a parsed roster, as the product's notifier names the roles. */
  readonly key: string;
  /** The issue label it takes first, as `role:<label>`; it takes any builder's label after it. */
  readonly label: string;
}

/** A reviewer whose verdict a merge needs, and how its comments read. */
export interface Reviewer {
  /** The name in log lines (`G5`). */
  name: string;
  /**
   * A comment that is this reviewer's verdict: it must start with the match.
   * Named groups: `sha`, the head it judges (required); `number`, the pull
   * request it is for (when present it must be this one); `negative`, the word
   * in a header-only verdict that supersedes an approval.
   */
  header: RegExp;
  /**
   * Whether a verdict approves, from the comment's text after the header, or
   * `undefined` when the header alone is an approval.
   */
  verdict?: { approves: RegExp; word: RegExp };
  /** Whether a change to this path needs this reviewer; absent: every change does. */
  needed?: (path: string) => boolean;
  /** Whether an incomplete or empty file list fails closed to this reviewer (true when absent). */
  inDefault?: boolean;
  /** Earlier approvals also require a reproducible merge with matching modes. */
  requiresCleanMerge?: boolean;
  /** This path supplies instructions, so even an identical patch needs a fresh approval. */
  exactHeadPath?: string;
}

/** A check that must pass on the head, and the app that alone may publish it. */
export interface RequiredCheck {
  name: string;
  app: { id: number; slug: string };
}

export interface Project {
  /** `owner/name` on GitHub. */
  repo: string;
  /** What people call it in a report. */
  label: string;
  /** The branch pull requests land on. */
  base: string;
  /** The only login whose comments are reviews (every reviewer posts with it). */
  reviewerLogin: string;
  carryPaths?: readonly string[];
  reviewers: readonly Reviewer[];
  requiredChecks: readonly RequiredCheck[];
  /** How `gh pr merge` merges (the repository's ruleset allows only this). */
  mergeMethod: 'squash' | 'merge' | 'rebase';
  /**
   * Whether the merge job and the reviewers take pull requests from forks
   * (outside contributions). Off unless `true`: switch it on only once a
   * fork's CI runs on GitHub-hosted runners with no secrets.
   */
  forks?: boolean;
  /** A label that keeps a pull request from being merged. */
  holdLabel: string;
  /** Minutes reserved after a second conflict. Omit to disable. */
  turnMinutes?: number;
  /** Maximum branch updates kept in flight at once (default 2). */
  branchUpdatesInFlight?: number;
  /** Optional cap on available CI slots for concurrent branch updates. */
  ciSlots?: number;
  /** The issue repository and its standalone fix directive, capturing the issue number. */
  landing?: { issueRepo: string; fixLine: RegExp };
  /**
   * @deprecated Use `landing.queue` (`landingQueue`).
   * The repository's merge queue, absent for none. While the repository
   * variable `variable` is `value`, the merge job asks this queue to land an
   * admitted pull request instead of merging it itself.
   */
  mergeQueue?: FactoryMergeQueue;
  /** The repository's merge-queue engine and settings (`landing.queue`). */
  landingQueue?: LandingQueue;
  /**
   * The review-gates check of the factory's own app (review-gates-guard.ts),
   * absent for none. While the merge queue is on, the merge job queues only a
   * head this check passed on.
   */
  gateCheck?: GateCheckSettings;
}

/** The factory's review-gates check, as `factory.gateCheck` names it. */
export interface GateCheckSettings {
  /** The check run's name. */
  name: string;
  /** The app that alone publishes it. */
  app: { id: number; slug: string };
  /** The workflow file that publishes it, which the merge job dispatches. */
  workflow: string;
  /** The environment holding the app's key, limited to the base branch. */
  environment: string;
}

/** A factory repository's merge queue (Mergify), as `factory.mergeQueue` names it. */
export interface FactoryMergeQueue {
  /** The queue's GitHub login, which acknowledges commands and merges. */
  bot: string;
  /** The branches of the queue's own draft pull requests. */
  branchPrefix: string;
  variable: string;
  value: string;
  /** Optional repository variable that freezes the queue when non-empty. */
  freezeVariable?: string;
}

/** Direct merge with no merge queue (`landing.queue.engine: none`). */
export interface NoneLandingQueue {
  engine: 'none';
}

/** GitHub's native merge queue (`landing.queue.engine: github`). */
export interface GitHubLandingQueue {
  engine: 'github';
  /** Branch prefix of GitHub's queue drafts (default `gh-readonly-queue/`). */
  branchPrefix: string;
  /** Optional repository variable that freezes admission when non-empty. */
  freezeVariable?: string;
}

/** Mergify's merge queue (`landing.queue.engine: mergify`). */
export interface MergifyLandingQueue {
  engine: 'mergify';
  /** Mergify's GitHub login, which acknowledges commands and merges. */
  bot: string;
  /** Branch prefix of Mergify's queue drafts. */
  branchPrefix: string;
  /** Repository variable that switches the queue on. */
  variable: string;
  /** Variable value that switches the queue on. */
  value: string;
  /** Optional repository variable that freezes the queue when non-empty. */
  freezeVariable?: string;
}

/** The project's merge-queue engine and settings (`landing.queue`). */
export type LandingQueue =
  NoneLandingQueue | GitHubLandingQueue | MergifyLandingQueue;

export interface ProjectConfig {
  /** The Paseo `team` label every session of the project carries. */
  team: string;
  /** Branch prefixes of the owner's own sessions, which carry no team role: `owner/3501-measurement`. */
  ownerBranches: readonly string[];
  /**
   * Every name a role goes by (a roster name, a command-line name, an issue
   * label's role), to the Paseo `role` label its sessions carry: `g5` is
   * `reviewer`. A label maps to itself.
   */
  roleLabels: Readonly<Record<string, string>>;
  /** A session (one task) costing this many times the median session is named in the cost report. */
  costNoteMultiple: number;
}

export type BuilderRole = BuilderSeat['role'];
export type BuilderKey = BuilderSeat['key'];
export type Role =
  | 'lead'
  | 'releaseManager'
  | 'securityReviewer'
  | 'qualityReviewer'
  | BuilderKey;

export interface RegexSpec {
  source: string;
  flags: string;
}

/**
 * The product's CI job and step names the factory reads. Every field is
 * optional; unset, the factory knows no such job or step (project.schema.json
 * says what each reader then does).
 */
export interface ProductCi {
  /** Jobs that only report others, each with the job names it reports. */
  rollUps?: { job: string; reports: RegexSpec }[];
  /** Jobs whose end says nothing, besides any `(advisory)` job. */
  noVerdictJobs?: RegexSpec[];
  /** A cancelled queue attempt's jobs whose failure only propagates producers. */
  queuePropagation?: {
    job: string;
    step: string;
    producers: RegexSpec[];
    browserReports?: boolean;
  }[];
  resultJob?: string;
  pathsJob?: string;
  /** With `{pr}` and `{sha}`. */
  equivalentCheckoutStep?: string;
  laneSelector?: {
    step: string;
    marker: string;
    lanes: string[];
    always: string[];
  };
  /** The job, and its step, whose log holds a full run's failing specs. */
  failureList?: { job: string; step: string };
  fullRunInputs?: string[];
}

/** One rule mapping issue/PR labels or changed paths to a work kind for `crewmill models`. */
export interface WorkKindRule {
  kind: string;
  /** Exact issue or pull request labels that match this kind. */
  labels?: string[];
  /** Regular expressions matched against a pull request's changed paths. */
  paths?: RegexSpec[];
  /** Whether any changed path (default) or every changed path must match `paths`. */
  pathsMatch?: 'any' | 'all';
}

/** Project-configured mapping from issue labels and PR paths to work kinds. */
export interface WorkKindsConfig {
  /** Fallback kind when no rule matches (for example, `feature`). */
  default: string;
  /** Evaluated in order; the first matching rule wins. */
  rules: WorkKindRule[];
}

/**
 * A watch alert a project's probe raises (declared-alerts.ts): its kind, who
 * gets it (the lead, or only the local log), and how many minutes before a
 * line still present is sent again; `once` sends it one time for its subject
 * and state.
 */
export interface DeclaredAlert {
  kind: string;
  to: 'lead' | 'platform' | 'log';
  everyMin: number;
  once?: true;
}

/** A hook of the project's the factory runs (ops-hook.ts). */
export interface OpsHook {
  id: string;
  source: 'product';
  entrypoint: string;
}

export interface WatchProbe extends OpsHook {
  /** Alerts the factory runs this probe for every watch pass. */
  alerts?: DeclaredAlert[];
}

export type ScheduledHook = OpsHook &
  (
    | { trigger: 'collect-tick' | 'watch-tick' }
    | { trigger: 'interval'; intervalSeconds: number }
  );

/** Target of a factory watch alert route. */
export type WatchRouteTarget =
  'owner' | 'agent' | 'platform' | 'lead' | 'reviewer' | 'log';

/** Whether the watch job runs lead-safe doctor repairs: never, as a dry run, or for real. */
export type WatchRepairMode = 'off' | 'dry' | 'on';

/** Project/operating override for one of the factory's own watch kinds. */
export interface WatchRouteOverride {
  to?: WatchRouteTarget;
  /** Repeat interval in minutes, or `null` for never repeating while the state is unchanged. */
  everyMin?: number | null;
  once?: boolean;
}

/** One ordered path class in `review.policy`. */
export interface ReviewPolicyClass {
  name: string;
  paths: RegexSpec[];
  gates: string[];
  /**
   * The gates for which these paths are a risk tier: when the change since a
   * gate's approved head touches one, that gate's review is a full one, not a
   * delta review (review-scope.ts).
   */
  risk?: string[];
}

/** Per-path review gate policy and per-gate round limit. */
export interface ReviewPolicy {
  /** Review rounds per gate on one PR (first plus re-reviews); null = no limit. */
  maxRounds: number | null;
  /** Gates for a path no class matches (and for floor paths); must be the strictest set. */
  default: string[];
  /** Evaluated in order; first match wins. */
  classes: ReviewPolicyClass[];
  /**
   * When true, the product's `guarded-paths` hook acts as a G6 floor: any
   * path set the hook guards owes G6 in addition to the policy's gates.
   * Settable only in `.factory/project.yml` (not via `crewmill config apply`).
   */
  guardedPathsFloor?: boolean;
  /**
   * Per gate, whether a review asked after the gate approved an earlier head
   * covers only the change since that head (a delta review). A gate left out
   * has delta reviews on.
   */
  delta?: Record<string, boolean>;
  /** Exact, base-owned generated files that alone may carry an approval. */
  carryPaths?: string[];
  /** Allow a delta after G6 approval despite the needs-g6 label. */
  needsG6Delta?: boolean;
  /** Let the guarded-paths hook leave the scope at the delta for these gates. */
  guardedDelta?: Record<string, boolean>;
  /** The gates for which a path no class matches is a risk tier (see `ReviewPolicyClass.risk`). */
  defaultRisk?: string[];
  /**
   * Glob patterns of paths whose files are per-change declarations, which a
   * pull request adds as its own (for example a budget it declares for the
   * project's own checks to police). The review tier's limit rule judges such
   * a file by what it changes in existing limits: a new declaration is not a
   * weakened limit, while an edited or removed limit line still is.
   */
  declarationPaths?: string[];
}

/** Effective per-role review session limits, editable by the lead. */
export interface ReviewSessionSettings {
  maxPerRole: number;
  g5: number;
  g6: number;
}

/** Effective post-merge main safety-net cadence and automatic revert settings. */
export interface MainSafetySettings {
  dueMinutes: number;
  dueLandings: number;
  revert: boolean;
}

/** Lead-notice reduction settings, enabled by default for every project. */
export interface NoticeSettings {
  releaseRunnerWaitPerRun: boolean;
  releaseRunnerWaitMin: number;
  releaseRunnerWaitSkipOwnHolders: boolean;
  collectorStaleRestartHoldMin: number;
  taskDigestMinutes: number;
  skipBackstopOnProgress: boolean;
  measurementSelfPost: boolean;
  /** Minutes a final review request may stay queued before the lead is told why (0: never). */
  reviewQueuedMin: number;
  /**
   * Minutes a pull request's CI job may wait for a runner of a full
   * self-hosted pool before its owner gets a capacity line (0: never).
   */
  runnerPoolWaitMin: number;
  /** A pool's own limit by one of its runner labels (lower case), in minutes (0: never). */
  runnerPoolWaitMinByLabel: Record<string, number>;
}

/** Weekly routing preferences and gate reservations, editable by the lead. */
export interface RoutingSettings {
  outcomes?: {
    mode?: 'dry' | 'on';
    explorationPct?: number;
    providers?: Record<string, { floorPct?: number; ceilingPct?: number }>;
  };
  targetPct: number;
  secondSessionMarginPct: number;
  preferred: readonly string[];
  bandPct: number;
  dwellMinutes: number;
  boostHours: number;
  reserved: Record<string, string[]>;
  /** Accounts a builder starts on only when every other account is ruled out by a hard rule. */
  builderLastResort: readonly string[];
  builderRanking?: 'projected' | 'weeklyRemaining';
  builderFallbackOrder?: readonly string[];
}

/**
 * A project's settings with every default filled in (project-defaults.ts):
 * what the factory reads, whatever the file left out.
 */
export interface ProjectFile {
  scratchSweep?: { patterns: string[]; minAgeHours: number };
  version: 1;
  /** How the project is run; it picks the default review policy. Absent: `custom`. */
  preset?: Preset;
  /** How admitted pull requests land (engine and settings). Absent only on legacy files using `product.mergeQueue` or `factory.mergeQueue`. */
  landing?: {
    queue: LandingQueue;
  };
  queueGate?: {
    waitLimitMinutes?: number;
    maxCapacityWaitMinutes?: number;
  };
  mainSafety?: Partial<MainSafetySettings> & {
    /** Path roots per main-safety suite; a declared suite replaces its default roots. */
    suiteRoots?: Record<string, string[]>;
  };
  notices?: Partial<NoticeSettings>;
  /** The factory's own sessions of the project's team. */
  sessions?: {
    /** Days an archived session is kept before the retention pass may delete it (session-retention.ts). */
    retentionDays?: number;
  };
  product: {
    repo: string;
    owner: string;
    name: string;
    base: string;
    paseoProject: string;
    /** Installation-local (local-settings.ts): derived when absent. */
    paseoProjectId?: string;
    paseoWorktreeRoot: string;
    /** Installation-local (local-settings.ts): derived when absent. */
    paseoWorktrees?: string;
    worktreeKeep?: string[];
    checkout: string;
    programDir: string;
    checkoutFromProgram: string;
    plansDir: string;
    /** The project's input command; absent: none, so no plans and no staging budget. */
    inputScript?: string;
    teamDoc: string;
    ledger: string;
    releaseLog: string;
    /** Installation-local (local-settings.ts): derived when absent. */
    memoryDir?: string;
    health?: {
      production?: string;
      staging?: string;
    };
    /** The package the staging reset deploys; absent: no staging reset. */
    workerPackage?: string;
    databases?: {
      production: string;
      search: string;
      staging: string;
    };
    labels: {
      role: string;
      size: string;
      wave: string;
      epic: string;
      type: string;
      task: string;
      epicType: string;
      deferred: string[];
      blocked: string;
      trainPriority: string;
      /**
       * The label the project's merge queue priority rules match (Mergify
       * `priority_rules`). Unset: the factory derives no pull request
       * priority label (pr-priority.ts).
       */
      queuePriority?: string;
      releaseCritical: string;
      flaky: string;
      bug: string;
      ready: string;
      noTask: string;
      needsG6: string;
      risk: string;
      taskSession: string;
    };
    workflows: {
      ci: string;
      staging?: string;
      productionSmoke?: string;
      reviewGates: string;
    };
    reviewGates: {
      name: string;
      appId: number;
      /**
       * The same App's neutral check that says whether each earlier approval
       * carried to the head, and why not. Unset: the
       * project's gate publishes none, and no carry decision is read.
       */
      carryName?: string;
    };
    queueChecks: string[];
    /**
     * The jobs a green nightly of the base branch must have run and passed
     * before close-tasks closes a task: the proof landing runs defer to it.
     * Unset: close-tasks closes nothing; `[]` defers nothing.
     */
    nightlyDeferredJobs?: RegexSpec[];
    /**
     * The browser report jobs of a merge-queue CI run whose results its
     * criterion-coverage job collects (queue-runs.ts). Unset: none.
     */
    browserReportJobs?: RegexSpec[];
    /** The product's CI job and step names the factory reads (ci-jobs.ts). */
    ci?: ProductCi;
    prCheck: {
      start: string;
      end: string;
    };
    /** @deprecated Use `landing.queue`. */
    mergeQueue?: {
      bot: string;
      branchPrefix: string;
      variable: string;
      value: string;
    };
    /** The issue a Mergify landing logs to; absent: none. */
    trainLogIssue?: number;
  };
  builderSeats: BuilderSeat[];
  project: {
    team: string;
    ownerBranches: string[];
    costNoteMultiple: number;
  };
  planId: {
    source: string;
    wave: RegexSpec;
    // Optional: a task id of a plan, with its wave in capture group 1. A
    // project that omits it has no wave on its tasks.
    taskWave?: RegexSpec;
    report: string;
    exact: RegexSpec;
    coverageTask: RegexSpec;
    coverageRefs: RegexSpec;
    title: RegexSpec;
    criterion: RegexSpec;
    words: RegexSpec;
  };
  /** Accepted for existing project configs. The factory uses its standard markers. */
  ownerMarker?: {
    session: RegexSpec;
    role: RegexSpec;
  };
  factoryPaths: {
    home: string;
    configDir: string;
    dashboardConfig: string;
    heavySlots: string;
    scratch: string;
  };
  factoryJobPrefix: string;
  retiredJobs: string[];
  dashboardName: string;
  /** The project's self-hosted CI fleet; absent: none. */
  runner?: {
    project: string;
    bakeProject: string;
    userdataContext: string;
    hosts: {
      name: string;
      address: string;
    }[];
    rootCollectorHosts: string[];
    nightlyPool: string;
    fleetLabels: {
      train: string;
      light: string;
    };
  };
  review: {
    g6Approval: string;
    roles: {
      g5: {
        label: string;
        header: string;
      };
      g6: {
        label: string;
        header: string;
        verdicts: {
          APPROVE: string;
          CHANGES: string;
          WITHDRAWN: string;
        };
      };
    };
    exempt: RegexSpec[];
    scriptReadMarkdown: string[];
    largePullRequest?: { lines: number; exclude?: string[] };
    /** Per-role review session limits (default 6 per role; optional g5 and g6 overrides). */
    sessions?: Partial<ReviewSessionSettings>;
    /** Days after archive and last change before the hourly sweep removes a finished review folder without content checks (default 7; 0 switches it off). */
    folderRetentionDays?: number;
    /** Per-path review gate policy and per-gate round limit. */
    policy?: ReviewPolicy;
  };
  standing: {
    reviewer: {
      role: string;
      title: string;
      handovers: string[];
    };
    security: {
      role: string;
      title: string;
      handovers: string[];
    };
  };
  reportOnlyRoles: string[];
  retiredRoles: string[];
  factory: {
    repo: string;
    label: string;
    base: string;
    reviewerLogin: string;
    reviewers: {
      g5: {
        name: string;
        header: RegexSpec;
        verdict: {
          approves: RegexSpec;
          word: RegexSpec;
        };
      };
      g6: {
        name: string;
        header: RegexSpec;
      };
    };
    requiredChecks: RequiredCheck[];
    mergeMethod: Project['mergeMethod'];
    holdLabel: string;
    forks?: boolean;
    turnMinutes?: number;
    branchUpdatesInFlight?: number;
    ciSlots?: number;
    /** @deprecated Use `landing.queue`. */
    mergeQueue?: FactoryMergeQueue;
    gateCheck?: GateCheckSettings;
    landing?: {
      issueRepo: string;
      fixLine: RegexSpec;
    };
  };
  task: {
    prefix: string;
    rules: string;
    areas: string;
    notebookDir?: string;
    startsPerTick: number;
    maxCpuLoadPct?: number;
    maxMemoryUsedPct?: number;
    minFreeDiskPct?: number;
    sweepFreeDiskPct?: number;
    maxBuilderSessions: number;
    /** @deprecated Use the headroom-based admission policy. */
    maxBuilderSessionsWithoutAccount?: { account: string; limit: number };
    /**
     * How many seats may run a second session at once, beside one whose pull
     * request waits. Absent: every seat may; 0: none.
     */
    maxSecondSessions?: number;
    waveOrder?: string[];
    /** Waves eligible for fresh task starts. Omit to allow every wave. */
    startWaves?: string[];
    /** Allow free seats to start urgent issues in one tick without two-tick agreement (default true). */
    urgentFastStart?: boolean;
    modelRoutes?: Record<string, ModelRoute[]>;
    capabilities?: { name: string; label: string; slots: string[] }[];
    bundleChangedLines?: number;
    /** Maximum fresh sessions after a stop, per issue (default 2). */
    maxResumes?: number;
    /** The issue that tracks post-landing measurements, or absent for none. */
    verificationIssue?: number;
    desk: string;
    costSamples: number;
  };
  usage: {
    pollMs: number;
    sessionPct: number;
    weeklyPct: number;
    weeklyPaceMarginPct: number;
    /** How far under each limit an account must be to start a second session; 10 when absent. */
    secondSessionMarginPct?: number;
    accounts?: Record<string, { endsAt: string }>;
    reserved?: Record<string, string[]>;
    routingPolicy?: Partial<RoutingSettings>;
  };
  resetRecipes?: Record<string, unknown>;
  /** Stop-the-line on a red main (main-health.ts); absent switches it off. */
  mainHealth?: QuarantineOptions & {
    /** The full-run job that runs only when the suites ran, and logs what failed. */
    evidenceJob: string;
    /** Step names whose failure is a budget or coverage failure. */
    checkSteps: string[];
    /** Step names (or their starts) that run test suites: see main-health-github.ts. */
    testSteps?: string[];
    /** Waves whose tasks still start while main is red, besides bugs and flakes. */
    exemptWaves?: string[];
    quarantineFile?: string;
    /** Labels for the standing issue, besides `main-red`. */
    standingLabels?: string[];
    /**
     * Main signals besides full runs, each read only when the project
     * declares the job that logs its failure list (main-health-github.ts).
     */
    sources?: MainHealthSources;
  };
  /** Heavy pre-review checks that run only when the builder asks (`crewmill-task request-checks`); absent runs them as today. */
  checks?: {
    request?: CheckRequestSettings;
  };
  /** Optional mapping from issue/PR labels and changed paths to work kinds (`crewmill models`). */
  workKinds?: WorkKindsConfig;
  /** Optional overrides for the factory's own watch alert routes and repeat intervals. */
  watch?: {
    routes?: Record<string, WatchRouteOverride>;
    /**
     * The watch job's lead-safe doctor repairs (auto-repairs.ts): `off`,
     * `dry` (log what it would repair) or `on`. Absent is `dry`.
     */
    repairs?: WatchRepairMode;
  };
  ops: {
    runtimeSchedules?: Record<string, number>;
    scheduled: ScheduledHook[];
    watchProbes: WatchProbe[];
    operatorCommands?: Record<string, string>;
    /** A project-published v1 daily spend report under its FACTORY_HOME. */
    fleetSpendReport?: 'fleet/spend.json';
    /** Runs a head's queue-only lanes before the factory queues it. */
    queueGate?: OpsHook;
    /** Maps failing test files and issue labels to areas for main-health pauses. */
    testAreas?: OpsHook;
    /** Prints a full run's per-test report for main health, before the artifact. */
    fullRunReport?: OpsHook;
  };
}

/** A main signal's failure list: the job whose log carries the `MAIN_SAFETY_SPECS` line. */
export interface MainHealthSource {
  evidenceJob: string;
}

/** The main signals besides full runs that can name a main-red test. */
export interface MainHealthSources {
  /** CI runs of a push to the base branch. */
  push?: MainHealthSource;
  /** CI runs of merge queue drafts. */
  queue?: MainHealthSource;
}

/** How a builder asks for a pull request's heavy pre-review checks on one head. */
export interface CheckRequestSettings {
  /** `label`: remove and add `label` once per head; `dispatch`: dispatch `workflow` with the head ref and sha. */
  kind: 'label' | 'dispatch';
  label?: string;
  workflow?: string;
  /** The check runs a request starts; the head is green for review only when all of them passed. */
  checks: string[];
  /** Cheap-stage checks that must still exist on the requested head. */
  alsoRequired?: string[];
  /** How long after a request the `alsoRequired` checks may take to appear (default 120). */
  graceSeconds?: number;
  /**
   * The project's source files: a landing on the base that deletes or renames
   * one asks `checks` again on each approved head they last passed on before
   * it, and holds its queueing until they pass (base-recheck.ts). Absent: no
   * such re-check.
   */
  sourcePaths?: RegexSpec[];
}

export interface QuarantineOptions {
  quarantineBranch?: string;
  quarantineCap?: number;
  quarantineWarnAt?: number;
  quarantineFailureStreak?: number;
}

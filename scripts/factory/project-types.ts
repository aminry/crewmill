import type { ModelRoute } from './model-routes.ts';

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
  /** Earlier approvals also require a reproducible merge with matching modes. */
  requiresCleanMerge?: boolean;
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
  reviewers: readonly Reviewer[];
  requiredChecks: readonly RequiredCheck[];
  /** How `gh pr merge` merges (the repository's ruleset allows only this). */
  mergeMethod: 'squash' | 'merge' | 'rebase';
  /** A label that keeps a pull request from being merged. */
  holdLabel: string;
  /** The issue repository and its standalone fix directive, capturing the issue number. */
  landing?: { issueRepo: string; fixLine: RegExp };
}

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

export interface WatchProbe {
  id: string;
  source: 'product';
  entrypoint: string;
}

export type ScheduledHook = WatchProbe &
  (
    | { trigger: 'collect-tick' | 'watch-tick' }
    | { trigger: 'interval'; intervalSeconds: number }
  );

export interface ProjectFile {
  version: 1;
  product: {
    repo: string;
    owner: string;
    name: string;
    base: string;
    paseoProject: string;
    paseoProjectId: string;
    paseoWorktreeRoot: string;
    paseoWorktrees: string;
    checkout: string;
    programDir: string;
    checkoutFromProgram: string;
    plansDir: string;
    inputScript: string;
    teamDoc: string;
    ledger: string;
    releaseLog: string;
    memoryDir: string;
    health: {
      production: string;
      staging: string;
    };
    workerPackage: string;
    databases: {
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
      staging: string;
      productionSmoke: string;
      reviewGates: string;
    };
    reviewGates: {
      name: string;
      appId: number;
      /**
       * The same App's neutral check that says whether each earlier approval
       * carried to the head, and why not (product issue 4869). Unset: the
       * project's gate publishes none, and no carry decision is read.
       */
      carryName?: string;
    };
    queueChecks: string[];
    prCheck: {
      start: string;
      end: string;
    };
    mergeQueue: {
      bot: string;
      branchPrefix: string;
      variable: string;
      value: string;
    };
    trainLogIssue: number;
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
  runner: {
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
    maxBuilderSessions: number;
    maxBuilderSessionsWithoutAccount?: { account: string; limit: number };
    /**
     * How many seats may run a second session at once, beside one whose pull
     * request waits. Absent: every seat may; 0: none.
     */
    maxSecondSessions?: number;
    waveOrder?: string[];
    /** Waves eligible for fresh task starts. Omit to allow every wave. */
    startWaves?: string[];
    modelRoutes?: Record<string, ModelRoute[]>;
    capabilities?: { name: string; label: string; slots: string[] }[];
    bundleChangedLines?: number;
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
  };
  resetRecipes: Record<string, unknown>;
  /** Stop-the-line on a red main (main-health.ts); absent switches it off. */
  mainHealth?: {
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
  };
  ops: {
    scheduled: ScheduledHook[];
    watchProbes: WatchProbe[];
    operatorCommands?: Record<string, string>;
    /** Runs a head's queue-only lanes before the factory queues it. */
    queueGate?: WatchProbe;
  };
}

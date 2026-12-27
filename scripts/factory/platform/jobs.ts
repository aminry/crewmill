// Every job the factory can install: which installer installs it, with which
// arguments, under which label, and whether it names the product checkout.
// The setup step's jobs (setup/steps/jobs.ts) and `crewmill jobs list` read
// this one table; a test holds it to every `install.sh` under scripts/factory,
// so an installer that is not in it fails (test/jobs-list.test.ts).
import type { RuntimeKind } from '../runtime/runtime.ts';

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

/** The optional jobs `crewmill setup` offers. */
export const OPTIONAL_JOBS = ['dashboard', 'cost', 'backup'] as const;
export type OptionalJobId = (typeof OPTIONAL_JOBS)[number];

/** The jobs `crewmill setup` detects, installs and verifies. */
export type JobId = CoreJobId | OptionalJobId;

/** The optional jobs the lead installs by hand, which setup leaves alone. */
export const MANUAL_JOBS = ['contract-runs', 'resets', 'relay'] as const;
export type ManualJobId = (typeof MANUAL_JOBS)[number];

export type FactoryJobId = JobId | ManualJobId;

export interface JobAgent {
  /** Suffix appended to the installation's job prefix. */
  name: string;
  /** Mode variable read from the job definition's environment, if any. */
  modeEnv?: string;
  /** Pause marker file in the installation home, if any. */
  offFile?: string;
}

/** How `crewmill setup`'s jobs step handles a job. */
export interface JobSetup {
  /** Arguments the step passes the installer for a missing job, or null when another step or installer puts it in. */
  installArgs: readonly string[] | null;
  /** Human description used in the preview heading. */
  description: string;
  /** Extra switch note shown in the preview, when the job has a mode switch. */
  switchNote?: string;
}

export interface FactoryJob<Id extends string = FactoryJobId> {
  id: Id;
  category: 'core' | 'optional';
  /** The installer, relative to `scripts/factory`. */
  installer: string;
  /** Arguments that install the job switched fully on. */
  install: readonly string[];
  /** Arguments that remove it. */
  remove: readonly string[];
  /** Whether the job's environment names the product checkout beside the app (`FACTORY_PRODUCT_DIR`). */
  product: boolean;
  /** The agent runtime the job is for, when it runs on one only. */
  runtime?: RuntimeKind;
  /** The scheduler jobs it is: the installer installs and removes them together. */
  agents: readonly JobAgent[];
  /** How the setup step handles it; absent when setup leaves it to the lead. */
  setup?: JobSetup;
}

export const UNINSTALL = ['--uninstall'] as const;

export const FACTORY_JOBS: readonly FactoryJob[] = [
  {
    id: 'collect',
    category: 'core',
    // The top-level installer, which also updates `app`, installs commands
    // and dependencies, and unloads retired agents; setup's installation step
    // runs it, and `jobs` detects and verifies `collect` without running it.
    installer: 'install.sh',
    install: [],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'collect' }],
    setup: { installArgs: null, description: 'collect job' },
  },
  {
    // The standalone runtime's supervisor, which runs every session's turns.
    id: 'agents',
    category: 'core',
    installer: 'agents/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    runtime: 'standalone',
    agents: [{ name: 'agents' }],
    setup: {
      installArgs: ['on'],
      description: 'install the standalone supervisor',
    },
  },
  {
    id: 'watch',
    category: 'core',
    installer: 'watch/install.sh',
    install: [],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'watch' }],
    setup: { installArgs: [], description: 'install watch job' },
  },
  {
    id: 'recycle',
    category: 'core',
    installer: 'recycle/install.sh',
    // `on` loads the review job beside it; `dry` removes the review job.
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'recycle', modeEnv: 'FACTORY_RECYCLE' }],
    setup: {
      // The task runner always starts dry in `jobs`; only the planned verify
      // step switches it on after the owner's confirmation.
      installArgs: ['dry'],
      description: 'install task runner dry',
    },
  },
  {
    id: 'reviews',
    category: 'core',
    // `recycle/install.sh dry` does not load reviews; `recycle/install.sh on`
    // in the verify step loads it beside recycle.
    installer: 'recycle/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'reviews', modeEnv: 'FACTORY_RECYCLE' }],
    setup: { installArgs: null, description: 'review dispatch job' },
  },
  {
    id: 'sweep',
    category: 'core',
    installer: 'sweep/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [
      {
        name: 'sweep',
        modeEnv: 'FACTORY_SWEEP',
        offFile: 'scratch-sweep.off',
      },
    ],
    setup: {
      installArgs: ['on'],
      description: 'install scratch sweep job',
      switchNote: 'FACTORY_SWEEP=on (first pass is dry)',
    },
  },
  {
    id: 'workspace-sweep',
    category: 'core',
    installer: 'workspace-sweep/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [
      {
        name: 'workspace-sweep',
        modeEnv: 'FACTORY_WORKSPACE_SWEEP',
        offFile: 'workspace-sweep.off',
      },
    ],
    setup: {
      installArgs: ['on'],
      description: 'install workspace sweep job',
      switchNote: 'FACTORY_WORKSPACE_SWEEP=on (first pass is dry)',
    },
  },
  {
    id: 'dashboard',
    category: 'optional',
    installer: 'dashboard/install.sh',
    install: [],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'dashboard' }, { name: 'truth' }],
    setup: { installArgs: [], description: 'install dashboard and truth jobs' },
  },
  {
    id: 'cost',
    category: 'optional',
    installer: 'cost/install.sh',
    install: [],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'cost' }],
    setup: { installArgs: [], description: 'install cost job' },
  },
  {
    id: 'backup',
    category: 'optional',
    installer: 'backup/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'backup', offFile: 'backup.off' }],
    setup: { installArgs: ['on'], description: 'install backup job' },
  },
  {
    // The project contract suites on the factory's own pull requests.
    id: 'contract-runs',
    category: 'optional',
    installer: 'contract-runs/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'contract-runs' }],
  },
  {
    // The project's `staging-resets` operation, on its declared interval.
    id: 'resets',
    category: 'optional',
    installer: 'resets/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    agents: [{ name: 'resets', modeEnv: 'FACTORY_RESETS' }],
  },
  {
    // The command relay for the turns on remote hosts (relay/server.ts),
    // for a standalone installation that lists hosts; the hosts setup step
    // installs it once it has a host to serve.
    id: 'relay',
    category: 'optional',
    installer: 'relay/install.sh',
    install: ['on'],
    remove: UNINSTALL,
    product: true,
    runtime: 'standalone',
    agents: [{ name: 'relay' }],
  },
];

/** An installer the factory ships that hands the job to a project's own hook. */
export interface HookInstaller {
  /** The installer, relative to `scripts/factory`. */
  installer: string;
  /** The project's scheduled operation that installs the job. */
  hook: string;
  install: readonly string[];
  remove: readonly string[];
}

export const HOOK_INSTALLERS: readonly HookInstaller[] = [
  {
    installer: 'fleet/install.sh',
    hook: 'runner-fleet',
    install: ['on'],
    remove: ['off'],
  },
];

/** The jobs `crewmill setup` handles, on an installation of `runtime`. */
export function setupJobs(runtime: RuntimeKind) {
  return FACTORY_JOBS.filter(
    (job): job is FactoryJob<JobId> & { setup: JobSetup } =>
      job.setup !== undefined && (!job.runtime || job.runtime === runtime),
  );
}

/** Version 1 of `crewmill jobs list --json` (contract/jobs-list.schema.json). */
export interface JobsList {
  version: 1;
  jobs: {
    name: string;
    label: string;
    group: FactoryJobId;
    category: 'core' | 'optional';
    installer: string;
    install: string[];
    remove: string[];
    product: boolean;
    runtime: RuntimeKind | null;
    setup: boolean;
  }[];
  hooks: {
    installer: string;
    hook: string;
    install: string[];
    remove: string[];
  }[];
}

/** Stands for the installation's job prefix in a listed label. */
export const PREFIX_PLACEHOLDER = '{prefix}';

const repoPath = (installer: string) => `scripts/factory/${installer}`;

/** One entry per scheduler job the factory can install, from the table. */
export function jobsList(): JobsList {
  return {
    version: 1,
    jobs: FACTORY_JOBS.flatMap((job) =>
      job.agents.map((agent) => ({
        name: agent.name,
        label: `${PREFIX_PLACEHOLDER}${agent.name}`,
        group: job.id,
        category: job.category,
        installer: repoPath(job.installer),
        install: [...job.install],
        remove: [...job.remove],
        product: job.product,
        runtime: job.runtime ?? null,
        setup: job.setup !== undefined,
      })),
    ),
    hooks: HOOK_INSTALLERS.map((entry) => ({
      installer: repoPath(entry.installer),
      hook: entry.hook,
      install: [...entry.install],
      remove: [...entry.remove],
    })),
  };
}

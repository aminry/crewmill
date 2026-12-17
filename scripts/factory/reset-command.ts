import { dirname, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  advanceProductHook,
  isFactoryCheckout,
  OpsHookRefusal,
  resolveOpsEntrypoint,
  UpdateLockFailure,
  withUpdateLock,
  type OpsCheckout,
} from './ops-hook.ts';
import { defaultBranch } from './project-bootstrap.ts';
import type { ScheduledHook } from './project-types.ts';

/** The verbs a project's reset hook handles. */
export type ResetCommand = 'staging-reset' | 'lock' | 'reset-end';

export interface ResetState {
  subjects: Record<
    string,
    {
      kind: string;
      id: string;
      state: string | null;
      fields: Record<string, unknown>;
    }
  >;
}

export interface ResetEvent {
  by: 'collector:resets';
  op: 'ask' | 'set';
  subject: string;
  state?: string;
  sha?: string;
  title?: string;
  fields?: Record<string, unknown>;
}

export interface ResetStore {
  /** The factory's state directory. The tick and manual lock use the same path. */
  root: string;
  current: () => ResetState;
  /** Run the decision under the factory's event log writer lock. */
  record: (
    decide: (
      state: ResetState,
    ) => ResetEvent | { skip: string } | { refuse: string },
    now: () => Date,
  ) => { written: true } | { written: false; reason: string; refused: boolean };
  withLock: <T>(
    path: string,
    body: () => T,
    options: { timeoutMs: number },
  ) => T;
}

export interface ResetProject {
  repo: string;
  base: string;
  stagingWorkflow: string;
  stagingDatabase: string;
  workerPackage: string;
  recipesText: string;
}

/**
 * What the factory hands a project's reset hook: the shared log, lock and
 * roster, and the project's own settings.
 */
export interface CommandDeps {
  store: ResetStore;
  project: ResetProject;
  run: (command: string, args: string[]) => { code: number; stdout: string };
  now: () => Date;
  /** The checkout the job runs from. */
  root: string;
  budget: () => { run: boolean; reasons: string[] } | null;
  env: NodeJS.ProcessEnv;
  leadSession: () => string | undefined;
  runCommand: (command: string, args: string[]) => number;
  out: (line: string) => void;
  err: (line: string) => void;
}

type ResetRunner = (
  verb: ResetCommand,
  args: string[],
  deps: CommandDeps,
) => number;

/** An operator's command waits this long for the update lock. */
const OPERATOR_LOCK_WAIT_MS = 60_000;

/** The longest a check, checkout and import may keep the updaters out. */
const LOAD_LIMIT_MS = 60_000;

/** A load failure, named without Git output, paths or hook contents. */
class ResetLoadError extends Error {}

const refusalCauses = {
  'outside the reviewed branch': 'unreviewed commit',
  dirty: 'dirty tree',
  behind: 'folder differs',
  'bad path': 'bad path',
} satisfies Record<OpsHookRefusal['reason'], string>;

/** Why a pass left the load to a later one. */
const deferrals = {
  locked: 'the product update lock is held',
  superseded: 'a newer product landing was fetched',
};

function loadFailure(cause: string) {
  return `Staging reset product hook could not be loaded from its reviewed checkout (${cause})`;
}

function loadCause(error: unknown) {
  if (error instanceof ResetLoadError || error instanceof UpdateLockFailure)
    return error.message;
  if (error instanceof OpsHookRefusal)
    return error.found ?? refusalCauses[error.reason];
  return 'checkout check failed';
}

/**
 * Load the reviewed module while the caller holds the update lock. `superseded`
 * means a later pass has to load it.
 */
async function loadResetCommand(
  entrypoint: string,
  { product, productCommit }: OpsCheckout,
  home: string,
  checkoutBy: number,
): Promise<{ root: string; command: ResetRunner } | 'superseded'> {
  // The module imports its reset engine and recipes from the same folder.
  const folder = dirname(entrypoint);
  const check = () =>
    resolveOpsEntrypoint(product, entrypoint, productCommit, folder);
  let reviewed;
  try {
    reviewed = check();
  } catch (error) {
    // A fetch can bring in a landing before update.sh checks it out.
    if (!(error instanceof OpsHookRefusal && error.reason === 'behind'))
      throw error;
    if (!isFactoryCheckout(home, product))
      throw new ResetLoadError('checkout not owned by the factory');
    // A newer fetch supersedes the settings this pass read.
    if (defaultBranch(product).commit !== productCommit) return 'superseded';
    advanceProductHook(home, entrypoint, productCommit, folder, checkoutBy);
    reviewed = check();
  }
  if (extname(reviewed.entry) !== '.ts') throw new ResetLoadError('bad path');
  let loaded;
  try {
    loaded = await import(pathToFileURL(reviewed.entry).href);
  } catch (error) {
    const { code, name } = error as NodeJS.ErrnoException;
    throw new ResetLoadError(`import error: ${code ?? name}`);
  }
  if (typeof loaded.runResetCommand !== 'function')
    throw new ResetLoadError('missing export');
  return { root: reviewed.root, command: loaded.runResetCommand };
}

/** One declaration selects the implementation used by launchd and operators. */
export async function runResetHook(
  hook: ScheduledHook | undefined,
  checkout: OpsCheckout,
  verb: ResetCommand,
  args: string[],
  deps: Omit<CommandDeps, 'root'>,
  options: {
    installation?: string;
    lockWaitMs?: number;
    loadLimitMs?: number;
  } = {},
): Promise<number> {
  if (hook?.trigger !== 'interval') {
    deps.err('Staging reset product hook is missing from project settings');
    return 1;
  }
  // The scheduled pass comes round again, so only an operator's command waits.
  const scheduled = verb === 'staging-reset';
  const limitMs = options.loadLimitMs ?? LOAD_LIMIT_MS;
  let loaded;
  try {
    const held = await withUpdateLock(
      options.installation ?? deps.store.root,
      {
        waitMs: options.lockWaitMs ?? (scheduled ? 0 : OPERATOR_LOCK_WAIT_MS),
        holdMs: limitMs,
        expired: loadFailure(`load did not finish in ${limitMs / 1000} s`),
      },
      // A checkout ends by half the hold, counted from the hold's start,
      // so it is over before the lock can be let go.
      () =>
        loadResetCommand(
          hook.entrypoint,
          checkout,
          deps.store.root,
          performance.now() + limitMs / 2,
        ),
    );
    loaded = held ? held.value : ('locked' as const);
  } catch (error) {
    deps.err(loadFailure(loadCause(error)));
    return 1;
  }
  if (typeof loaded === 'string') {
    if (scheduled) {
      deps.out(`${deps.now().toISOString()} skipped: ${deferrals[loaded]}`);
      return 0;
    }
    deps.err(
      `factory: nothing ran because ${deferrals[loaded]}; run the command again`,
    );
    return 1;
  }
  return loaded.command(verb, args, {
    ...deps,
    root: loaded.root,
    env: deps.env,
  });
}

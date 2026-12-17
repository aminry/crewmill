import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { isEntryPoint } from './entry-point.ts';
import {
  checkoutGit,
  checkoutGitWithin,
  defaultBranch,
  gitEnvironment,
} from './project-bootstrap.ts';
import type { WatchProbe } from './project-types.ts';

export interface OpsCheckout {
  product: string;
  productCommit: string;
}

const RELATIVE_PATH =
  /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[a-zA-Z0-9_.@-]+(?:\/[a-zA-Z0-9_.@-]+)*$(?![\s\S])/;

const refusalReasons = [
  'behind',
  'dirty',
  'outside the reviewed branch',
  'bad path',
] as const;

type RefusalReason = (typeof refusalReasons)[number];

export class OpsHookRefusal extends Error {
  readonly reason: RefusalReason;
  /** What was found, where it is narrower than the reason. */
  readonly found: string | undefined;

  constructor(reason: RefusalReason, message: string = reason, found?: string) {
    super(message);
    this.reason = reason;
    this.found = found;
  }
}

/** Report a fixed refusal class while keeping Git and hook details private. */
export function opsHookFailure(message: string, error: unknown): string {
  return error instanceof OpsHookRefusal
    ? `${message} (${error.reason})`
    : message;
}

const entryMismatch = 'Operations hook differs from its reviewed entrypoint';

function entryInTree(root: string, commit: string, entrypoint: string) {
  const tree = checkoutGit(root, 'ls-tree', commit, '--', entrypoint);
  const entry = /^100(?:644|755) blob (?<blob>[a-f0-9]+)\t/.exec(tree);
  return entry ? { record: entry[0], blob: entry.groups!.blob } : undefined;
}

function requireClean(root: string, untracked: 'no' | 'normal') {
  if (
    checkoutGit(
      root,
      '--no-optional-locks',
      'status',
      '--porcelain',
      `--untracked-files=${untracked}`,
    )
  )
    throw new OpsHookRefusal('dirty', 'Operations hook checkout is dirty');
}

function reviewedHookCommit(root: string, head: string, configCommit: string) {
  if (head === configCommit) return configCommit;
  try {
    checkoutGit(root, 'merge-base', '--is-ancestor', head, configCommit);
    return configCommit;
  } catch {
    // The updater can deploy a newer landing after the config was read.
  }

  try {
    checkoutGit(root, 'merge-base', '--is-ancestor', configCommit, head);
    checkoutGit(
      root,
      'merge-base',
      '--is-ancestor',
      head,
      defaultBranch(root).commit,
    );
    return head;
  } catch {
    throw new OpsHookRefusal(
      'outside the reviewed branch',
      'Operations hook checkout is outside the reviewed branch',
    );
  }
}

/**
 * Resolve an operation only after checking its source checkout. A hook which
 * imports its siblings also names their folder, which must match too.
 */
export function resolveOpsEntrypoint(
  checkout: string,
  entrypoint: string,
  configCommit: string,
  folder?: string,
): { root: string; entry: string; head: string; commit: string } {
  if (!RELATIVE_PATH.test(entrypoint))
    throw new OpsHookRefusal('bad path', 'Invalid operations hook entrypoint');
  if (!['.js', '.mjs', '.ts', '.sh'].includes(extname(entrypoint)))
    throw new OpsHookRefusal(
      'bad path',
      'Unsupported operations hook entrypoint type',
    );

  const root = realpathSync(checkout);
  const entry = join(root, entrypoint);
  const file = lstatSync(entry, { throwIfNoEntry: false });
  if (file && (!file.isFile() || realpathSync(entry) !== entry))
    throw new OpsHookRefusal(
      'bad path',
      'Operations hook must be a regular file in its checkout',
    );

  const head = checkoutGit(root, 'rev-parse', 'HEAD').trim();
  const commit = reviewedHookCommit(root, head, configCommit);

  const deployed = entryInTree(root, head, entrypoint);
  const reviewed =
    commit === head ? deployed : entryInTree(root, commit, entrypoint);
  if (!reviewed) throw new OpsHookRefusal('bad path', entryMismatch);
  if (deployed) {
    if (
      !file ||
      checkoutGit(
        root,
        'hash-object',
        '--no-filters',
        '--',
        entrypoint,
      ).trim() !== deployed.blob
    )
      throw new OpsHookRefusal('dirty', entryMismatch);
  } else if (file) {
    throw new OpsHookRefusal('dirty', entryMismatch);
  }
  requireClean(root, 'no');

  // Continue running an unchanged entrypoint on the deployed revision.
  // A new or changed entrypoint needs the reviewed commit on disk.
  if (deployed?.record !== reviewed.record)
    throw new OpsHookRefusal('behind', entryMismatch);
  if (
    folder !== undefined &&
    head !== commit &&
    checkoutGit(
      root,
      'diff',
      '--name-only',
      '--no-ext-diff',
      head,
      commit,
      '--',
      folder,
    )
  )
    throw new OpsHookRefusal('behind', 'Operations hook folder differs');

  return { root, entry, head, commit };
}

/** Only the checkout update.sh owns may be moved. */
export function isFactoryCheckout(home: string, product: string) {
  return realpathSync(product) === join(realpathSync(home), 'product');
}

/** The exit of `app-release.py hold` when an updater keeps the lock. */
const UPDATE_LOCK_BUSY = 75;

/** How long abandoned work may keep its process alive. */
const ABANDONED_EXIT_MS = 1_000;

/** The update lock was never taken, or was gone before the work under it ended. */
export class UpdateLockFailure extends Error {}

const lockLost = () => new UpdateLockFailure('update lock lost');

/**
 * Run `body` while holding update.sh's lock, so no updater moves the product
 * checkout under it. Undefined when an updater keeps the lock past the wait.
 *
 * It ends the whole process: the holder kills it when `body` keeps the lock
 * past `holdMs`, and an unreferenced timer exits it when the lock is lost while
 * `body` is still pending. Only a job or command which can be ended that way,
 * like the reset hook, may call it.
 */
export async function withUpdateLock<T>(
  installation: string,
  limits: {
    /** How long to wait for an updater to let go. */
    waitMs: number;
    /** How long `body` may hold the lock before its process is killed. */
    holdMs: number;
    /** The line printed when it is. */
    expired: string;
  },
  body: () => Promise<T>,
): Promise<{ value: T } | undefined> {
  const holder = spawn(
    'python3',
    [
      '-I',
      join(import.meta.dirname, 'app-release.py'),
      'hold',
      installation,
      String(limits.waitMs / 1000),
      String(limits.holdMs / 1000),
      limits.expired,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const closed = new Promise<number | null>((done) => {
    holder.once('error', () => done(null));
    holder.once('close', done);
  });
  const locked = new Promise<'locked'>((done) =>
    holder.stdout.once('data', () => done('locked')),
  );
  // A holder which already left has closed its end of the pipe.
  holder.stdin.on('error', () => {});

  const first = await Promise.race([locked, closed]);
  if (first === UPDATE_LOCK_BUSY) return undefined;
  if (first !== 'locked')
    throw new UpdateLockFailure('update lock unavailable');

  let pending = true;
  const [outcome] = await Promise.allSettled([
    Promise.race([
      body().finally(() => (pending = false)),
      // Work which never ends must not outlive its lock unnoticed.
      closed.then(() => {
        throw lockLost();
      }),
    ]),
  ]);
  holder.stdin.end();
  // Only a holder told to let go exits cleanly. One which died left the work
  // unprotected, whatever the work itself reported.
  if ((await closed) !== 0) {
    // An import cannot be cancelled, and its handles would keep the job alive.
    // The timer itself does not, and work which ends in time is left alone.
    setTimeout(() => {
      if (pending) process.exit(1);
    }, ABANDONED_EXIT_MS).unref();
    throw lockLost();
  }
  if (outcome.status === 'rejected') throw outcome.reason;
  return { value: outcome.value };
}

/**
 * The caller holds the same lock as update.sh. When it gives a `checkoutBy`
 * time (`performance.now()` ms, a clock which does not step), a checkout still
 * running then is ended, so none outlives a lock that is released after a
 * limit; the reads before it count against that.
 * Without one the checkout has no limit, as under `lock-command`.
 */
export function advanceProductHook(
  home: string,
  entrypoint: string,
  commit: string,
  folder?: string,
  checkoutBy?: number,
) {
  const product = join(realpathSync(home), 'product');
  if (
    realpathSync(product) !== product ||
    defaultBranch(product).commit !== commit
  )
    throw new OpsHookRefusal('behind');

  try {
    resolveOpsEntrypoint(product, entrypoint, commit, folder);
    return;
  } catch (error) {
    if (!(error instanceof OpsHookRefusal) || error.reason !== 'behind')
      throw error;
  }

  // The updater owns this detached checkout. A non-forced checkout leaves
  // local changes and even ignored files in the way of the landing intact.
  if (
    checkoutGit(product, 'rev-parse', '--abbrev-ref', 'HEAD').trim() !== 'HEAD'
  )
    throw new OpsHookRefusal(
      'behind',
      'Operations hook checkout is on a branch',
      'checkout on a branch',
    );
  requireClean(product, 'normal');
  try {
    const checkout = [
      '-c',
      'core.hooksPath=/dev/null',
      'checkout',
      '--quiet',
      '--detach',
      '--no-overwrite-ignore',
      commit,
    ];
    if (checkoutBy === undefined) {
      checkoutGit(product, ...checkout);
    } else {
      const left = checkoutBy - performance.now();
      if (left <= 0) throw new Error('No time is left for the checkout');
      checkoutGitWithin(product, Math.ceil(left), ...checkout);
    }
  } catch {
    throw new OpsHookRefusal(
      'behind',
      'Operations hook landing could not be checked out',
      'landing could not be checked out',
    );
  }
}

function advanceUnderUpdateLock(
  home: string,
  product: string,
  entrypoint: string,
  commit: string,
) {
  const root = realpathSync(home);
  if (!isFactoryCheckout(root, product)) throw new OpsHookRefusal('behind');

  const result = spawnSync(
    'python3',
    [
      '-I',
      join(import.meta.dirname, 'app-release.py'),
      'lock-command',
      // update.sh locks the installation, which can hold several projects.
      resolve(process.env.FACTORY_INSTALLATION_HOME || root),
      process.execPath,
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      import.meta.filename,
      root,
      entrypoint,
      commit,
    ],
    {
      env: gitEnvironment(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  if (result.status !== 0) {
    const reason = refusalReasons.find(
      (name) => name === result.stdout?.trim(),
    );
    throw new OpsHookRefusal(reason ?? 'behind');
  }
}

function operationLaunch(
  hook: WatchProbe,
  checkout: OpsCheckout,
  args: readonly string[],
  factoryHome?: string,
) {
  const { product, productCommit } = checkout;
  let location;
  try {
    location = resolveOpsEntrypoint(product, hook.entrypoint, productCommit);
  } catch (error) {
    if (
      !factoryHome ||
      !(error instanceof OpsHookRefusal) ||
      error.reason !== 'behind'
    )
      throw error;
    advanceUnderUpdateLock(
      factoryHome,
      product,
      hook.entrypoint,
      productCommit,
    );
    location = resolveOpsEntrypoint(product, hook.entrypoint, productCommit);
  }
  const { root, entry } = location;
  const node = extname(entry) !== '.sh';
  return {
    root,
    command: node ? process.execPath : '/bin/bash',
    args: [
      ...(node
        ? [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
          ]
        : []),
      entry,
      ...args,
    ],
  };
}

/** Start a declared operation which needs acknowledgements from the factory. */
export function startOpsHook(
  hook: WatchProbe,
  checkout: OpsCheckout,
  args: readonly string[],
  factoryHome: string,
) {
  const launch = operationLaunch(hook, checkout, args, factoryHome);
  return spawn(launch.command, launch.args, {
    cwd: launch.root,
    env: process.env,
    stdio: 'pipe',
  });
}

/** Run a declared operation in a separate process from the reviewed product checkout. */
export function runOpsHook(
  hook: WatchProbe,
  checkout: OpsCheckout,
  args: readonly string[],
  options: {
    inheritOutput?: boolean;
    captureStderr?: boolean;
    /** Inline input or a readable descriptor owned by the caller. */
    input?: string | number;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    factoryHome?: string;
  } = {},
): {
  code: number;
  stdout: string;
  stderr?: string;
  signal?: NodeJS.Signals | null;
  spawnError?: string;
} {
  const launch = operationLaunch(hook, checkout, args, options.factoryHome);
  const input = typeof options.input === 'string' ? options.input : undefined;
  const stdin =
    typeof options.input === 'number'
      ? options.input
      : input === undefined
        ? 'ignore'
        : 'pipe';
  const captureStderr = options.captureStderr && !options.inheritOutput;
  const result = spawnSync(launch.command, launch.args, {
    cwd: launch.root,
    env: options.env,
    timeout: options.timeoutMs,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    input,
    stdio: [
      stdin,
      options.inheritOutput ? 'inherit' : 'pipe',
      options.inheritOutput ? 'inherit' : captureStderr ? 'pipe' : 'ignore',
    ],
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    ...(captureStderr
      ? {
          stderr: result.stderr ?? '',
          signal: result.signal,
          spawnError: (result.error as NodeJS.ErrnoException | undefined)?.code,
        }
      : {}),
  };
}

if (isEntryPoint(import.meta.url)) {
  const [, , home, entrypoint, commit] = process.argv;
  if (process.argv.length !== 5 || !home || !entrypoint || !commit) {
    process.exitCode = 1;
  } else {
    try {
      advanceProductHook(home, entrypoint, commit);
    } catch (error) {
      if (error instanceof OpsHookRefusal) process.stdout.write(error.reason);
      process.exitCode = 1;
    }
  }
}

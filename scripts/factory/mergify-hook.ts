import type { Paths } from './log.ts';
import { submitQueueCommand } from './queue-command.ts';
import {
  namedByTitle,
  QueueRuleError,
  testedMembers,
  type QueueCommit,
  type QueuePull,
} from './queue-members.ts';
import { json, realRunner, type Runner } from './runner.ts';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { createInterface } from 'node:readline';
import type { FactoryState } from './fold.ts';
import {
  notifyDequeue,
  queueOwners,
  type QueueNotify,
} from './mergify-notice.ts';
import { OPS_HOOKS, PRODUCT, PRODUCT_CONFIG_COMMIT } from './project.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { opsHookFailure, runOpsHook, startOpsHook } from './ops-hook.ts';
import { defaultScratchRoot } from './scratch.ts';
import { record } from './state.ts';
import { hookRecord, isRecord } from './watch-hook.ts';
import { ownerRolesOf } from './watch-notify.ts';

const checkout = {
  product: PRODUCT_DIR,
  productCommit: PRODUCT_CONFIG_COMMIT,
};

function scheduled(id: string) {
  return OPS_HOOKS.scheduled.find(
    (hook) => hook.id === id && hook.trigger === 'collect-tick',
  );
}

function watch(id: string) {
  return OPS_HOOKS.watchProbes.find((hook) => hook.id === id);
}

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isRole = (value: unknown): value is string =>
  typeof value === 'string' &&
  (value === 'lead' || queueOwners([value]).length === 1);

function list<T>(
  value: unknown,
  check: (value: unknown) => value is T,
): value is T[] {
  return Array.isArray(value) && value.every(check);
}

const queueAlert =
  /^ACTION queue-draft-no-ci #[1-9]\d* pr:(?:[1-9]\d*|unknown) run:(?:[1-9]\d*|none)$(?![\s\S])/;
const bypassAlert =
  /^(?:INCIDENT merge-bypass commit:[0-9a-f]{12} (?:not-mergify|no-review-gates|no-pr) 0|ACTION merge-bypass-unreadable (?:variable|commits|pulls|pull|checks) stale \d+)$(?![\s\S])/;

// Only the protocol's fixed words and bounded identifiers may enter watch.log.
const alertPrefix =
  /^(?:ACTION queue-draft-no-ci(?: #[0-9]{1,16}(?= |$))?(?: pr:(?:[0-9]{1,16}|unknown|none|null)(?= |$))?(?: run:(?:[0-9]{1,16}|unknown|none|null)(?= |$))?|INCIDENT merge-bypass(?: commit:[0-9a-f]{12}(?= |$))?(?: (?:not-mergify|no-review-gates|no-pr) 0(?= |$))?|ACTION merge-bypass-unreadable(?: (?:variable|commits|pulls|pull|checks) stale [0-9]{1,16}(?= |$))?)/;
const invalidInput = /^Invalid Mergify (?:queue watch input|watch arguments)$/;
const systemError =
  /^Error: (EACCES|EAGAIN|EIO|EMFILE|ENFILE|ENOENT|ENOSPC|EPERM|EPIPE|EROFS): .*?, (read|write|open|rename|unlink)(?: |$)/;

function stderrPreview(stderr: string): string {
  const lines: string[] = [];
  let withheld = false;
  for (const line of stderr.slice(0, 4096).split(/\r?\n/, 12)) {
    if (!line) continue;
    const system = systemError.exec(line);
    if (system) lines.push(`${system[1]} (${system[2]})`);
    else if (invalidInput.test(line)) lines.push(line);
    else withheld = true;
    if (lines.length === 3) break;
  }
  if (withheld) lines.push('[withheld]');
  return JSON.stringify(lines);
}

function invalidAlert(value: unknown): string {
  if (typeof value !== 'string') return value === null ? 'null' : typeof value;
  const prefix = alertPrefix.exec(value)?.[0] ?? '';
  return JSON.stringify(
    prefix === value ? prefix : `${prefix} [withheld]`.trim(),
  );
}

/** A synchronous reader can get EAGAIN on Node's spawnSync stdin pipe on macOS. */
function withWatchInput(
  input: string | undefined,
  run: (stdin?: number) => ReturnType<typeof runOpsHook>,
) {
  if (input === undefined) return run();
  const root = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(root, 'mergify-watch-'));
  const path = join(dir, 'stdin');
  let fd: number | undefined;
  try {
    writeFileSync(path, input, { mode: 0o600, flag: 'wx' });
    fd = openSync(path, 'r');
    unlinkSync(path);
    return run(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

function mergeWatch(
  id: string,
  root: string,
  args: string[],
  alerts: RegExp,
  input?: string,
): string[] | null {
  const hook = watch(id);
  if (!hook) return [];
  const fail = (reason: string) => {
    process.stderr.write(
      `${new Date().toISOString()} Mergify watch hook ${id} failed (${reason})\n`,
    );
    return null;
  };
  let result: ReturnType<typeof runOpsHook>;
  try {
    result = withWatchInput(input, (stdin) =>
      runOpsHook(hook, checkout, [root, ...args], {
        factoryHome: root,
        input: stdin,
        captureStderr: true,
      }),
    );
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException | undefined)?.errno;
    const code =
      errno === undefined ? undefined : getSystemErrorMap().get(errno)?.[0];
    return fail(opsHookFailure(code ? `launch ${code}` : 'launch', error));
  }
  const status = result.signal
    ? `signal=${result.signal}`
    : result.spawnError
      ? 'no child exit'
      : `exit=${result.code}`;
  const diagnostics = () => {
    const spawn = result.spawnError ? ` spawn=${result.spawnError}` : '';
    return `${status}${spawn} stderr=${stderrPreview(result.stderr ?? '')}`;
  };
  if (result.code !== 0) return fail(diagnostics());
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    return fail(
      `invalid JSON ${diagnostics()} stdout=[withheld, ${Buffer.byteLength(result.stdout)} bytes]`,
    );
  }
  const validAlert = (line: unknown): line is string =>
    typeof line === 'string' && alerts.test(line);
  if (list(value, validAlert)) return value;
  const reason = `invalid alert output ${diagnostics()}`;
  if (!Array.isArray(value))
    return fail(`${reason} stdout=${invalidAlert(value)}`);
  const index = value.findIndex((line) => !validAlert(line));
  return fail(`${reason} stdout[${index}]=${invalidAlert(value[index])}`);
}

export function queueDraftAlerts(root: string, now: Date, state: FactoryState) {
  const subjects = Object.fromEntries(
    Object.entries(state.subjects).filter(([key]) =>
      /^train:q[1-9]\d*$/.test(key),
    ),
  );
  if (!Object.keys(subjects).length) return [];
  return mergeWatch(
    'mergify-queue',
    root,
    [now.toISOString(), 'queue'],
    queueAlert,
    JSON.stringify({ subjects }),
  );
}

export function mergeBypassAlerts(root: string, now: Date, cache: boolean) {
  return mergeWatch(
    'mergify-bypass',
    root,
    [now.toISOString(), 'bypass', String(cache)],
    bypassAlert,
  );
}

export interface LandingInput {
  number: number;
  sha: string;
  base: string;
  mergedAt: string;
  labels: string[];
}

export interface LandingPolicy {
  name: string;
  notice: string;
  comment: string;
  releaseLine: string | null;
  trainRecord: Record<string, unknown> | null;
  dropLabels: string[];
}

const safeLine = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w .,':();/#-]{1,350}$(?![\s\S])/.test(value);

function isLandingPolicy(
  value: unknown,
  input: LandingInput,
): value is LandingPolicy {
  if (
    !isRecord(value) ||
    !safeLine(value.name) ||
    !safeLine(value.notice) ||
    !safeLine(value.comment) ||
    !list(
      value.dropLabels,
      (label): label is string =>
        typeof label === 'string' &&
        (label === PRODUCT.labels.ready ||
          label === PRODUCT.labels.trainPriority) &&
        input.labels.includes(label),
    )
  )
    return false;
  if (input.base !== PRODUCT.base)
    return value.releaseLine === null && value.trainRecord === null;
  const record = value.trainRecord;
  return (
    typeof value.releaseLine === 'string' &&
    value.releaseLine.endsWith('\n') &&
    safeLine(value.releaseLine.slice(0, -1)) &&
    isRecord(record) &&
    Object.keys(record).length === 6 &&
    record.event === 'landed' &&
    record.train === input.number &&
    record.sha === input.sha &&
    Array.isArray(record.members) &&
    record.members.length === 1 &&
    record.members[0] === input.number &&
    record.at === Date.parse(input.mergedAt) &&
    record.by === 'mergify'
  );
}

export function describeLanding(
  root: string,
  input: LandingInput,
): LandingPolicy | null {
  const hook = scheduled('mergify-landing');
  if (!hook) return null;
  try {
    const result = runOpsHook(hook, checkout, [], {
      factoryHome: root,
      input: JSON.stringify(input),
    });
    const policy = hookRecord(result.stdout);
    return result.code === 0 && isLandingPolicy(policy, input) ? policy : null;
  } catch {
    return null;
  }
}

function queueContext(state: FactoryState) {
  const drafts: Record<string, number[]> = {};
  const owners: Record<string, string[]> = {};
  const queued: Record<string, string> = {};
  for (const [key, subject] of Object.entries(state.subjects)) {
    const draft = Number(/^train:q([1-9]\d*)$/.exec(key)?.[1]);
    const member = Number(/^pr:([1-9]\d*)$/.exec(key)?.[1]);
    if (positiveId(draft)) {
      const fields = subject.fields;
      const listed = fields.checking ?? fields.members;
      if (Array.isArray(listed)) {
        const members = listed.map(Number).filter(positiveId);
        if (members.length) drafts[draft] = members;
      }
    }
    if (positiveId(member)) {
      const roles = ownerRolesOf(state, key);
      if (roles.length) owners[member] = roles;
      const train = subject.fields.train;
      if (
        typeof train === 'string' &&
        ['open', 'ci', 'red', 'green'].includes(
          state.subjects[`train:${train}`]?.state ?? '',
        )
      )
        queued[member] = train;
    }
  }
  return { drafts, owners, queued };
}

const jobName = (value: unknown): value is string =>
  typeof value === 'string' &&
  (/^[A-Za-z0-9][\w .:/()[\],+%-]{0,159}$(?![\s\S])/.test(value) ||
    value === '(job name withheld: see the run)');
const idOrNull = (value: unknown): value is number | null =>
  value === null || positiveId(value);

/** The closed draft's checked members, read from GitHub. Throws when unverified. */
export function readTestedMembers(run: Runner, number: number): number[] {
  const read = <T>(path: string, ...flags: string[]) =>
    json<T>(run, 'gh', ['api', ...flags, `repos/${PRODUCT.repo}/${path}`]);
  const pull = <T extends QueuePull>(asked: number) => {
    const body = read<T>(`pulls/${asked}`);
    // Only the pull request asked for reaches the rules, whose reasons name it.
    if (body?.number !== asked) throw new Error('not the pull request asked');
    return body;
  };
  const draft = pull<QueuePull & { title: string }>(number);
  const commits = read<QueueCommit[][]>(
    `pulls/${number}/commits?per_page=100`,
    '--paginate',
    '--slurp',
  ).flat();
  const named = namedByTitle(draft.title).map((member) => pull(member));
  return testedMembers(draft, commits, named);
}

/**
 * The status of a failed `gh api` call that asking again cannot change. 401,
 * 408, 429 and a rate limit's 403 are about this caller or this moment, not
 * about what was asked for.
 */
function refusedStatus(stderr: string): string | undefined {
  const status = /\bHTTP (4\d\d)\b/.exec(stderr)?.[1];
  if (!status || ['401', '408', '429'].includes(status)) return undefined;
  if (status === '403' && /rate limit|abuse/i.test(stderr)) return undefined;
  return status;
}

/**
 * A queue draft can close before any collect pass read it, so the fold holds no
 * members for it. The hook asks, the factory verifies them from GitHub, and a
 * writing pass records them so later passes route the same way. `unread` means
 * GitHub did not answer and another pass may; null means they cannot be verified.
 * The record is written as `collector:red-report`: testedMembers is narrower
 * than the rule of `collector:github`, which accounts for every commit.
 */
function verifyMembers(
  paths: Paths,
  now: Date,
  write: boolean,
  draft: number,
): number[] | 'unread' | null {
  let failed: string | undefined;
  let members: number[];
  try {
    members = readTestedMembers((command, args, options) => {
      const result = realRunner(command, args, options);
      if (result.code !== 0) failed = result.stderr;
      return result;
    }, draft);
  } catch (error) {
    const status = failed === undefined ? undefined : refusedStatus(failed);
    const unread = failed !== undefined && !status;
    // A failed call's error and a parse error both quote the response, so only
    // the factory's own words are logged.
    const why = unread
      ? 'GitHub did not answer'
      : status
        ? `GitHub answered HTTP ${status}`
        : error instanceof QueueRuleError
          ? error.message
          : 'GitHub sent an unreadable answer';
    process.stderr.write(
      `${now.toISOString()} queue draft #${draft} members not verified: ${why}\n`,
    );
    return unread ? 'unread' : null;
  }
  if (write) {
    const written = record(
      paths,
      () => ({
        by: 'collector:red-report',
        op: 'set',
        subject: `train:q${draft}`,
        state: 'closed',
        fields: { checking: members, members_error: null },
        links: [`pr:${draft}`],
      }),
      { now: () => now },
    );
    // This pass still routes on what it verified; the next one verifies again.
    if (!written.written)
      process.stderr.write(
        `${now.toISOString()} queue draft #${draft} members not recorded\n`,
      );
  }
  return members;
}

/** `#1`, `#1 and #2`, `#1, #2 and #3`. */
const numbered = (numbers: number[]) =>
  numbers
    .map((one) => `#${one}`)
    .join(', ')
    .replace(/, (#\d+)$/, ' and $1');

/**
 * The owner's message for a pull request Mergify dequeued. With `batch`, the
 * draft checked it with those members, and Mergify split the batch and blamed
 * it without testing it alone.
 */
export function dequeueMessage({
  member,
  draft,
  jobs,
  flake,
  run,
  batch,
}: {
  member: number | null;
  draft: number;
  jobs: string[];
  flake: number | null;
  run: number | null;
  batch?: number[];
}): string {
  const who = member ? `#${member}` : 'a pull request (members unknown)';
  const failed = batch?.length
    ? `${who} after splitting batch queue draft #${draft}, which checked it with ${numbered(batch)}: the batch failed in ${jobs.join(', ')}`
    : `${who}: queue draft #${draft} failed in ${jobs.join(', ')}`;
  return `Mergify dequeued ${failed}${flake === null ? '' : `; matches flaky issue #${flake}`}${
    run ? `. Run: https://github.com/${PRODUCT.repo}/actions/runs/${run}` : ''
  }.${member ? ' The failing tests are on the pull request.' : ''}${
    batch?.length
      ? ' It was not tested alone: if the change cannot reach those tests, treat them as a flake.'
      : ''
  }`;
}

/** A batch list is other pull requests than the blamed member, each once. */
function validBatch(
  batch: unknown,
  member: unknown,
): batch is number[] | undefined {
  if (batch === undefined) return true;
  return (
    positiveId(member) &&
    list(batch, positiveId) &&
    batch.length > 0 &&
    batch.length < 128 &&
    new Set(batch).size === batch.length &&
    !batch.includes(member)
  );
}

function routedReply(
  event: Record<string, unknown>,
  context: ReturnType<typeof queueContext>,
  notify: QueueNotify,
  skipDequeue?: ReadonlySet<string>,
  recover?: (
    member: number,
    draft: number,
    run: number | null,
  ) => boolean | null,
) {
  const { notice } = event;
  if (!isRecord(notice)) throw new Error('invalid queue notice');
  const { member } = notice;
  if (event.type === 'dequeue') {
    const { draft, flake, jobs, repeated, run, batch } = notice;
    if (
      !idOrNull(member) ||
      !positiveId(draft) ||
      !idOrNull(flake) ||
      !idOrNull(run) ||
      !list(jobs, jobName) ||
      !jobs.length ||
      jobs.length > 100 ||
      typeof repeated !== 'boolean' ||
      !validBatch(batch, member) ||
      !list(event.receipts, isRole) ||
      (member === null
        ? context.drafts[draft]?.length
        : !context.drafts[draft]?.includes(member))
    )
      throw new Error('invalid dequeue notice');
    if (member !== null && skipDequeue?.has(`${draft}:${member}`))
      return { receipts: event.receipts, failedRoles: [] };
    // Only members the factory recorded for the draft are named. A partner
    // Mergify landed before a late verification is not among them: the owner
    // then gets the plain message, never none.
    const named =
      batch?.every((one) => context.drafts[draft]?.includes(one)) === true;
    const message = dequeueMessage({
      member,
      draft,
      jobs,
      flake,
      run,
      ...(named ? { batch } : {}),
    });
    const receipts = event.receipts;
    const recovered =
      member === null ? null : (recover?.(member, draft, run) ?? null);
    if (recovered !== null)
      return { receipts, failedRoles: recovered ? [] : ['lead'] };
    const failedRoles = notifyDequeue(
      notify,
      member === null ? [] : (context.owners[member] ?? []),
      repeated,
      message,
      receipts,
    );
    return { receipts, failedRoles };
  }
  const { role } = event;
  const { issues, posted } = notice;
  if (
    event.type !== 'fixed' ||
    !positiveId(member) ||
    !isRole(role) ||
    !queueOwners(context.owners[member] ?? []).includes(role) ||
    !list(issues, positiveId) ||
    !issues.length ||
    typeof posted !== 'boolean'
  )
    throw new Error('invalid fixed-flake notice');
  const label = `#${member} after flaky ${issues.length === 1 ? 'issue' : 'issues'} ${issues.map((number) => `#${number}`).join(', ')}`;
  return notify(
    role,
    posted
      ? `The factory requested a new queue entry for ${label} closed as completed.`
      : `GitHub could not confirm the queue command for ${label} closed as completed. Check the pull request before retrying.`,
  );
}

interface PassResult {
  lines: string[];
  failed: boolean;
}

const send = (child: ChildProcessWithoutNullStreams, reply: unknown) =>
  new Promise<void>((resolve, reject) => {
    child.stdin.write(`${JSON.stringify(reply)}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });

/** Keeps delivery in the factory while the product persists each acknowledgement. */
export async function readRedReport(
  paths: Paths,
  now: Date,
  write: boolean,
  state: FactoryState,
  notify: QueueNotify,
  skipDequeue?: ReadonlySet<string>,
  recover?: import('./pr-recovery.ts').RecoverPull,
): Promise<PassResult> {
  const { root } = paths;
  const hook = scheduled('mergify-red');
  if (!hook) return { failed: false, lines: [] };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = startOpsHook(
      hook,
      checkout,
      [root, now.toISOString(), write ? 'write' : 'dry'],
      root,
    );
  } catch (error) {
    return {
      failed: true,
      lines: [
        opsHookFailure('dequeued: Mergify red report hook failed', error),
      ],
    };
  }
  const exited = once(child, 'close').catch(() => [null]);
  child.stderr.resume();
  // The write callback supplies the error; keep a closed pipe from terminating the factory.
  child.stdin.on('error', () => {});
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15 * 60_000);
  const stateForHook = queueContext(state);
  let result: PassResult | undefined;
  try {
    await send(child, {
      ...stateForHook,
      owners: Object.fromEntries(
        Object.entries(stateForHook.owners).map(([pr, roles]) => [
          pr,
          queueOwners(roles),
        ]),
      ),
    });
    for await (const line of input) {
      if (line.length > 2 * 1024 * 1024)
        throw new Error('oversized red report event');
      const event = hookRecord(line);
      if (!event || result) throw new Error('invalid red report event');
      if (event.type === 'result') {
        if (
          typeof event.failed !== 'boolean' ||
          !list(
            event.lines,
            (item): item is string =>
              typeof item === 'string' &&
              /^dequeued: [^\r\n]+$(?![\s\S])/.test(item),
          )
        )
          throw new Error('invalid red report result');
        result = { failed: event.failed, lines: event.lines };
        child.stdin.end();
      } else if (event.type === 'members') {
        const { draft } = event;
        if (!positiveId(draft))
          throw new Error('invalid queue draft members request');
        const known = stateForHook.drafts[draft];
        const members = known ?? verifyMembers(paths, now, write, draft);
        if (Array.isArray(members)) stateForHook.drafts[draft] = members;
        await send(child, members);
      } else {
        if (!write) throw new Error('a dry pass requested delivery');
        if (event.type === 'queue') {
          const { member, head } = event;
          if (
            !positiveId(member) ||
            typeof head !== 'string' ||
            !/^[a-f0-9]{40}$(?![\s\S])/.test(head)
          )
            throw new Error('invalid automatic queue request');
          let posted = false;
          try {
            submitQueueCommand(
              { paths, run: realRunner },
              member,
              head,
              'queue',
            );
            posted = true;
          } catch {
            // The product has reserved its retry before asking us to post.
          }
          await send(child, posted);
        } else {
          await send(
            child,
            routedReply(
              event,
              stateForHook,
              notify,
              skipDequeue,
              (member, draft, run) => {
                const head = state.subjects[`pr:${member}`]?.sha;
                return head && recover
                  ? recover({
                      repo: PRODUCT.repo,
                      number: member,
                      head,
                      notice: { kind: 'red', draft, run },
                    })
                  : null;
              },
            ),
          );
        }
      }
    }
    const [code] = await exited;
    if (code === 0 && result) return result;
  } catch {
    child.kill('SIGKILL');
    await exited;
  } finally {
    clearTimeout(timer);
    input.close();
  }
  return { failed: true, lines: ['dequeued: Mergify red report hook failed'] };
}

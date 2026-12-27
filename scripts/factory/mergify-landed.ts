// `crewmill landed [--write]` processes pull requests landed by Mergify's merge queue.
// A pass reads the pull requests merged by `mergify[bot]` since the repository
// variable MERGE_QUEUE became `mergify`, and for each one that has no
// `<!-- mergify-landed #N -->` comment yet:
//   1. closes every issue its description says it fixes (`Fixes: issue N`), with the note
//      `Fixed by #N, landed in <sha>`;
//   2. takes the `ready` and `train-priority` labels off it;
//   3. writes a line to the release log, and, for a landing less than an hour old,
//      tells the live session of its owning builder that it landed and that a red
//      main from it is to be reverted within 15 minutes. Nobody else is told: a
//      landing with no builder owner (the lead's, the owner's, a role the factory
//      does not know) or whose builder has no live session is only logged
//      (the lead is the owner's desk). A send that failed is
//      tried again on the next pass;
//   4. last, comments on it with the full commit SHA and the marker above.
// Dry unless `--write`; `mergify-landed.off` in the factory home stops every
// write. A step that fails leaves the pull request for the next pass, which
// repeats nothing that already happened: an issue that is closed, a comment
// that is there, and a notice that was sent are each seen first. The closed
// pull requests are read page by page back to the moment MERGE_QUEUE became
// `mergify`, so a pass that was held (the off switch, a sleeping host, the rate
// limit) loses no landing.
import {
  namesThisProject,
  ownerOf,
  PRODUCT,
  PRODUCT_LANDING_QUEUE,
  sharedRepository,
} from './project.ts';
import { foreignHead, ownerReadable, type HeadOf } from './pr-owner-markers.ts';
import type { LandingInput, LandingPolicy } from './mergify-hook.ts';
import {
  statSync,
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { rateProblem } from './github-reads.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import type { Paths } from './log.ts';
import type { Roster } from './product.ts';
import { json, type Runner } from './runner.ts';
import { taskStore } from './task-store/index.ts';
import {
  BUILDER_ROLES,
  deskTag,
  ownerRoleOf,
  recipientProblem,
  reloadProblem,
  ROLE_LABEL,
  ROLE_NAMES,
} from './send.ts';
import { fixedIssues } from '../train/fixed-issues.ts';

export const REPO = PRODUCT.repo;
export const MERGE_BOT = PRODUCT.mergeQueue.bot;
/** Train log issue holding JSON landed records; 0 for none (project.ts). */
export const TRAIN_LOG_ISSUE = PRODUCT.trainLogIssue;
/** Closed pull requests per page, newest update first. */
export const CLOSED_PAGE = 50;
/**
 * How far behind a pass's start the watermark stays: a list that lags, or a
 * pull request updated while the pass ran, is read again by the next pass.
 */
export const WATERMARK_MARGIN_MIN = 10;
/** Pages read in one pass: 1000 closed pull requests, far more than a held pass leaves. */
export const CLOSED_PAGES = 20;
/** The most merged pull requests finished in one pass. */
export const LANDINGS_PER_PASS = 10;
/** A landing older than this is no news: its issues are closed, but nobody is told to watch main. */
export const ANNOUNCE_WITHIN_MIN = 60;
/** Pull requests the state file remembers as finished. */
const REMEMBERED = 300;
/** Branch name safe to place in a notice, comment, or log line. */
const SAFE_BASE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const validBase = (ref: unknown): ref is string =>
  typeof ref === 'string' && SAFE_BASE.test(ref) && !ref.includes('..');

interface Pull {
  number: number;
  created_at?: string;
  updated_at?: string;
  merged_at: string | null;
  merged_by?: { login?: string } | null;
  merge_commit_sha?: string | null;
  base?: { ref?: string } | null;
  head?: { ref?: string } | null;
  body?: string | null;
  labels?: { name: string }[];
}

interface State {
  repository?: string;
  // Preserve the original time bound until each old number has appeared.
  receiptsBefore?: Record<string, number>;
  /** Pull requests finished: every step done and the marker comment there. */
  done: number[];
  /** Pull requests whose notices all went out (or were too old to send). */
  announced: number[];
  /** Pull requests whose release-log line was written. */
  logged: number[];
  /** Pull requests whose JSON landed record was posted to the train log issue. */
  trainLogged: number[];
  /** The roles already told of a pull request whose notices are not all out. */
  told: Record<string, string[]>;
  /** Closed pull requests updated before this (ms) are all finished: a pass reads back to it, not to the cutover. */
  watermark: number;
}

export interface LandedDeps {
  paths: Paths;
  run: Runner;
  now: Date;
  write: boolean;
  /** The release log to append to, or null. */
  releaseLog: string | null;
  /** Train log issue number for JSON landed comments (defaults to TRAIN_LOG_ISSUE; null disables). */
  trainLogIssue?: number | null;
  /**
   * Tells a builder role (`platform`, `backend-b`, ...) a line: true when it
   * was sent, false when it failed (tried again on the next pass), `absent`
   * when the role has no live session (the landing is only logged).
   */
  notify: (role: string, message: string) => boolean | 'absent';
  /** The role of the pull request's owner session (sessionOwner), if any. */
  recordedOwner?: (number: number, pull: object) => string | null;
  describe: (input: LandingInput) => LandingPolicy | null;
}

/** A builder role's name (for example `backend-b`) for a name or roster key, or null. */
function builderName(name: string | null | undefined): string | null {
  if (!name) return null;
  const key = Object.hasOwn(ROLE_NAMES, name)
    ? ROLE_NAMES[name]!
    : Object.hasOwn(ROLE_LABEL, name)
      ? (name as keyof typeof ROLE_LABEL)
      : undefined;
  return key && BUILDER_ROLES.has(key) ? (ROLE_LABEL[key] ?? null) : null;
}

/**
 * The builder a pull request's `factory-owner-role` line names, else the one
 * its branch is named for (`platform/...`), whichever project's it is.
 */
export function namedBuilder(pull: {
  body?: string | null;
  head?: { ref?: string } | null;
}): string | null {
  for (const name of [
    ownerRoleOf(pull.body ?? ''),
    pull.head?.ref?.split('/')[0],
  ]) {
    const builder = builderName(name);
    if (builder) return builder;
  }
  return null;
}

/**
 * The builder that owns a landing: the role the factory recorded for it (the
 * `factory-owner` session's role), else, on a body that names this project
 * (`factory-owner-project`), its `factory-owner-role` line, else the role its
 * branch is named for (`platform/...`), as the collector reads an owner
 * (collectors/github.ts). Only a builder: the lead, a gate, a role the factory
 * does not know, or none is nobody's notice, and so is another project's pull
 * request, whose builders have the same role names (issue 342).
 */
export function landingOwner(
  pull: { body?: string | null; head?: { ref?: string } | null },
  recorded?: string | null,
): string | null {
  // A fork names no owner (ownerReadable): only what the factory recorded.
  const read = ownerReadable(pull, PRODUCT.repo);
  return (
    builderName(recorded) ??
    (namesThisProject(read.body) ? namedBuilder(read) : null)
  );
}

/**
 * The builder role of a pull request's owner session, for landingOwner: the
 * role the collector recorded for its `factory-owner` session (the fold's
 * `pr:N` role, which only this project's roster sessions give), else the role
 * the current roster gives the session its body names. Never a role the
 * collector read from a role line or branch: landingOwner reads those from the
 * body itself, on a pull request of this project only (issue 342).
 */
export function sessionOwner(
  subject: { role?: string | null } | undefined,
  roster: Roster | null,
  pull: object | null | undefined,
): string | null {
  // No session owns a fork, whatever the state or its body says.
  if (foreignHead(pull, PRODUCT.repo)) return null;
  const recorded = builderName(subject?.role);
  if (recorded) return recorded;
  const owner = ownerOf((pull as HeadOf | null | undefined)?.body);
  if (!owner || !roster) return null;
  for (const key of BUILDER_ROLES)
    if (roster[key] === owner) return ROLE_LABEL[key] ?? null;
  return null;
}

/**
 * Sends a line to the live session of a builder role, the roster's session
 * when `paseo ls` lists it awake with its team and role labels (send.ts's
 * identity check). Unlike `crewmill send` it never reloads a closed session
 * or revives an archived one: a role without a live session is `absent`.
 */
export function tellLiveSession(
  run: Runner,
  roster: Roster | null,
  role: string,
  message: string,
  behavior: 'queue' | 'steer',
  options: {
    session?: string;
    reloadUnarchived?: boolean;
    runtime?: AgentRuntime;
  } = {},
): boolean | 'absent' {
  if (!roster && !options.session) return false;
  const key = Object.hasOwn(ROLE_NAMES, role)
    ? ROLE_NAMES[role]!
    : Object.hasOwn(ROLE_LABEL, role)
      ? (role as keyof Roster)
      : undefined;
  const id = options.session ?? (key ? roster?.[key] : undefined);
  if (!key || !id) return 'absent';
  const runtime = runtimeFor(run, { runtime: options.runtime });
  let agents: unknown;
  try {
    agents = runtime.list();
  } catch {
    return false;
  }
  if (!Array.isArray(agents)) return false;
  const reload = options.reloadUnarchived
    ? (unloaded: string) => reloadProblem(run, unloaded, runtime)
    : undefined;
  if (recipientProblem(agents, id, key, reload) !== null) return 'absent';
  return runtime.send(id, deskTag(key, process.env) + message, behavior)
    .delivered;
}

/**
 * Tells a pull request's owner a line: the live session of the builder that
 * owns it (landingOwner, with sessionOwner for its `factory-owner` session),
 * which must be the session its body names when it names one. A pull request
 * of another project, or of nobody here, is `absent` (issue 342).
 */
export function tellPullOwner(
  run: Runner,
  roster: Roster | null,
  pull: { body?: string | null; head?: { ref?: string } | null },
  message: string,
  behavior: 'queue' | 'steer',
): boolean | 'absent' {
  const read = ownerReadable(pull, PRODUCT.repo);
  const role = landingOwner(read, sessionOwner(undefined, roster, pull));
  return role
    ? tellLiveSession(run, roster, role, message, behavior, {
        session: ownerOf(read.body) ?? undefined,
      })
    : 'absent';
}

/** Tells the session named by a factory PR, using the same live-builder checks. */
export function tellLiveBuilder(
  run: Runner,
  roster: Roster | null,
  owner: string,
  message: string,
  behavior: 'queue' | 'steer',
  options: { reloadUnarchived?: boolean; runtime?: AgentRuntime } = {},
): boolean | 'absent' {
  if (!roster) return false;
  for (const key of BUILDER_ROLES) {
    const role = ROLE_LABEL[key];
    if (role && roster[key] === owner)
      return tellLiveSession(run, roster, role, message, behavior, options);
  }
  return 'absent';
}

const marker = (number: number) => `<!-- mergify-landed #${number} -->`;
const fixedMarker = (number: number) =>
  `<!-- factory-merge:fixed #${number} -->`;
export function readLandingState(file: string): State {
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
    if (read.repository !== undefined && read.repository !== REPO)
      return {
        done: [],
        announced: [],
        logged: [],
        trainLogged: [],
        told: {},
        watermark: 0,
      };
    const numbers = (value: unknown) =>
      Array.isArray(value)
        ? value.filter((one): one is number => Number.isSafeInteger(one))
        : [];
    const told: Record<string, string[]> = {};
    for (const [key, roles] of Object.entries(read.told ?? {}))
      if (Array.isArray(roles))
        told[key] = roles.filter(
          (role): role is string => typeof role === 'string',
        );
    return {
      receiptsBefore: read.repository
        ? read.receiptsBefore
        : Object.fromEntries(
            [
              ...numbers(read.done),
              ...numbers(read.announced),
              ...numbers(read.logged),
              ...numbers(read.trainLogged),
              ...Object.keys(told),
            ].map((number) => [number, statSync(file).mtimeMs]),
          ),
      done: numbers(read.done),
      announced: numbers(read.announced),
      logged: numbers(read.logged),
      trainLogged: numbers(read.trainLogged),
      told,
      watermark: Number.isFinite(read.watermark) ? Number(read.watermark) : 0,
    };
  } catch {
    return {
      done: [],
      announced: [],
      logged: [],
      trainLogged: [],
      told: {},
      watermark: 0,
    };
  }
}

const keep = (numbers: number[]) => [...new Set(numbers)].slice(-REMEMBERED);

/** Fields from a GitHub issue or pull request comment. */
export interface IssueComment {
  body: string;
  author: string;
  at: string;
}

/** Issue or pull request comments, oldest first. */
export function issueComments(
  run: Runner,
  number: number,
): IssueComment[] | undefined {
  return readIssueComments<IssueComment>(
    run,
    number,
    '.[] | {body, author: .user.login, at: .created_at} | @json',
  );
}

export function commentsOf(run: Runner, number: number): string[] | undefined {
  return readIssueComments<string>(run, number, '.[].body | @json');
}

function readIssueComments<T>(
  run: Runner,
  number: number,
  select: string,
): T[] | undefined {
  const result = run('gh', [
    'api',
    `repos/${REPO}/issues/${number}/comments?per_page=100`,
    '--paginate',
    '--jq',
    select,
  ]);
  if (result.code !== 0) return undefined;
  try {
    return result.stdout
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as T);
  } catch {
    return undefined;
  }
}

export interface QueueEntry {
  state?: string;
  queued_at?: string;
  left_at?: string;
  dequeue_reason?: { code?: unknown; label?: unknown };
}

const PAYLOAD =
  /^<!---\r?\nDO NOT EDIT\r?\n-\*- Mergify Payload -\*-\r?\n(\{.*\})\r?\n/;

export function queueEntryOf(body: string): QueueEntry | null | undefined {
  const payload = PAYLOAD.exec(body)?.[1];
  if (!payload) return undefined;
  try {
    return JSON.parse(payload) as QueueEntry;
  } catch {
    return null;
  }
}

/** When the product Mergify variable became active, or null while inactive or managed by factory-merge. */
export function queueSince(run: Runner): number | null {
  const queue = PRODUCT_LANDING_QUEUE;
  if (queue.engine !== 'mergify' || sharedRepository()) return null;
  const { variables } = json<{ variables?: unknown[] }>(run, 'gh', [
    'api',
    `repos/${REPO}/actions/variables?per_page=100`,
  ]);
  const item = (variables ?? []).find(
    (one) => (one as { name?: string }).name === queue.variable,
  ) as { value?: string; updated_at?: string } | undefined;
  if (item?.value !== queue.value) return null;
  const since = Date.parse(String(item.updated_at));
  return Number.isFinite(since) ? since : null;
}

/**
 * The pull requests closed since `since`, newest update first: pages are read
 * until one holds a pull request updated before it (`updated_at` is never before
 * `merged_at` or `closed_at`, so nothing merged or closed since is missed).
 * Throws when a page cannot be read or the pages run out first.
 */
export function closedSince<T extends { updated_at?: string }>(
  run: Runner,
  since: number,
): T[] {
  const found: T[] = [];
  for (let page = 1; page <= CLOSED_PAGES; page++) {
    const listed = json<T[]>(run, 'gh', [
      'api',
      `repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=${CLOSED_PAGE}&page=${page}`,
    ]);
    found.push(...listed);
    const last = listed[listed.length - 1];
    if (
      listed.length < CLOSED_PAGE ||
      (last && Date.parse(String(last.updated_at)) < since)
    )
      return found;
  }
  throw new Error(
    `more than ${CLOSED_PAGES * CLOSED_PAGE} pull requests closed since the queue was switched on`,
  );
}

/**
 * Where the next pass may stop reading: this pass's start less the margin, and
 * never later than the oldest item it left for the next pass (`left`, in ms),
 * so nothing unfinished is ever past the watermark. Never moves back.
 */
export function advanceWatermark(
  before: number,
  start: Date,
  left: number[],
): number {
  return Math.max(
    before,
    Math.min(start.getTime() - WATERMARK_MARGIN_MIN * 60_000, ...left),
  );
}

/** One pass. Without `write` it only says what a writing pass would do. */
export function mergifyLanded(deps: LandedDeps): {
  lines: string[];
  failed: boolean;
} {
  const { paths, run, now } = deps;
  const lines: string[] = [];
  let failed = false;
  let write = deps.write;
  const say = (line: string) => lines.push(`landed: ${line}`);
  if (write && existsSync(join(paths.root, 'mergify-landed.off'))) {
    say('switched off by mergify-landed.off, nothing is written');
    write = false;
  }
  let since: number | null;
  try {
    const limited = rateProblem(run);
    if (limited) {
      say(limited);
      return { lines, failed };
    }
    since = queueSince(run);
  } catch (error) {
    say(`could not read the repository variables: ${(error as Error).message}`);
    return { lines, failed: true };
  }
  if (since === null) return { lines, failed };
  const rawLogIssue =
    deps.trainLogIssue === undefined ? TRAIN_LOG_ISSUE : deps.trainLogIssue;
  const trainLogIssue =
    typeof rawLogIssue === 'number' &&
    Number.isSafeInteger(rawLogIssue) &&
    rawLogIssue > 0
      ? rawLogIssue
      : null;
  const stateFile = join(paths.root, 'mergify-landed.json');
  const state = readLandingState(stateFile);
  const save = () => {
    if (!write) return;
    const temp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(
      temp,
      JSON.stringify({
        repository: REPO,
        receiptsBefore: state.receiptsBefore,
        done: keep(state.done),
        announced: keep(state.announced),
        logged: keep(state.logged),
        trainLogged: keep(state.trainLogged),
        told: Object.fromEntries(Object.entries(state.told).slice(-REMEMBERED)),
        watermark: state.watermark,
      }),
      { mode: 0o600 },
    );
    chmodSync(temp, 0o600);
    renameSync(temp, stateFile);
  };
  let recent: Pull[];
  try {
    recent = closedSince<Pull>(run, Math.max(since, state.watermark));
  } catch (error) {
    say(`could not read the closed pull requests: ${(error as Error).message}`);
    return { lines, failed: true };
  }
  for (const pull of recent) {
    const before = state.receiptsBefore?.[pull.number];
    const created = Date.parse(pull.created_at ?? '');
    if (before === undefined || !Number.isFinite(created)) continue;
    if (created > before + 3 * 60_000) {
      for (const key of ['done', 'logged', 'announced', 'trainLogged'] as const)
        state[key] = state[key].filter((number) => number !== pull.number);
      delete state.told[pull.number];
    }
    delete state.receiptsBefore![pull.number];
  }
  const merged = recent
    .filter(
      (pull) =>
        pull.merged_at &&
        Date.parse(pull.merged_at) >= since! &&
        !state.done.includes(pull.number),
    )
    .sort((a, b) => Date.parse(a.merged_at!) - Date.parse(b.merged_at!));
  let finished = 0;
  for (const listed of merged) {
    if (finished >= LANDINGS_PER_PASS) break;
    let pull: Pull;
    try {
      pull = json<Pull>(run, 'gh', [
        'api',
        `repos/${REPO}/pulls/${listed.number}`,
      ]);
    } catch {
      failed = true;
      say(`#${listed.number} left: it could not be read`);
      continue;
    }
    const number = pull.number;
    // A hand merge or a direct landing is the watch's INCIDENT, not this pass's.
    if (pull.merged_by?.login !== MERGE_BOT) {
      state.done.push(number);
      save();
      continue;
    }
    const sha = String(pull.merge_commit_sha ?? '');
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      failed = true;
      say(`#${number} left: it has no merge commit`);
      continue;
    }
    const base = pull.base?.ref;
    if (!validBase(base)) {
      failed = true;
      say(`#${number} left: it has no valid base branch`);
      continue;
    }
    const onMain = base === PRODUCT.base;
    const comments = commentsOf(run, number);
    if (!comments) {
      failed = true;
      say(`#${number} left: its comments could not be read`);
      continue;
    }
    if (comments.some((body) => body.includes(marker(number)))) {
      state.done.push(number);
      save();
      continue;
    }
    finished++;
    const body = pull.body ?? '';
    const policy = deps.describe({
      number,
      sha,
      base,
      mergedAt: pull.merged_at!,
      labels: (pull.labels ?? []).map((label) => label.name),
    });
    if (!policy) {
      failed = true;
      say(`#${number} left: its landing policy could not be read`);
      continue;
    }
    const { name, notice } = policy;
    const did: string[] = [];
    let ok = true;
    // Only a landing on main fixes issues in the product backlog.
    if (onMain) {
      for (const issue of fixedIssues(body)) {
        const result = closeFixed(run, issue, number, sha, write);
        if (result === 'failed') {
          ok = false;
          failed = true;
        }
        did.push(`issue ${issue} ${result}`);
      }
    }
    for (const label of policy.dropLabels) {
      if (!write) {
        did.push(`would take ${label} off`);
        continue;
      }
      const dropped = run('gh', [
        'api',
        '--method',
        'DELETE',
        `repos/${REPO}/issues/${number}/labels/${label}`,
      ]);
      // A label that is not there any more is as good as gone.
      if (dropped.code === 0 || /HTTP 404\b/.test(dropped.stderr))
        did.push(`label ${label} off`);
      else {
        ok = false;
        failed = true;
        did.push(`label ${label} not taken off`);
      }
    }
    // The release log records main landings only, once.
    if (onMain && policy.releaseLine && !state.logged.includes(number)) {
      if (!write) did.push('would write the release log');
      else {
        try {
          if (deps.releaseLog)
            appendFileSync(deps.releaseLog, policy.releaseLine);
          state.logged.push(number);
          save();
          did.push('logged');
        } catch (error) {
          ok = false;
          failed = true;
          did.push(`release log not written: ${(error as Error).message}`);
        }
      }
    }
    // The train log issue records main landings as JSON, once.
    if (
      onMain &&
      policy.trainRecord &&
      trainLogIssue !== null &&
      !state.trainLogged.includes(number)
    ) {
      if (!write) did.push(`would log train #${trainLogIssue}`);
      else {
        try {
          taskStore(run, { repo: REPO }).comment(
            String(trainLogIssue),
            `\`\`\`json\n${JSON.stringify(policy.trainRecord)}\n\`\`\``,
          );
          state.trainLogged.push(number);
          save();
          did.push(`train log #${trainLogIssue}`);
        } catch {
          ok = false;
          failed = true;
          did.push(`train log #${trainLogIssue} failed`);
        }
      }
    }
    const fresh =
      now.getTime() - Date.parse(pull.merged_at!) <=
      ANNOUNCE_WITHIN_MIN * 60_000;
    if (!state.announced.includes(number) && !fresh) {
      // Landed before this pass could say so (the first pass after the cutover, or a held one): no notice.
      if (write) {
        state.announced.push(number);
        delete state.told[number];
        save();
      }
    } else if (!state.announced.includes(number)) {
      // Only the owning builder's live session is told: it owns the 15-minute
      // revert. The lead is the owner's desk and is never told of a landing
      //; a landing nobody can be told of
      // is in the release log and the comment below, and on the dashboard.
      const owner = landingOwner(pull, deps.recordedOwner?.(number, pull));
      const told = state.told[number] ?? [];
      let missed = false;
      let note: string;
      if (!owner) note = 'no notice (no builder owner)';
      else if (told.includes(owner)) note = `told ${owner}`;
      else if (!write) note = `would tell ${owner}`;
      else {
        const result = deps.notify(owner, notice);
        if (result === true) {
          told.push(owner);
          note = `told ${owner}`;
        } else if (result === 'absent')
          note = `no notice (no live ${owner} session)`;
        else {
          missed = true;
          note = `could not tell ${owner}`;
        }
      }
      if (write) {
        if (missed) state.told[number] = told;
        else {
          state.announced.push(number);
          delete state.told[number];
        }
        save();
      }
      if (missed) {
        // Tried again on the next pass while the landing is fresh.
        ok = false;
        failed = true;
      }
      did.push(note);
    }
    if (!ok) {
      say(`${name}: ${did.join(', ')}; left for the next pass`);
      continue;
    }
    if (write) {
      const comment = run('gh', [
        'api',
        '--method',
        'POST',
        `repos/${REPO}/issues/${number}/comments`,
        '-f',
        `body=${policy.comment}\n${marker(number)}`,
      ]);
      if (comment.code !== 0) {
        failed = true;
        say(`${name}: ${did.join(', ')}; its comment failed`);
        continue;
      }
      state.done.push(number);
      save();
    }
    say(`${name}${did.length ? `: ${did.join(', ')}` : ''}`);
  }
  if (write) {
    // What was merged since and is not done (failed, over the cap, unreadable) holds the watermark.
    state.watermark = advanceWatermark(
      state.watermark,
      now,
      merged
        .filter((pull) => !state.done.includes(pull.number))
        .map((pull) => Date.parse(pull.merged_at!)),
    );
    save();
  }
  return { lines, failed };
}

/** Closes one fixed issue with the note, unless it was closed already. */
function closeFixed(
  run: Runner,
  issue: number,
  member: number,
  sha: string,
  write: boolean,
):
  | 'closed'
  | 'would close'
  | 'already closed'
  | 'not found'
  | 'is a pull request'
  | 'failed' {
  const store = taskStore(run, { repo: REPO });
  const id = String(issue);
  const inspected = store.inspect(id);
  if (inspected.kind === 'not_found') return 'not found';
  if (inspected.kind === 'error') return 'failed';
  if (inspected.kind === 'pull_request') return 'is a pull request';
  if (inspected.kind !== 'open') return 'already closed';
  if (!write) return 'would close';
  // A pass that stopped between the comment and the close says it once.
  let said: boolean;
  try {
    said = store
      .commentBodies(id)
      .some((body) => body.includes(fixedMarker(member)));
  } catch {
    return 'failed';
  }
  if (!said) {
    try {
      store.comment(
        id,
        `Fixed by #${member}, landed in ${sha}\n${fixedMarker(member)}`,
      );
    } catch {
      return 'failed';
    }
  }
  try {
    store.close(id, 'completed');
    return 'closed';
  } catch {
    return 'failed';
  }
}

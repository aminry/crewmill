// What a builder leaves for the lead on its issue, and the one notice that tells the lead.
// A builder posts `### Handoff to the lead` (work that is not a measurement) or, where the
// project names a verification tracker (`task.verificationIssue`), `### Measurement for the
// lead` (a number to read after landing). Neither wakes anyone by itself: on 2026-12-12 a
// handoff waited 1 h 45 min because no message reached the lead.
// The recycle job calls `tellLeadNote` once, before it archives the builder's session, and
// `lead-notes.json` remembers the newest comment it told (comment ids only rise), so a retry
// after a failed archive stays quiet, and keeps a notice that failed to send for the next tick.
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fixesIssue, namedBy } from './claims.ts';
import type { FactoryState } from './fold.ts';
import type { Paths } from './log.ts';
import type { Roster } from './product.ts';
import { NOTICE_SETTINGS, TASK_PROJECT } from './project.ts';
import type { Runner } from './runner.ts';
import { sendToRole } from './send.ts';
import { taskStore, type TaskStore } from './task-store/index.ts';

const PER_PAGE = 30;

export type LeadNoteKind = 'handoff' | 'measurement';

export interface LeadNote {
  kind: LeadNoteKind;
  id: number;
  url: string | null;
  /** The `Blocked reason:` line of a handoff, or the first line after the heading. */
  detail: string;
}

const HANDOFF = /^#{1,6}[ \t]+Handoff to (?:the )?(?:release )?lead[ \t]*$/i;
const MEASUREMENT = /^#{1,6}[ \t]+Measurement for (?:the )?lead[ \t]*$/i;
/** The lead's own reply: the handoff before it has been answered. */
const LEAD_REPLY = /^Lead:/i;
const ISSUE = /^[1-9]\d{0,6}$/;

/** One line of a comment, short enough for a notice and never starting a flag. */
function oneLine(text: string) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}

export interface FindOptions {
  kinds?: readonly LeadNoteKind[];
  /** Ignore comments posted before this time (the session's start), in ms. */
  since?: number;
}

/**
 * The newest owner comment that is a handoff or a measurement, read from the
 * issue's last page and the one before it: the factory's own "held for the
 * desk" comment can follow the builder's and push it onto the previous page.
 * A comment before `since`, or one the lead has already answered with a
 * `Lead:` comment, is not a note to tell.
 */
export function latestLeadNote(
  run: Runner,
  issue: string,
  count: number | undefined,
  options: FindOptions = {},
  store: TaskStore = taskStore(run),
): LeadNote | null {
  if (!ISSUE.test(issue)) throw new Error('invalid issue number');
  if (!count) return null;
  const kinds = options.kinds ?? ['handoff', 'measurement'];
  const last = Math.ceil(count / PER_PAGE);
  for (let page = last; page >= Math.max(1, last - 1); page--) {
    const listed = store.comments(issue, { perPage: PER_PAGE, page });
    for (const comment of [...listed].reverse()) {
      if (
        !Number.isSafeInteger(comment.id) ||
        comment.id <= 0 ||
        !comment.isOwner
      )
        continue;
      if (options.since !== undefined) {
        const at = Date.parse(comment.createdAt ?? '');
        if (!Number.isFinite(at)) throw new Error('invalid issue comment time');
        if (at < options.since) return null;
      }
      const body = comment.body.replace(/\r\n/g, '\n').trimStart();
      const first = body.split('\n')[0] ?? '';
      const kind: LeadNoteKind | null = HANDOFF.test(first)
        ? 'handoff'
        : MEASUREMENT.test(first)
          ? 'measurement'
          : null;
      if (!kind) {
        if (LEAD_REPLY.test(body)) return null;
        continue;
      }
      if (!kinds.includes(kind)) continue;
      const reason =
        kind === 'handoff'
          ? /^Blocked reason:[ \t]*([^\n]+)/im.exec(body)?.[1]?.trim()
          : undefined;
      const after = body
        .split('\n')
        .slice(1)
        .find(
          (line) =>
            line.trim() !== '' && !/^Blocked reason:/i.test(line.trim()),
        )
        ?.trim();
      return {
        kind,
        id: comment.id,
        url: comment.url ?? null,
        detail: oneLine(reason || after || '(no detail)'),
      };
    }
  }
  return null;
}

/** The pull request of this issue the fold knows (never another issue's of the same slot): number and head. */
export function issuePull(state: FactoryState, issue: string) {
  const pulls = Object.values(state.subjects).filter(
    (pr) =>
      pr.kind === 'pr' &&
      pr.fields.foreign_head !== true &&
      (namedBy(pr).has(`issue:${issue}`) ||
        fixesIssue(pr, issue) ||
        (Array.isArray(pr.fields.handoff_refs) &&
          pr.fields.handoff_refs.includes(issue))),
  );
  const newest = pulls.sort((a, b) => Number(b.id) - Number(a.id))[0];
  return newest ? { number: newest.id, head: newest.sha } : undefined;
}

// Keep only stable references in the retry book. Recycle rebuilds the
// text from the corresponding receipts after checking live assignments.
export interface ExitNotice {
  kind: 'provider-exit';
  at: number;
  agents: string[];
}

function validExitNotice(key: string, value: unknown): value is ExitNotice {
  const note = value as Partial<ExitNotice> | null;
  return (
    !!note &&
    typeof note === 'object' &&
    !('issue' in note) &&
    note.kind === 'provider-exit' &&
    Number.isSafeInteger(note.at) &&
    Array.isArray(note.agents) &&
    note.agents.length > 0 &&
    new Set(note.agents).size === note.agents.length &&
    note.agents.every(
      (id) =>
        typeof id === 'string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id),
    ) &&
    key === noticeKey(note as ExitNotice)
  );
}

const noticeKey = (one: NoticeContext | ExitNotice) =>
  'issue' in one
    ? one.issue
    : one.agents.length === 1
      ? 'exit:' + one.agents[0]
      : 'incident:' + one.at;

interface Book {
  /** Issue number to the id of the newest comment the lead was told about. */
  sent: Record<string, number>;
  /** Notices that failed to send or read, tried again each tick. */
  pending: Record<string, NoticeContext | ExitNotice>;
}

const file = (paths: Paths) => join(paths.root, 'lead-notes.json');

const validContext = (key: string, value: unknown): value is NoticeContext => {
  const one = value as Partial<NoticeContext> | null;
  return (
    ISSUE.test(key) &&
    !!one &&
    typeof one === 'object' &&
    !('kind' in one) &&
    one.issue === key &&
    typeof one.slot === 'string' &&
    (one.since === undefined || Number.isFinite(one.since)) &&
    (one.pr === undefined ||
      (typeof one.pr?.number === 'string' &&
        (one.pr.head === null || typeof one.pr.head === 'string')))
  );
};

export function readBook(
  paths: Paths,
  out: (line: string) => void = console.warn,
): Book {
  const book: Book = {
    sent: Object.create(null) as Book['sent'],
    pending: Object.create(null) as Book['pending'],
  };
  try {
    if (!existsSync(file(paths))) return book;
    const parsed = JSON.parse(readFileSync(file(paths), 'utf8')) as {
      sent?: Record<string, unknown>;
      pending?: Record<string, unknown>;
    };
    for (const [key, value] of Object.entries(parsed?.sent ?? {}))
      if (ISSUE.test(key) && Number.isSafeInteger(value))
        book.sent[key] = value as number;
      else out('Skipped damaged delivery receipt in lead-notes.json.');
    for (const [key, value] of Object.entries(parsed?.pending ?? {}))
      if (validContext(key, value) || validExitNotice(key, value))
        book.pending[key] = value;
      else out('Skipped damaged pending entry in lead-notes.json.');
  } catch {
    // An unreadable book starts empty: a repeated notice is better than none.
  }
  return book;
}

function saveBook(paths: Paths, book: Book) {
  const temp = `${file(paths)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(book, null, 2) + '\n', { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file(paths));
}

export interface NoticeContext {
  slot: string;
  issue: string;
  /** The builder's pull request, when the fold knows one. */
  pr?: { number: string; head: string | null };
  /** The builder session's start, in ms: older comments are not its notes. */
  since?: number;
  /** The lead already holds the issue itself, so a handoff needs no notice. */
  accepted?: boolean;
}

export function leadNoteNotice(
  note: LeadNote,
  { slot, issue, pr }: NoticeContext,
  tracker: number | null = TASK_PROJECT.verificationIssue,
) {
  const where = pr
    ? ` (PR #${pr.number}${pr.head ? ` at ${pr.head.slice(0, 9)}` : ''})`
    : '';
  const link = note.url ? ` Comment: ${note.url}` : '';
  return note.kind === 'measurement'
    ? `MEASUREMENT: ${slot} finished issue #${issue}${where} with a measurement left. Copy its "Measurement for the lead" comment into the verification tracker #${tracker}: ${note.detail}.${link} No desk hold is needed.`
    : `BLOCKED: ${slot} handed issue #${issue}${where} to the lead. Next step: ${note.detail}.${link} Accept it with crewmill-task blocked issue:${issue} "<reason>", or release it.`;
}

export interface NoteDeps {
  run: Runner;
  paths: Paths;
  roster: Roster;
  out: (line: string) => void;
  /** The verification tracker; the project's setting when absent. */
  tracker?: number | null;
  /** Whether builders self-post measurements to the tracker; NOTICE_SETTINGS.measurementSelfPost when absent. */
  measurementSelfPost?: boolean;
}

const trackerOf = (deps: { tracker?: number | null }) =>
  deps.tracker === undefined ? TASK_PROJECT.verificationIssue : deps.tracker;

const includeMeasurements = (deps: { measurementSelfPost?: boolean }) =>
  !(deps.measurementSelfPost === undefined
    ? NOTICE_SETTINGS.measurementSelfPost
    : deps.measurementSelfPost);

/** The kinds worth telling: measurements only when self-post is off and a tracker exists, handoffs unless held. */
const kindsFor = (
  tracker: number | null,
  accepted?: boolean,
  measurements = false,
) =>
  [
    ...(accepted ? [] : (['handoff'] as const)),
    ...(tracker && measurements ? (['measurement'] as const) : []),
  ] as LeadNoteKind[];

/**
 * Tell the lead once about the builder's latest handoff or measurement on the
 * issue. A read or send that fails is kept in the book for `retryLeadNotes`, so
 * a desk outage never holds the builder's slot. True when nothing is left to tell.
 */
export function tellLeadNote(deps: NoteDeps, context: NoticeContext): boolean {
  const tracker = trackerOf(deps);
  const book = readBook(deps.paths);
  const settle = (ok: boolean, changed: boolean) => {
    if (ok) {
      if (book.pending[context.issue]) {
        delete book.pending[context.issue];
        changed = true;
      }
    } else {
      book.pending[context.issue] = context;
      changed = true;
    }
    if (changed) saveBook(deps.paths, book);
    return ok;
  };
  let note: LeadNote | null;
  try {
    const store = taskStore(deps.run);
    const fresh = store.get(context.issue);
    if (!fresh) return settle(false, false);
    note = latestLeadNote(
      deps.run,
      context.issue,
      fresh.commentCount,
      {
        kinds: kindsFor(tracker, context.accepted, includeMeasurements(deps)),
        since: context.since,
      },
      store,
    );
  } catch {
    return settle(false, false);
  }
  if (!note || note.id <= (book.sent[context.issue] ?? 0))
    return settle(true, false);
  const sent = sendToRole(
    { run: deps.run, roster: deps.roster, env: process.env, out: deps.out },
    TASK_PROJECT.desk,
    leadNoteNotice(note, context, tracker),
  );
  if (sent.code !== 0) return settle(false, false);
  book.sent[context.issue] = note.id;
  return settle(true, true);
}

/** Try the notices that did not go out on an earlier tick. */
export function retryLeadNotes(
  deps:
    | NoteDeps
    | {
        paths: Paths;
        out?: NoteDeps['out'];
        /** Return only notices delivered or retired in this pass. */
        provider: (notices: ExitNotice[]) => ExitNotice[];
      },
) {
  const book = readBook(deps.paths, deps.out);
  if ('provider' in deps) {
    const notices = Object.values(book.pending).filter(
      (context): context is ExitNotice => 'kind' in context,
    );
    if (!notices.length) return;
    const settled = deps.provider(notices);
    if (settled.length) {
      for (const notice of settled) delete book.pending[noticeKey(notice)];
      saveBook(deps.paths, book);
    }
    return;
  }
  for (const context of Object.values(book.pending))
    if ('issue' in context) tellLeadNote(deps, context);
}

/** Save before sending, including when the desk cannot be reached this tick. */
export function queueLeadNote(
  paths: Paths,
  context: NoticeContext | ExitNotice,
  out?: (line: string) => void,
) {
  const book = readBook(paths, out);
  const key = noticeKey(context);
  if ('kind' in context) {
    const notices = Object.entries(book.pending).filter(
      (pair): pair is [string, ExitNotice] => 'kind' in pair[1],
    );
    const prior = book.pending[key];
    if (prior && 'kind' in prior && context.agents.length > 1) {
      // A review dispatch can fill the same minute after a builder pass.
      context = {
        ...context,
        agents: [...new Set([...prior.agents, ...context.agents])],
      };
    }
    if (!prior && notices.length >= 64) {
      const [oldest] = notices.sort((a, b) => a[1].at - b[1].at)[0]!;
      delete book.pending[oldest];
      out?.('Dropped oldest pending provider notice at capacity: ' + oldest);
    }
  }
  book.pending[key] = context;
  saveBook(paths, book);
}

/**
 * The note the builder left on the issue that the lead has not heard about.
 * `failed` says the issue or its comments could not be read: nothing is known.
 */
export function unsentLeadNote(
  deps: Pick<NoteDeps, 'run' | 'paths' | 'tracker' | 'measurementSelfPost'>,
  context: NoticeContext,
): { note: LeadNote | null; failed: boolean } {
  try {
    const store = taskStore(deps.run);
    const fresh = store.get(context.issue);
    if (!fresh) return { note: null, failed: true };
    const note = latestLeadNote(
      deps.run,
      context.issue,
      fresh.commentCount,
      {
        kinds: kindsFor(
          trackerOf(deps),
          context.accepted,
          includeMeasurements(deps),
        ),
        since: context.since,
      },
      store,
    );
    const sent = readBook(deps.paths).sent[context.issue] ?? 0;
    return { note: note && note.id > sent ? note : null, failed: false };
  } catch {
    return { note: null, failed: true };
  }
}

/** Record that a message already told the lead about this comment. */
export function markLeadNoteSent(paths: Paths, issue: string, note: LeadNote) {
  const book = readBook(paths);
  book.sent[issue] = Math.max(note.id, book.sent[issue] ?? 0);
  delete book.pending[issue];
  saveBook(paths, book);
}

/** What the note says, in words that fit the end of a notice. */
export function leadNoteSentence(note: LeadNote) {
  const what =
    note.kind === 'measurement'
      ? 'a measurement for the lead'
      : 'a handoff to the lead';
  return `It had left ${what}: ${note.detail}.${note.url ? ` Comment: ${note.url}` : ''}`;
}

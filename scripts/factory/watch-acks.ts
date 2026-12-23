// `crewmill ack <kind>`: the lead acknowledges a kind
// of repeated alert until a time, and the watch then records its lines as
// delivered without sending them. The hardware battery keeps its own
// acknowledgement (the project's hardware hook), by host.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureRoot, type Paths } from './log.ts';
import { ROUTES } from './watch-notify.ts';

/** An acknowledgement ends by this much after it is given, at the latest. */
export const ACK_MAX_DAYS = 7;
const DAY_MS = 24 * 3_600_000;

export interface Ack {
  until: string;
  note: string;
  at: string;
}

type Acks = Record<string, Ack>;

const ackFile = (root: string) => join(root, 'watch-acks.json');

/**
 * The kinds the lead may acknowledge: repeated reminders of a state it already
 * knows about. Each is sent again after its interval, so the line comes back
 * when the acknowledgement ends. A security, outage or once-only alert (merge
 * bypass, release CI, a revert, smoke or health red, an agent or collector
 * failure) is never on this list: an acknowledgement records a line as sent,
 * and any session can run the command.
 */
export const ACKABLE = [
  'actions-budget',
  'main-green-overdue',
  'main-push-red',
  'staging-push-red',
] as const;

export const ackable = (kind: string) =>
  (ACKABLE as readonly string[]).includes(kind);

function readAll(root: string): Acks {
  try {
    const value: unknown = JSON.parse(readFileSync(ackFile(root), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value as Record<string, Partial<Ack>>).filter(
        ([kind, ack]) =>
          ackable(kind) &&
          typeof ack?.until === 'string' &&
          Number.isFinite(Date.parse(ack.until)) &&
          typeof ack.note === 'string' &&
          typeof ack.at === 'string',
      ),
    ) as Acks;
  } catch {
    return {};
  }
}

function save(root: string, acks: Acks) {
  const file = ackFile(root);
  writeFileSync(file + '.new', JSON.stringify(acks, null, 2), { mode: 0o600 });
  renameSync(file + '.new', file);
}

/** The acknowledgements still in force. */
export function activeAcks(root: string, now: Date): Acks {
  return Object.fromEntries(
    Object.entries(readAll(root)).filter(
      ([, ack]) => Date.parse(ack.until) > now.getTime(),
    ),
  );
}

/** Whether a kind's lines are acknowledged now. */
export const acknowledged = (root: string, now: Date) => {
  const acks = activeAcks(root, now);
  return (kind: string) => Object.hasOwn(acks, kind);
};

/**
 * The acknowledgements for `crewmill status`, without their notes: a note is
 * free text from whichever session ran the command, and status reaches the
 * lead's daily summary. `ack list` shows the notes.
 */
export const ackLines = (root: string, now: Date) =>
  Object.entries(activeAcks(root, now)).map(
    ([kind, ack]) => `${kind} until ${ack.until} (given ${ack.at})`,
  );

const USAGE =
  'usage: crewmill ack <kind> --until <utc> "<note>" | list | clear <kind>';

const refusal = (kind: string) => ({
  code: 2,
  out: `${kind} cannot be acknowledged; the kinds that can: ${ACKABLE.join(', ')}.\n`,
});

/**
 * `ack <kind> --until <utc> "<note>"`, `ack list` (this file's part) or
 * `ack clear <kind>`. Null when the arguments are the hardware hook's.
 */
export function ackCommand(
  paths: Paths,
  now: Date,
  args: readonly string[],
): { code: number; out: string } | null {
  const [first, ...rest] = args;
  if (first === 'list') {
    const lines = Object.entries(activeAcks(paths.root, now)).map(
      ([kind, ack]) =>
        `${kind} until ${ack.until} (given ${ack.at}): ${ack.note}`,
    );
    return { code: 0, out: lines.length ? lines.join('\n') + '\n' : '' };
  }
  if (first === 'clear') {
    const kind = rest[0];
    if (!kind || !Object.hasOwn(ROUTES, kind) || kind.startsWith('hw-'))
      return null;
    if (!ackable(kind)) return refusal(kind);
    ensureRoot(paths);
    const acks = readAll(paths.root);
    const had = Object.hasOwn(acks, kind);
    delete acks[kind];
    save(paths.root, acks);
    return { code: 0, out: had ? `cleared: ${kind}\n` : `none: ${kind}\n` };
  }
  if (!first || !Object.hasOwn(ROUTES, first) || first.startsWith('hw-'))
    return null;
  if (!ackable(first)) return refusal(first);
  const at = rest.indexOf('--until');
  const until = at >= 0 ? rest[at + 1] : undefined;
  const note = rest.filter((_, index) => index !== at && index !== at + 1);
  const time = Date.parse(until ?? '');
  if (
    at < 0 ||
    !until ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/.test(until) ||
    note.length !== 1 ||
    !note[0]!.trim() ||
    /[\r\n]/.test(note[0]!) ||
    note[0]!.length > 200
  )
    return { code: 2, out: USAGE + '\n' };
  if (time <= now.getTime() || time - now.getTime() > ACK_MAX_DAYS * DAY_MS)
    return {
      code: 2,
      out: `--until must be in the future and at most ${ACK_MAX_DAYS} days away.\n`,
    };
  ensureRoot(paths);
  const acks = readAll(paths.root);
  acks[first] = {
    until: new Date(time).toISOString(),
    note: note[0]!.trim(),
    at: now.toISOString(),
  };
  save(paths.root, acks);
  return {
    code: 0,
    out: `acknowledged: ${first} until ${acks[first].until}\n`,
  };
}

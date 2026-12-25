// The lead-message ledger: one line for each message the factory delivers to
// the lead's session, so a week of them can be counted (issue 3: lead messages
// should fall to the mover's `pr-stalled` lines and judgment items). It keeps
// no text: when, by which path, and the kinds the message carried.
//
// Two paths deliver nearly every message to the lead: the watch routes (a
// `WATCH:` message of up to eight lines, each of a route kind) and
// `sendToRole` (`crewmill send lead`, from a session or a factory pass), kept
// by its first word (`DECISION:`, `BLOCKED:`, ...).
//
// Each month has its own file (`lead-messages-2026-12.jsonl`), appended to
// with one short write a line, so concurrent senders need no lock and nothing
// is ever rewritten; a reader takes the months its window spans.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type LeadVia = 'watch' | 'send';

export interface LeadMessage {
  at: string;
  via: LeadVia;
  /** The route kinds of a watch message's lines, or a sent message's first word. */
  kinds: string[];
}

/** At most this many kinds are kept for one message (a watch message has at most eight lines). */
const KINDS_KEPT = 8;
const KIND = /^[a-z][a-z0-9-]{0,40}$/;
/** The first words a message to the lead is classed by; any other is `other`. */
const WORDS = [
  'DECISION',
  'BLOCKED',
  'INCIDENT',
  'OWNER',
  'ESCALATE',
  'WATCH',
  'ACTION',
  'READY',
  'RECYCLE-OK',
  'GOAL',
] as const;

const ledgerFile = (root: string, at: Date) =>
  join(root, `lead-messages-${at.toISOString().slice(0, 7)}.jsonl`);

/** How a message sent with `crewmill send` is counted: its first word, else `other`. */
export function sentKind(message: string): string {
  // A desk tag (`[project] `) comes before the message's own first word.
  const first = message
    .replace(/^\[[^\]\n]{1,80}\]\s+/, '')
    .split(/[\s:]/, 1)[0]!;
  const word = WORDS.find((one) => one === first);
  return word ? word.toLowerCase() : 'other';
}

/**
 * Add one delivered message to the ledger. A failure to write is reported
 * through `out` and never stops the message: the ledger only counts.
 */
export function recordLeadMessage(
  root: string,
  via: LeadVia,
  kinds: readonly string[],
  now: Date,
  out?: (line: string) => void,
) {
  const entry: LeadMessage = {
    at: now.toISOString(),
    via,
    kinds: kinds.filter((kind) => KIND.test(kind)).slice(0, KINDS_KEPT),
  };
  try {
    appendFileSync(ledgerFile(root, now), JSON.stringify(entry) + '\n', {
      mode: 0o600,
    });
  } catch (error) {
    out?.(
      `lead-messages: could not record a message to the lead: ${String(error).split('\n')[0]!.slice(0, 160)}`,
    );
  }
}

/** The months from `from` to `to`, as their ledger files. */
function months(root: string, from: Date, to: Date): string[] {
  const files: string[] = [];
  const at = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (at.getTime() <= to.getTime()) {
    files.push(ledgerFile(root, at));
    at.setUTCMonth(at.getUTCMonth() + 1);
  }
  return files;
}

/** The ledger's messages from `from` (inclusive) to `to` (exclusive); a damaged line is skipped. */
export function readLeadMessages(
  root: string,
  from: Date,
  to: Date,
): LeadMessage[] {
  const found: LeadMessage[] = [];
  for (const file of months(root, from, to)) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const { at, via, kinds } = (entry ?? {}) as Record<string, unknown>;
      const time = typeof at === 'string' ? Date.parse(at) : NaN;
      if (
        !Number.isFinite(time) ||
        time < from.getTime() ||
        time >= to.getTime() ||
        (via !== 'watch' && via !== 'send') ||
        !Array.isArray(kinds) ||
        !kinds.every((kind) => typeof kind === 'string' && KIND.test(kind))
      )
        continue;
      found.push({ at: at as string, via, kinds: kinds as string[] });
    }
  }
  return found.sort((a, b) => a.at.localeCompare(b.at));
}

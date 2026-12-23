import type { SubjectState } from './fold.ts';
import { parseWriter, type FactoryEvent } from './schema.ts';
import { sendToRole, type SendDeps } from './send.ts';

/** The desk receives identifiers only for passkey answers (G6 V4). */
export function formatLeadNotice(
  ask: string,
  answerKind: 'choice' | 'text' | 'ack',
  answer: string,
): string {
  if (answerKind === 'choice')
    return answer === 'other'
      ? `OWNER ANSWER: ask:${ask} option:other (read with crewmill-task show ask:${ask})`
      : `OWNER ANSWER: ask:${ask} option:${answer}`;
  if (answerKind === 'ack') return `OWNER ANSWER: ask:${ask} ack`;
  return `OWNER ANSWER: ask:${ask} answered (read with crewmill-task show ask:${ask})`;
}

/** Call only after the authoritative resolve has been appended. */
export function notifyDecision(
  deps: SendDeps,
  ask: SubjectState,
  event: FactoryEvent,
) {
  const raw = event.fields?.answer;
  if (ask.fields.for !== 'owner' || typeof raw !== 'string') return;
  const kind = ask.fields.answer_kind;
  const answer = kind === 'text' ? raw : raw.trim();
  const rawText = event.fields?.answer_text;
  const answerText =
    typeof rawText === 'string' && rawText.trim() ? rawText.trim() : undefined;
  const askedBy = String(ask.fields.asked_by ?? '');
  const writer = parseWriter(askedBy);
  const from =
    typeof writer !== 'string' && writer.type === 'agent' ? writer : null;
  const passkey = event.by.startsWith('owner:');
  const source = passkey
    ? 'OWNER ANSWER'
    : 'OWNER ANSWER (relayed, unverified)';
  // Treat the answer and optional note as data. JSON quoting retains the full
  // text without giving an embedded line the appearance of another notice.
  const notice = `${source}: ${event.subject} ${JSON.stringify({
    answer,
    ...(answerText ? { text: answerText } : {}),
    ...(event.note ? { note: event.note } : {}),
  })}`;
  const leadNotice = passkey
    ? formatLeadNotice(
        ask.id,
        kind === 'choice' || kind === 'ack' ? kind : 'text',
        answer,
      )
    : `${source}: ${event.subject} recorded`;
  if (from && from.role !== 'lead') {
    sendToRole(deps, from.role, notice, askedBy.split(':')[1]);
  }
  sendToRole(deps, 'lead', leadNotice);
}

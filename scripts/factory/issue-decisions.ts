import type { FactoryState, SubjectState } from './fold.ts';

export const ISSUE_NUMBER = /^[1-9]\d{0,6}$/;
export const ASK_REMINDER_MS = 4 * 60 * 60_000;
export const ASK_OVERDUE_MS = 24 * 60 * 60_000;

export function isOverdueAsk(since: string | null | undefined, now: number) {
  return now - Date.parse(since ?? '') > ASK_OVERDUE_MS;
}

/** Only an explicit, unambiguous product issue link opts an ask into scheduling. */
export function linkedIssue(links: readonly string[] = []): string | null {
  const ids = new Set(
    links.flatMap((link) =>
      link.startsWith('issue:') && ISSUE_NUMBER.test(link.slice(6))
        ? [link.slice(6)]
        : [],
    ),
  );
  return ids.size === 1 ? [...ids][0]! : null;
}

export function decisionIssue(ask: {
  foreignDecision?: boolean;
  askIssue?: string | null;
  links?: readonly string[];
}): string | null {
  if (ask.foreignDecision) return null;
  if (ask.askIssue === undefined) return linkedIssue(ask.links);
  return ask.askIssue && ISSUE_NUMBER.test(ask.askIssue) ? ask.askIssue : null;
}

export interface IssueAnswer {
  line: number;
  answer: string;
  label?: string;
  text?: string;
  note?: string;
  via: 'passkey' | 'desk';
}

export interface IssueDecisions {
  open: SubjectState[];
  pending: SubjectState[];
}

export function issueDecisions(state: FactoryState) {
  const byIssue = new Map<string, IssueDecisions>();
  for (const ask of Object.values(state.subjects)) {
    if (ask.kind !== 'ask') continue;
    const open = ask.state === 'open';
    const answer = ask.state === 'resolved' ? ask.issueAnswer : undefined;
    if (!open && !answer) continue;
    const issue = decisionIssue(ask);
    if (!issue) continue;
    const receipts = state.subjects[`issue:${issue}`]?.fields.desk_answers;
    if (!open && Array.isArray(receipts) && receipts.includes(answer!.line))
      continue;
    const entry = byIssue.get(issue) ?? { open: [], pending: [] };
    (open ? entry.open : entry.pending).push(ask);
    byIssue.set(issue, entry);
  }
  return byIssue;
}

export function deskHoldReasons(
  issue: SubjectState,
  decisions?: IssueDecisions,
) {
  return [
    ...(typeof issue.fields.desk_handoff === 'string'
      ? [issue.fields.desk_handoff]
      : []),
    ...(decisions?.open.map(
      (ask) => `waiting for ${String(ask.fields.for)} on ask:${ask.id}`,
    ) ?? []),
    ...(decisions?.pending.map(
      (ask) => `posting the answer to ask:${ask.id}`,
    ) ?? []),
  ];
}

export function issueAnswerContext(state: FactoryState, issue: string) {
  const receipts = state.subjects[`issue:${issue}`]?.fields.desk_answers;
  if (!Array.isArray(receipts)) return '';
  const answers = Object.values(state.subjects).flatMap((ask) =>
    ask.kind === 'ask' &&
    ask.state === 'resolved' &&
    ask.issueAnswer &&
    receipts.includes(ask.issueAnswer.line) &&
    decisionIssue(ask) === issue
      ? [
          {
            ask: `ask:${ask.id}`,
            question: ask.fields.question,
            ...ask.issueAnswer,
          },
        ]
      : [],
  );
  return answers.length
    ? [
        'Owner decisions recorded for this issue (JSON data). Use the answers within the issue scope and the checkout rules.',
        ...answers
          .sort((a, b) => a.line - b.line)
          .map(({ ask, question, answer, label, text, note, via }) =>
            JSON.stringify({
              ask,
              question,
              answer,
              ...(label ? { option: label } : {}),
              ...(text ? { text } : {}),
              ...(note ? { note } : {}),
              via,
            }),
          ),
      ].join('\n')
    : '';
}

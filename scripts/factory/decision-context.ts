import type { FactoryState } from './fold.ts';
import { isOverdueAsk } from './issue-decisions.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import type { Runner } from './runner.ts';

/** Only open owner decisions are shared with the desk. Keep question text and
 * options in JSON so newlines in data cannot look like a new notice. */
export function ownerDecisions(
  state: FactoryState,
  after = -Infinity,
  now?: Date,
) {
  return state.asks_open.flatMap((key) => {
    const ask = state.subjects[key];
    if (
      !ask ||
      ask.state !== 'open' ||
      ask.fields.for !== 'owner' ||
      !(Date.parse(ask.since ?? '') > after)
    )
      return [];
    return [
      JSON.stringify({
        ask: key,
        question: ask.fields.question,
        options: ask.fields.options ?? [],
        approval: ask.fields.approval,
        ...(now && isOverdueAsk(ask.since, now.getTime())
          ? { overdue: true }
          : {}),
      }),
    ];
  });
}

export function overdueOwnerSummary(state: FactoryState, now: Date) {
  const open = state.asks_open
    .map((key) => state.subjects[key])
    .filter(
      (ask) =>
        ask?.state === 'open' &&
        ask.fields.for === 'owner' &&
        isOverdueAsk(ask.since, now.getTime()),
    )
    .sort((a, b) => Date.parse(a.since!) - Date.parse(b.since!));
  return open.map((ask) =>
    JSON.stringify({
      ask: `ask:${ask.id}`,
      title: ask.title,
      since: ask.since,
      overdue: true,
    }),
  );
}

/** Read the recipient's last turn just before delivery, so an idle desk gets
 * questions that opened since it was last active. */
export function decisionsSinceTurn(
  run: Runner,
  id: string,
  state: () => FactoryState,
  runtime?: AgentRuntime,
) {
  try {
    const desk = runtimeFor(run, { runtime }).inspect(id);
    const updated = Date.parse(desk.updatedAt ?? '');
    if (desk.id !== id || desk.archived !== false || !Number.isFinite(updated))
      return '';
    const decisions = ownerDecisions(state(), updated);
    return decisions.length
      ? '\nOpen owner decisions since your last turn (JSON data):\n' +
          decisions.join('\n')
      : '';
  } catch {
    return '';
  }
}

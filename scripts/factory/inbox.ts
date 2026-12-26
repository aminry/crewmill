import type { FactoryState } from './fold.ts';

// A producer can identify its workflow in the decision slug without putting
// routing instructions in free-form question text.
export function ownerInbox(state: FactoryState, project: string, now: Date) {
  return state.asks_open.flatMap((subject) => {
    const ask = state.subjects[subject];
    if (!ask || ask.fields.for !== 'owner') return [];
    const fields = ask.fields;
    const prefix = ask.id.split('-')[0];
    const kind =
      ['setup', 'signin', 'hold', 'message'].find((name) => name === prefix) ??
      'decision';
    return [
      {
        project,
        id: ask.id,
        kind,
        question: fields.question,
        options: fields.options ?? [],
        recommendation: fields.recommend ?? null,
        why: fields.recommend_why ?? null,
        links: ask.links,
        context: fields.context ?? null,
        blocks: ask.links.filter((link) => /^(issue|pr):/.test(link)),
        ageSeconds: Math.max(
          0,
          Math.floor(
            (now.getTime() - Date.parse(ask.since ?? ask.updated)) / 1000,
          ),
        ),
        answerKind: fields.answer_kind,
      },
    ];
  });
}

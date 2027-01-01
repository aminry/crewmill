import { emptyState, foldLines, type SubjectState } from './fold.ts';
import type { Paths } from './log.ts';
import { loadOwnerKeysFromGit } from './passkey.ts';
import { PRODUCT_REPO } from './project.ts';
import type { AskOption } from './schema.ts';
import {
  allowsLegacyOwnerProof,
  loadRevocationTail,
  deskProjectFor,
} from './state.ts';

function ruling(ask: SubjectState, line: number) {
  const fields = ask.fields;
  const options = (fields.options ?? []) as AskOption[];
  const label = options.find((option) => option.id === fields.answer)?.label;
  return {
    line,
    date: String(fields.answered_at),
    reference: 'ask:' + ask.id,
    by: fields.answered_by,
    via:
      fields.answered_via ??
      (fields.answered_by === 'lead:00000000' ? 'owner-shell' : 'direct'),
    question: String(fields.question),
    answer: String(fields.answer),
    label,
    text: fields.answer_text,
  };
}

export function searchDecisions(paths: Paths, words: string[]) {
  const project = deskProjectFor(paths);
  if (
    project &&
    (!project.enabled ||
      project.repo.toLowerCase() !== PRODUCT_REPO.toLowerCase())
  )
    throw new Error(
      'Search requires one enabled project with a matching repository.',
    );
  // Replay from the beginning so a snapshot cannot hide an opening or its cut.
  // Use only the registry already installed locally, including its checkpoints.
  const registry = loadOwnerKeysFromGit({ skipFetch: true });
  const { tail, ownerRevocations } = loadRevocationTail(
    paths,
    0,
    registry.revoked ?? [],
  );
  const state = emptyState();
  const answers: ReturnType<typeof ruling>[] = [];
  foldLines(
    state,
    tail.lines.map((row) => row.text),
    {
      ownerKeys: registry.keys,
      ownerProject: project?.id ?? '',
      ownerRevocations,
      allowLegacyOwnerProof: allowsLegacyOwnerProof(paths),
      onResolution(ask, line) {
        if (!ask.foreignDecision) answers.push(ruling(ask, line));
      },
    },
  );
  if (
    state.boundary &&
    state.boundary.slug.toLowerCase() !== PRODUCT_REPO.toLowerCase()
  )
    throw new Error('Desk repository does not match the selected project.');

  return answers
    .filter((row) => {
      const content = [row.question, row.answer, row.label, row.text]
        .join(' ')
        .toLowerCase();
      return words.every((word) => content.includes(word));
    })
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || b.line - a.line)
    .slice(0, 10)
    .map((row) => {
      const ask = state.subjects[row.reference]!;
      const status =
        ask.state === 'resolved' && ask.fields.answered_at === row.date
          ? 'active'
          : ask.state === 'withdrawn' || ask.state === 'open'
            ? 'inactive'
            : 'unknown';
      return { ...row, status };
    });
}

import { readFileSync } from 'node:fs';
import { BUILDER_SEATS } from './builders.ts';
import { heldByLabel } from './claims.ts';
import {
  ownerSessions,
  readOwnerMarkers,
  readOwnerPull,
  withOwnerMarkers,
  writeOwnerBody,
} from './pr-owner-markers.ts';
import { readRoster } from './product.ts';
import { TASK_PROJECT } from './project.ts';
import { UUID } from './review-request.ts';
import type { Runner } from './runner.ts';
import { rosterPath } from './seat-state.ts';

interface Options {
  run: Runner;
  root: string;
  role: string;
  session: string;
  repo: string;
  bodyFile: string;
  out: (message: string) => void;
  err: (message: string) => void;
}

type Action =
  | { kind: 'open'; head: string; base: string; title: string }
  | { kind: 'edit'; number: string };

export function builderPull(options: Options, action: Action): number {
  const { run, root, role, session, repo } = options;
  const refuse = (reason: string) => {
    options.err(`refused: ${reason}`);
    return 1;
  };
  const seat = BUILDER_SEATS.find((one) => one.role === role);
  if (
    !seat ||
    !UUID.test(session) ||
    readRoster(rosterPath(root))?.[seat.key] !== session
  )
    return refuse(
      'PR changes require the current roster session for the builder role',
    );
  const actor = ownerSessions(run)?.find(({ id }) => id === session);
  if (
    !actor ||
    actor.archivedAt !== null ||
    actor.status === 'closed' ||
    actor.labels?.team !== TASK_PROJECT.team ||
    actor.labels.role !== role ||
    'paseo.parent-agent-id' in actor.labels
  )
    return refuse('PR changes require a live top-level Paseo builder session');

  let source: string;
  try {
    source = readFileSync(options.bodyFile, 'utf8');
  } catch {
    return refuse('could not read the PR description file');
  }
  if (!source.trim()) return refuse('the PR description file is empty');
  const { owner, role: markedRole, malformed } = readOwnerMarkers(source);
  if (
    malformed ||
    (owner && owner !== session) ||
    (markedRole && markedRole !== role)
  )
    return refuse(
      `use owner ${session} and role ${role}, or omit both markers to stamp this Paseo session automatically`,
    );
  const body = withOwnerMarkers(source, session, role);
  const stamped = readOwnerMarkers(body);
  if (stamped.malformed || stamped.owner !== session || stamped.role !== role)
    return refuse(
      'could not stamp the description in the project marker format',
    );

  const path = `repos/${repo}/pulls`;
  if (action.kind === 'open') {
    const { head, base, title } = action;
    const reply = run('gh', ['api', '--method', 'POST', path, '--input', '-'], {
      timeoutMs: 15_000,
      input: JSON.stringify({ head, base, title, body, draft: true }),
    });
    let opened: { number?: number } | undefined;
    if (reply.code === 0) {
      try {
        opened = JSON.parse(reply.stdout);
      } catch {
        // A successful response should include the new PR number.
      }
    }
    const number = opened?.number;
    if (!number || !Number.isSafeInteger(number) || number < 1)
      return refuse(
        'GitHub did not confirm the draft PR. Check for an existing PR on this branch before retrying.',
      );
    options.out(`https://github.com/${repo}/pull/${number}`);
    return 0;
  }

  const url = `${path}/${action.number}`;
  const latest = readOwnerPull(run, url);
  const current = readOwnerMarkers(latest?.body ?? '');
  const owned = (pull: typeof latest) =>
    pull?.number === Number(action.number) &&
    pull.state === 'open' &&
    pull.head?.repo?.full_name === repo &&
    Array.isArray(pull.labels) &&
    !heldByLabel(pull.labels);
  if (
    !owned(latest) ||
    current.malformed ||
    current.owner !== session ||
    (current.role && current.role !== role)
  )
    return refuse(
      'the PR is not open builder work owned by this exact session, or it is queued or held',
    );
  if (latest?.body !== body) {
    const updated = writeOwnerBody(run, url, body);
    if (!owned(updated) || updated?.body !== body)
      return refuse('GitHub did not confirm the updated description');
  }
  options.out(`https://github.com/${repo}/pull/${action.number}`);
  return 0;
}

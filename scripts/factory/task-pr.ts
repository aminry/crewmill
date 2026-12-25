import { readFileSync } from 'node:fs';
import { BUILDER_SEATS } from './builders.ts';
import type { Paths } from './log.ts';
import {
  ownerSessions,
  readOwnerMarkers,
  readOwnerPull,
  withOwnerMarkers,
  writeOwnerBody,
} from './pr-owner-markers.ts';
import { readRoster } from './product.ts';
import { namesTeam, PRODUCT, TASK_PROJECT } from './project.ts';
import { refsOf } from './collectors/github.ts';
import { namesIssue } from './claims.ts';
import { UUID } from './review-request.ts';
import type { Runner } from './runner.ts';
import { rosterPath } from './seat-state.ts';
import { current, recordBatch } from './state.ts';
import { isHeldPull } from './task-idle.ts';
import { hasParent } from './session-caps.ts';

interface Options {
  run: Runner;
  paths: Paths;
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
  const { run, paths, role, session, repo } = options;
  const refuse = (reason: string) => {
    options.err(`refused: ${reason}`);
    return 1;
  };
  const seat = BUILDER_SEATS.find((one) => one.role === role);
  if (
    !seat ||
    !UUID.test(session) ||
    readRoster(rosterPath(paths.root))?.[seat.key] !== session
  )
    return refuse(
      'PR changes require the current roster session for the builder role',
    );
  const sessions = ownerSessions(run);
  // The actor must be live, so the live listing settles it.
  const actor = sessions.live()?.find(({ id }) => id === session);
  if (
    !actor ||
    actor.archivedAt !== null ||
    actor.status === 'closed' ||
    actor.labels?.team !== TASK_PROJECT.team ||
    actor.labels.role !== role ||
    hasParent(actor.labels)
  )
    return refuse('PR changes require a live top-level Paseo builder session');

  let source: string;
  try {
    source = readFileSync(options.bodyFile, 'utf8');
  } catch {
    return refuse('could not read the PR description file');
  }
  if (!source.trim()) return refuse('the PR description file is empty');
  const project = TASK_PROJECT.team;
  const {
    owner,
    role: markedRole,
    project: markedProject,
    malformed,
  } = readOwnerMarkers(source);
  // Only opening with another owner's marker needs telling an archived
  // session from an unfamiliar id, the one case that reads the archive.
  const previous =
    action.kind === 'open' && owner && owner !== session
      ? sessions.find(owner)
      : undefined;
  // A retry clears an unreadable archive, so do not blame the markers.
  if (previous === null)
    return refuse('could not read the Paseo session archive; retry');
  const archivedSource =
    previous &&
    previous.archivedAt !== null &&
    previous.labels?.team === TASK_PROJECT.team &&
    previous.labels.role === role &&
    !hasParent(previous.labels);
  if (
    malformed ||
    (markedRole && !BUILDER_SEATS.some((one) => one.role === markedRole)) ||
    (markedProject && !namesTeam(markedProject, project)) ||
    (action.kind === 'open' &&
      ((owner && owner !== session && !archivedSource) ||
        (markedRole && markedRole !== role)))
  )
    return refuse(
      `use owner ${session}, role ${role} and project ${project}, or omit the markers to stamp this Paseo session automatically`,
    );
  const body = withOwnerMarkers(source, session, role, project);
  const stamped = readOwnerMarkers(body);
  if (
    stamped.malformed ||
    stamped.owner !== session ||
    stamped.role !== role ||
    !namesTeam(stamped.project, project)
  )
    return refuse(
      'could not stamp the description in the project marker format',
    );

  const path = `repos/${repo}/pulls`;
  if (action.kind === 'open') {
    const { head, base, title } = action;
    const other =
      repo === PRODUCT.repo ? otherOpenPull(options, body, head) : null;
    if (other) return refuse(other);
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
  const owned = (pull: ReturnType<typeof readOwnerPull>) =>
    pull?.number === Number(action.number) &&
    pull.state === 'open' &&
    pull.head?.repo?.full_name === repo &&
    Array.isArray(pull.labels) &&
    !isHeldPull(repo, pull.labels);
  // Adoption, recovery and description edits share the event lock. The live
  // PR authorizes the edit; cached source markers are only description text.
  const result = recordBatch(paths, () => {
    const latest = readOwnerPull(run, url);
    const current = readOwnerMarkers(latest?.body ?? '');
    if (
      readRoster(rosterPath(paths.root))?.[seat.key] !== session ||
      !owned(latest) ||
      current.malformed ||
      current.owner !== session ||
      (current.role && current.role !== role) ||
      (current.project && !namesTeam(current.project, project))
    )
      return {
        refuse:
          'the PR is not open builder work owned by this exact session, or it is queued or held',
      };
    return {
      drafts: [],
      beforeWrite: () => {
        if (latest?.body === body) return;
        const updated = writeOwnerBody(run, url, body);
        if (!owned(updated) || updated?.body !== body)
          return 'GitHub did not confirm the updated description';
      },
    };
  });
  if (!result.written) return refuse(result.reason);
  options.out(`https://github.com/${repo}/pull/${action.number}`);
  return 0;
}

/**
 * Why a product PR for these issues must not be opened, or null: an issue it
 * links already has an open PR of this project that another session owns, so
 * the builder adopts that one instead of opening a second (a seat moved to a
 * new session once opened a second PR beside its predecessor's, issue 505).
 * The factory's state finds the candidate; one fresh read confirms it is still
 * open and still another session's before refusing, and a failed read refuses.
 */
function otherOpenPull(
  options: Options,
  body: string,
  head: string,
): string | null {
  const issues = refsOf(body, head)
    .filter((ref) => ref.startsWith('issue:'))
    .map((ref) => ref.slice('issue:'.length));
  if (!issues.length) return null;
  const state = current(options.paths);
  for (const [key, subject] of Object.entries(state.subjects)) {
    if (
      !/^pr:[1-9]\d{0,6}$/.test(key) ||
      subject.kind !== 'pr' ||
      subject.state === 'landed' ||
      subject.state === 'closed' ||
      subject.fields.foreign_head === true ||
      subject.fields.branch === head
    )
      continue;
    const issue = issues.find((id) =>
      namesIssue(subject, id, state.subjects[`issue:${id}`]?.fields.plan_id),
    );
    if (!issue) continue;
    const owner =
      typeof subject.fields.owner === 'string' ? subject.fields.owner : null;
    if (owner === options.session) continue;
    const number = key.slice('pr:'.length);
    const adopt = `Run \`crewmill-task adopt pr:${number}\` to take it over, or ask the lead to hand it to you with \`--to\`, instead of opening a second pull request, or drop the link if this pull request is not that issue's work.`;
    const latest = readOwnerPull(
      options.run,
      `repos/${PRODUCT.repo}/pulls/${number}`,
    );
    if (!latest || latest.number !== Number(number))
      return `could not confirm whether pull request #${number}, open for issue #${issue}, is still open. ${adopt}`;
    if (latest.state !== 'open') continue;
    if (readOwnerMarkers(latest.body ?? '').owner === options.session) continue;
    return `issue #${issue} already has open pull request #${number}, owned by another session or by none. ${adopt}`;
  }
  return null;
}

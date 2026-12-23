import { syncAskBodies } from './ask-bodies.ts';
import type { Collector, Context, Observation } from './collect.ts';
import { readIssue } from './collectors/backlog.ts';
import {
  deskHoldReasons,
  ISSUE_NUMBER,
  issueDecisions,
} from './issue-decisions.ts';
import type { SubjectState } from './fold.ts';
import { PRODUCT, TASK_PROJECT } from './project.ts';
import { type Runner } from './runner.ts';
import { record } from './state.ts';
import { textProblem } from './schema.ts';

interface IssueComment {
  id: number;
  body: string;
  author_association: string;
  created_at?: string;
}

const endpoint = (issue: string) => `repos/${PRODUCT.repo}/issues/${issue}`;

function comments(run: Runner, path: string): IssueComment[] {
  const response = run('gh', ['api', path], { timeoutMs: 10_000 });
  if (response.code !== 0) throw new Error('issue comments unavailable');
  const parsed: unknown = JSON.parse(response.stdout);
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (comment: IssueComment) =>
        Number.isSafeInteger(comment?.id) &&
        typeof comment.body === 'string' &&
        typeof comment.author_association === 'string',
    )
  )
    throw new Error('invalid issue comments');
  return parsed;
}

/** Read one GitHub comment just before starting a candidate.
 * The REST count identifies the last page when there is one result per page.
 */
export function latestLeadHandoff(
  run: Runner,
  issue: string,
  count: number | undefined,
) {
  if (!count) return null;
  const listed = comments(
    run,
    `${endpoint(issue)}/comments?per_page=1&page=${count}`,
  );
  const last = listed[0];
  if (listed.length !== 1 || !last)
    throw new Error('the last issue comment changed');
  if (last.author_association !== 'OWNER') return null;
  const body = last.body.replace(/\r\n/g, '\n').trimStart();
  if (!Number.isFinite(Date.parse(last.created_at ?? '')))
    throw new Error('invalid issue comment time');
  const heading =
    /^#{1,6}[ \t]+Handoff to (?:the )?(?:release )?lead[ \t]*(?:\n|$)/i.test(
      body,
    );
  const lead =
    /^Lead: (accepted\b[^\n]*\bhandoff\b[^\n]*|blocked on\b[^\n]*)/i.exec(body);
  if (!heading && !lead) return null;
  const reason =
    /^Blocked reason:[ \t]*([^\n]+)/im.exec(body)?.[1]?.trim() ||
    lead?.[1]?.trim() ||
    'remaining work handed to the lead';
  return {
    id: last.id,
    at: last.created_at!,
    reason: textProblem('reason', reason)
      ? 'remaining work handed to the lead'
      : reason,
  };
}

export function rememberLeadHandoff(
  ctx: Pick<Context, 'paths' | 'now'>,
  issue: string,
  handoff: NonNullable<ReturnType<typeof latestLeadHandoff>>,
) {
  return record(
    ctx.paths,
    (state) => {
      const subject = state.subjects[`issue:${issue}`];
      return subject?.state === 'open' &&
        subject.fields.desk_handoff_comment !== handoff.id &&
        !(
          Date.parse(String(subject.fields.desk_handoff_cleared)) >=
          Date.parse(handoff.at)
        )
        ? {
            by: 'collector:desk-issues',
            op: 'set',
            subject: `issue:${issue}`,
            fields: {
              desk_handoff_comment: handoff.id,
              desk_handoff: subject.fields.desk_handoff ?? handoff.reason,
            },
          }
        : { skip: 'the handoff was already read or the issue is gone' };
    },
    { now: () => ctx.now },
  );
}

function answerComment(ask: SubjectState, prefix = 'factory') {
  const answer = ask.issueAnswer!;
  return [
    `Owner answer for \`ask:${ask.id}\` (${answer.via === 'passkey' ? 'verified by passkey' : 'relayed by the desk'}).`,
    '',
    `    ${JSON.stringify({ answer: answer.answer, ...(answer.label ? { option: answer.label } : {}), ...(answer.text ? { text: answer.text } : {}) })}`,
    '',
    `<!-- ${prefix}-desk-answer:${ask.id}:${answer.line} -->`,
  ].join('\n');
}

function postAnswer(run: Runner, issue: string, ask: SubjectState) {
  const path = `${endpoint(issue)}/comments`;
  const body = answerComment(ask);
  const previous = answerComment(ask, TASK_PROJECT.prefix);
  const since = encodeURIComponent(
    new Date(Date.parse(ask.since!) - 1_000).toISOString(),
  );
  // A restarted pass may be retrying after GitHub accepted the comment.
  for (let page = 1; page <= 3; page++) {
    const listed = comments(
      run,
      `${path}?since=${since}&per_page=100&page=${page}`,
    );
    if (
      listed.some(
        (comment) =>
          comment.author_association === 'OWNER' &&
          (comment.body === body || comment.body === previous),
      )
    )
      return true;
    if (listed.length < 100)
      return (
        run('gh', ['api', '--method', 'POST', path, '-f', `body=${body}`], {
          timeoutMs: 10_000,
        }).code === 0
      );
  }
  return false;
}

/** The collect lock serializes this projection with its next pass.
 * The ledger keeps an issue held through retries and after a process restart.
 */
export const deskIssues: Collector = {
  name: 'desk-issues',
  collect({ state, run, paths, now }) {
    const decisions = issueDecisions(state);
    const issues = new Set(decisions.keys());
    for (const subject of Object.values(state.subjects))
      if (
        subject.kind === 'issue' &&
        (subject.fields.desk_handoff || subject.fields.desk_label_owned)
      )
        issues.add(subject.id);
    const observations: Observation[] = [];
    const errors: string[] = [];
    for (const issue of issues) {
      if (!ISSUE_NUMBER.test(issue)) continue;
      const subject = state.subjects[`issue:${issue}`];
      const entry = decisions.get(issue);
      if (
        subject?.state === 'closed' &&
        !entry?.pending.length &&
        !subject.fields.desk_label_owned
      )
        continue;
      // The backlog checks GitHub's label every tick. A stable open hold
      // needs no issue request until an answer or a label change needs action,
      // once this pass has seen the label on the issue itself.
      if (
        subject?.fields.blocked_label &&
        (subject.fields.desk_label_seen || !subject.fields.desk_handoff) &&
        !entry?.pending.length &&
        (subject.fields.desk_handoff || entry?.open.length)
      )
        continue;
      const fresh = readIssue(run, issue);
      if (!fresh) {
        errors.push(`#${issue} read`);
        continue;
      }
      let owned = subject?.fields.desk_label_owned === true;
      const hasLabel = fresh.labels.some(
        (label) => label.name === PRODUCT.labels.blocked,
      );
      const fields: Record<string, unknown> = {};
      let allPosted = true;
      const receipts = Array.isArray(subject?.fields.desk_answers)
        ? [...subject.fields.desk_answers]
        : [];
      for (const ask of entry?.pending ?? []) {
        try {
          if (!postAnswer(run, issue, ask))
            throw new Error('answer not posted');
          receipts.push(ask.issueAnswer!.line);
        } catch {
          allPosted = false;
          errors.push(`#${issue} answer ${ask.id}`);
        }
      }
      if (entry?.pending.length) fields.desk_answers = receipts;
      // A person who takes the blocked label off an issue the lead held by
      // handoff ends that hold: the label was seen on the issue (this pass
      // added it or read it), so its absence now is a removal, not a read
      // made before the label was added. An owner ask still keeps the issue.
      const labelRemoved =
        fresh.state === 'open' &&
        !hasLabel &&
        subject?.fields.desk_label_seen === true &&
        typeof subject.fields.desk_handoff === 'string' &&
        allPosted &&
        !entry?.open.length;
      if (labelRemoved) {
        // Written against the live state, as the ownership write below is: a
        // hold the lead set or changed while this pass ran is not released
        // by the snapshot it read before (G6 round 1).
        const hold = subject.fields.desk_handoff;
        const release = record(
          paths,
          (live) => {
            const latest = live.subjects[`issue:${issue}`];
            return latest?.state === 'open' &&
              latest.fields.desk_handoff === hold &&
              latest.fields.desk_label_seen === true &&
              !issueDecisions(live).get(issue)?.open.length
              ? {
                  by: 'collector:desk-issues',
                  op: 'set',
                  subject: `issue:${issue}`,
                  fields: {
                    ...fields,
                    desk_handoff: null,
                    desk_label_owned: null,
                    desk_label_seen: null,
                    blocked_label: null,
                  },
                }
              : { skip: 'the hold changed since this pass read it' };
          },
          { now: () => now },
        );
        if (!release.written && Object.keys(fields).length)
          observations.push({ subject: `issue:${issue}`, fields });
        continue;
      }
      const held =
        fresh.state === 'open' &&
        (!allPosted ||
          Boolean(subject?.fields.desk_handoff) ||
          Boolean(entry?.open.length));
      if (
        held &&
        hasLabel &&
        typeof subject?.fields.desk_handoff === 'string' &&
        subject.fields.desk_label_seen !== true
      )
        fields.desk_label_seen = true;
      if (held && !hasLabel) {
        // Persist ownership before the GitHub write. A process can crash between
        // the two, so the next pass can still release the label it added.
        if (!owned) {
          const ownership = record(
            paths,
            (live) => {
              const latest = live.subjects[`issue:${issue}`];
              const openDecisions = issueDecisions(live).get(issue);
              if (
                latest?.state === 'closed' ||
                latest?.fields.blocked_label ||
                !(
                  openDecisions?.open.length ||
                  openDecisions?.pending.length ||
                  (latest && deskHoldReasons(latest).length)
                )
              )
                return { skip: 'the issue no longer needs a new desk label' };
              return {
                by: 'collector:desk-issues',
                op: 'set',
                subject: `issue:${issue}`,
                fields: { desk_label_owned: true },
              };
            },
            { now: () => now },
          );
          owned = ownership.written;
        }
        if (
          owned &&
          run(
            'gh',
            [
              'api',
              '--method',
              'POST',
              `${endpoint(issue)}/labels`,
              '-f',
              `labels[]=${PRODUCT.labels.blocked}`,
            ],
            { timeoutMs: 10_000 },
          ).code === 0
        ) {
          fields.blocked_label = true;
          if (typeof subject?.fields.desk_handoff === 'string')
            fields.desk_label_seen = true;
        } else if (owned) {
          errors.push(`#${issue} add blocked label`);
        }
      } else if (!held && owned) {
        if (
          !hasLabel ||
          run(
            'gh',
            [
              'api',
              '--method',
              'DELETE',
              `${endpoint(issue)}/labels/${encodeURIComponent(PRODUCT.labels.blocked)}`,
            ],
            { timeoutMs: 10_000 },
          ).code === 0
        ) {
          fields.desk_label_owned = null;
          fields.desk_label_seen = null;
          fields.blocked_label = null;
        } else {
          errors.push(`#${issue} remove blocked label`);
        }
      }
      if (Object.keys(fields).length)
        observations.push({ subject: `issue:${issue}`, fields });
    }
    errors.push(...syncAskBodies({ state, run, paths, now }));
    return {
      observations,
      ...(errors.length
        ? { skipped: `desk issues pending: ${errors.join(', ').slice(0, 220)}` }
        : {}),
    };
  },
};

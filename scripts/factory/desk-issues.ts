import { syncAskBodies } from './ask-bodies.ts';
import type { Collector, Context, Observation } from './collect.ts';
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
import { taskStore, type TaskStore } from './task-store/index.ts';

/** Read one comment just before starting a candidate.
 * The count identifies the last page when there is one result per page.
 */
export function latestLeadHandoff(
  run: Runner,
  issue: string,
  count: number | undefined,
  store: TaskStore = taskStore(run),
) {
  if (!count) return null;
  const listed = store.comments(issue, { perPage: 1, page: count });
  const last = listed[0];
  if (listed.length !== 1 || !last)
    throw new Error('the last issue comment changed');
  if (!Number.isSafeInteger(last.id) || last.id <= 0)
    throw new Error('invalid issue comments');
  if (!last.isOwner) return null;
  const body = last.body.replace(/\r\n/g, '\n').trimStart();
  if (!Number.isFinite(Date.parse(last.createdAt ?? '')))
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
    at: last.createdAt!,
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

function postAnswer(store: TaskStore, issue: string, ask: SubjectState) {
  const body = answerComment(ask);
  const previous = answerComment(ask, TASK_PROJECT.prefix);
  const since = new Date(Date.parse(ask.since!) - 1_000).toISOString();
  // A restarted pass may be retrying after the store accepted the comment.
  for (let page = 1; page <= 3; page++) {
    const listed = store.comments(issue, { since, perPage: 100, page });
    if (
      listed.some(
        (comment) =>
          comment.isOwner &&
          (comment.body === body || comment.body === previous),
      )
    )
      return true;
    if (listed.length < 100) {
      try {
        store.comment(issue, body);
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** The collect lock serializes this projection with its next pass.
 * The ledger keeps an issue held through retries and after a process restart.
 */
export const deskIssues: Collector = {
  name: 'desk-issues',
  collect({ state, run, paths, now }) {
    const store = taskStore(run);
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
      // The backlog checks the store's label every tick. A stable open hold
      // needs no issue request until an answer or a label change needs action,
      // once this pass has seen the label on the issue itself.
      if (
        subject?.fields.blocked_label &&
        (subject.fields.desk_label_seen || !subject.fields.desk_handoff) &&
        !entry?.pending.length &&
        (subject.fields.desk_handoff || entry?.open.length)
      )
        continue;
      const fresh = store.get(issue);
      if (!fresh) {
        errors.push(`#${issue} read`);
        continue;
      }
      let owned = subject?.fields.desk_label_owned === true;
      const hasLabel = fresh.labels.includes(PRODUCT.labels.blocked);
      const fields: Record<string, unknown> = {};
      let allPosted = true;
      const receipts = Array.isArray(subject?.fields.desk_answers)
        ? [...subject.fields.desk_answers]
        : [];
      for (const ask of entry?.pending ?? []) {
        try {
          if (!postAnswer(store, issue, ask))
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
        // Persist ownership before the store write. A process can crash between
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
        if (owned) {
          try {
            store.update(issue, { addLabels: [PRODUCT.labels.blocked] });
            fields.blocked_label = true;
            if (typeof subject?.fields.desk_handoff === 'string')
              fields.desk_label_seen = true;
          } catch {
            errors.push(`#${issue} add blocked label`);
          }
        }
      } else if (!held && owned) {
        if (!hasLabel) {
          fields.desk_label_owned = null;
          fields.desk_label_seen = null;
          fields.blocked_label = null;
        } else {
          try {
            store.update(issue, { removeLabels: [PRODUCT.labels.blocked] });
            fields.desk_label_owned = null;
            fields.desk_label_seen = null;
            fields.blocked_label = null;
          } catch {
            errors.push(`#${issue} remove blocked label`);
          }
        }
      }
      if (Object.keys(fields).length)
        observations.push({ subject: `issue:${issue}`, fields });
    }
    errors.push(...syncAskBodies({ state, run, paths, now, store }));
    return {
      observations,
      ...(errors.length
        ? { skipped: `desk issues pending: ${errors.join(', ').slice(0, 220)}` }
        : {}),
    };
  },
};

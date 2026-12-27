import { createHash } from 'node:crypto';
import type { Paths } from './log.ts';
import { record, recordBatch } from './state.ts';
import { PRODUCT_REPO } from './project.ts';
import { requiresVerifiedAnswer, type AskOption } from './schema.ts';

export interface OwnerItem {
  id: string;
  kind: 'decision' | 'hold' | 'message' | 'setup' | 'signin';
  project: string;
  question: string;
  options: AskOption[];
  recommendation: string | null;
  why: string | null;
  links: string[];
  ageSeconds: number;
  blocks: string[];
  preview: string[];
  command: string;
  digest?: string;
  approval?: string;
  answerKind?: string;
}

type Request = Pick<
  OwnerItem,
  'question' | 'command' | 'digest' | 'preview' | 'blocks'
> & { kind: 'setup' | 'signin'; key: string };
export function publishOwnerItem(
  paths: Paths,
  request: Request,
  complete = false,
) {
  const subject =
    'ref:inbox-' +
    createHash('sha256')
      .update(request.kind + ':' + request.key)
      .digest('hex')
      .slice(0, 24);
  const result = record(paths, (state) => {
    const previous = state.subjects[subject]?.fields.inbox as
      Request | null | undefined;
    if (complete && (!previous || previous.digest !== request.digest))
      return { skip: 'no matching request' };
    if (!complete && previous && previous.digest === request.digest)
      return { skip: 'already waiting' };
    return {
      by: 'collector:inbox',
      subject,
      op: 'note',
      fields: { inbox: complete ? null : request },
    };
  });
  if (!result.written && result.refused) throw new Error(result.reason);
}

// A dashboard snapshot can omit fields that the fold always supplies.
interface InboxSnapshot {
  repository?: string;
  asks_open?: string[];
  subjects?: Record<
    string,
    {
      kind: string;
      id: string;
      state?: string | null;
      since?: string | null;
      updated?: string;
      fields?: Record<string, unknown>;
      links?: string[];
    }
  >;
}

export function ownerHoldSince(subject: {
  fields?: Record<string, unknown>;
  updated?: string;
}) {
  const since = subject.fields?.desk_handoff_since;
  return typeof since === 'string' ? since : subject.updated;
}

export function ownerInbox(
  state: InboxSnapshot,
  project = PRODUCT_REPO,
  clock = new Date(),
): OwnerItem[] {
  const now = clock.getTime();
  const items: OwnerItem[] = [];
  for (const [id, s] of Object.entries(state.subjects ?? {})) {
    const f = s.fields ?? {};
    const links = s.links ?? [];
    const base = {
      id,
      project: state.repository ?? project,
      links,
      ageSeconds: Math.max(
        0,
        Math.floor((now - Date.parse(s.since ?? s.updated ?? '')) / 1000),
      ),
      options: [],
      recommendation: null,
      why: null,
      preview: [],
      blocks: links,
    };
    if (
      s.kind === 'ask' &&
      s.state === 'open' &&
      f.for === 'owner' &&
      state.asks_open?.includes(id)
    ) {
      const options = (Array.isArray(f.options) ? f.options : []).filter(
        (o): o is AskOption =>
          typeof o?.id === 'string' && typeof o.label === 'string',
      );
      items.push({
        ...base,
        id: s.id,
        kind: s.id.startsWith('owner-msg-') ? 'message' : 'decision',
        question: String(f.question),
        options,
        recommendation:
          options.find((o) => o.id === f.recommend)?.label ?? null,
        why: String(f.recommend_why ?? f.summary ?? '') || null,
        approval: typeof f.approval === 'string' ? f.approval : undefined,
        answerKind: String(f.answer_kind),
        links: typeof f.context === 'string' ? [...links, f.context] : links,
        command: requiresVerifiedAnswer(s.id, f.approval)
          ? 'crewmill send lead "Please arrange verified approval for ask:' +
            s.id +
            '"'
          : 'crewmill inbox answer ' + s.id + ' <answer>',
      });
    }
    if (
      s.kind === 'issue' &&
      s.state === 'open' &&
      f.desk_handoff_for === 'owner' &&
      typeof f.desk_handoff === 'string'
    ) {
      items.push({
        ...base,
        kind: 'hold',
        ageSeconds: Math.max(
          0,
          Math.floor((now - Date.parse(ownerHoldSince(s) ?? '')) / 1000),
        ),
        question: f.desk_handoff,
        blocks: [id],
        command:
          'crewmill send lead "Please review and lift the hold on ' + id + '"',
      });
    }
    if (s.kind === 'ref' && s.id.startsWith('inbox-') && f.inbox) {
      const request = f.inbox as Request;
      if (
        ['setup', 'signin'].includes(request.kind) &&
        typeof request.question === 'string' &&
        typeof request.command === 'string' &&
        Array.isArray(request.preview) &&
        request.preview.every((line) => typeof line === 'string') &&
        Array.isArray(request.blocks) &&
        request.blocks.every((block) => typeof block === 'string') &&
        (request.digest === undefined || typeof request.digest === 'string')
      )
        items.push({
          ...base,
          kind: request.kind,
          question: request.question,
          command: request.command,
          preview: request.preview,
          blocks: request.blocks,
          digest: request.digest,
          id,
          ageSeconds: Math.max(
            0,
            Math.floor((now - Date.parse(s.updated ?? '')) / 1000),
          ),
        });
    }
  }
  return items.sort((a, b) => b.ageSeconds - a.ageSeconds);
}

/** One routed watch tick. A failed delivery leaves all items due. */
export function remindLead(
  paths: Paths,
  state: import('./fold.ts').FactoryState,
  now: Date,
  deliver: (message: string) => boolean,
) {
  if (!leadNotice(state, now)) return;
  const failure = 'Lead reminder delivery failed';
  const result = recordBatch(
    paths,
    (current) => {
      const notice = leadNotice(current, now);
      if (!notice) return { skip: 'nothing due' };
      return {
        drafts: notice.pending.map((subject) => ({
          by: 'collector:inbox',
          subject,
          op: 'note' as const,
          note: 'Lead notified.',
        })),
        beforeWrite: () => (deliver(notice.message) ? undefined : failure),
      };
    },
    { now: () => now },
  );
  if (!result.written && result.refused && result.reason !== failure)
    throw new Error(result.reason);
}

function leadNotice(state: import('./fold.ts').FactoryState, now: Date) {
  const pending: string[] = [];
  const migrated: string[] = [];
  const overdue: string[] = [];
  function due(id: string, instance: string) {
    const receipt =
      'ref:inbox-r-' +
      createHash('sha256')
        .update(id + ':' + instance)
        .digest('hex')
        .slice(0, 24);
    if (state.subjects[receipt]) return false;
    pending.push(receipt);
    return true;
  }
  for (const [id, s] of Object.entries(state.subjects)) {
    if (
      s.kind === 'issue' &&
      s.state === 'open' &&
      s.fields.legacy_owner_hold === true &&
      due(id, 'migration')
    )
      migrated.push(id);
  }
  for (const item of ownerInbox(state, PRODUCT_REPO, now)) {
    if (!Number.isFinite(item.ageSeconds) || item.ageSeconds < 24 * 3600)
      continue;
    const ask = item.kind === 'decision' || item.kind === 'message';
    const id = ask ? 'ask:' + item.id : item.id;
    const s = state.subjects[id];
    if (!s) continue;
    const opened =
      item.kind === 'hold' ? ownerHoldSince(s) : ask ? s.since : s.updated;
    if (!opened || !due(id, opened)) continue;
    if (item.kind === 'hold')
      overdue.push(
        item.id +
          ': crewmill-task unblock ' +
          item.id +
          ' after the owner replies.',
      );
    else if (!ask || requiresVerifiedAnswer(s.id, s.fields.approval))
      overdue.push(id + ': arrange verified completion with the owner.');
    else
      overdue.push(
        id +
          ': crewmill-task resolve ' +
          item.id +
          ' --relayed --answer "<answer>" if answered in chat, or crewmill-task withdraw ' +
          item.id +
          ' --reason "<why>" if obsolete.',
      );
  }
  if (!pending.length) return;
  const notice = [];
  if (migrated.length)
    notice.push(
      'These former owner holds now belong to the lead: ' +
        migrated.join(', ') +
        '. Flag any that still need the owner with crewmill-task blocked issue:<N> "<reason>" --for owner.',
    );
  if (overdue.length)
    notice.push('Owner items open for at least 24 hours:', ...overdue);
  return { pending, message: notice.join('\n') };
}

import { ownerHoldSince, ownerInbox } from '../../inbox.ts';
/**
 * What the page's views show, as data: the server builds it from the latest
 * snapshot and the browser's components (`ui/`) render it. Everything the
 * browser needs that only the server can work out is decided here: the
 * Markdown of an ask's body (rendered by the safe renderer), which links are
 * safe, the Log's lines and the truth check's note.
 *
 * The same data goes to both listeners, apart from `interactive`, which only
 * the tailnet listener sets: the routes that answer stay on that listener
 * whatever the page shows (G6 ruling B).
 */
import { accountOf } from '../../model-routes.ts';
import type { AgentRow } from '../ui/data.ts';
import { safeGithubUrl } from '../../ask-links.ts';
import { trainName } from '../../train-name.ts';
import { parseHttpsOrigin } from '../../passkey.ts';
import { age, truthSourceLabel, type Clock } from './format.ts';
import { renderMarkdown } from './markdown.ts';
import { showsInLog, type AskView, type Model } from './model.ts';
import { truthDeferralExpired, type TruthReport } from './truth.ts';
import type { FactoryEvent, FactoryState, LoggedEvent } from './types.ts';
import type {
  AskCard,
  Fresh,
  LogLine,
  MarkKind,
  Rich,
  TruthNote,
  ViewData,
} from '../ui/data.ts';
import { stateWord } from '../ui/words.ts';

export type { TruthReport } from './truth.ts';

export type Snapshot =
  | { status: 'ok'; state: FactoryState }
  | { status: 'empty' }
  | { status: 'error'; message: string };

const COLLECTOR_NAMES: Record<string, string> = {
  github: 'GitHub',
  actions: 'Actions',
  deploys: 'Deploys',
  paseo: 'Paseo',
  plan: 'Plan',
  production: 'Production',
  slots: 'Slots',
};
export const collectorName = (name: string) => COLLECTOR_NAMES[name] ?? name;

/** The bar's "Live" line: how old the data is, or which collectors are behind. */
export function freshLine(model: Model | null): Fresh {
  if (!model) return { late: false, text: 'no data yet' };
  const { freshness, now } = model;
  const text = freshness.snapshotStale
    ? `data ${age(freshness.generatedAt, now)} old`
    : freshness.stale.length
      ? `${freshness.stale.map((item) => collectorName(item.name)).join(', ')} behind`
      : freshness.pacedAt
        ? `collection ${age(freshness.pacedAt, now)} old`
        : `data ${age(freshness.generatedAt, now)} old`;
  return {
    late: freshness.snapshotStale || freshness.stale.length > 0,
    text,
  };
}

/** Each section's note when its collector has fallen behind. */
function staleNotes(model: Model): ViewData['stale'] {
  const notes: ViewData['stale'] = {};
  for (const key of ['landing', 'production', 'plan'] as const) {
    const name = model.staleSections[key];
    if (!name) continue;
    const health = model.freshness.stale.find((item) => item.name === name);
    // How old the data is, and the collector's own word on why: a skipped run
    // (a low rate limit) is not a failure, so the page doesn't call it one.
    notes[key] = `${
      health?.ts
        ? `${collectorName(name)} data ${age(health.ts, model.now)} old`
        : `No ${collectorName(name)} data yet`
    }${health?.error ? ` (${health.error})` : ''}`;
  }
  return notes;
}

function tailnetAskUrl(
  tailnetOrigin: string | undefined,
  slug: string,
  project?: string,
): string | undefined {
  if (!tailnetOrigin) return undefined;
  const parsed = parseHttpsOrigin(tailnetOrigin);
  if (!parsed) return undefined;
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return `${parsed.origin}/${query}#ask-${encodeURIComponent(slug)}`;
}

function questionHeading(question: string) {
  const firstLine = question.split(/[\r\n]/, 1)[0]!.trim();
  const characters = Array.from(firstLine);
  return characters.length > 80
    ? characters.slice(0, 79).join('').trimEnd() + '…'
    : firstLine;
}

/** An ask as its card shows it: the body rendered, only safe links kept. */
export function askCard(
  ask: AskView,
  options: { tailnetOrigin?: string; project?: string } = {},
): AskCard {
  const slug = ask.slug ?? ask.key.replace(/^ask:/, '');
  // Keep the original question for passkey binding.
  const question = ask.question.trim().replace(/^OWNER:\s*/, '');
  const heading = ask.title.trim().replace(/^OWNER:\s*/, '');
  // A distinct authored title may contain details absent from the question.
  const title =
    heading && heading !== question
      ? heading
      : questionHeading(question || slug);
  const bodySource =
    ask.body && ask.body.trim()
      ? ask.body
      : question && question !== title
        ? question
        : '';
  return {
    instance: ask.instance,
    question: ask.question,
    boundOptions: ask.options,
    key: ask.key,
    slug,
    title,
    ...(ask.summary ? { summary: ask.summary } : {}),
    ...(bodySource ? { bodyHtml: renderMarkdown(bodySource) } : {}),
    ...(ask.issue ? { issue: ask.issue } : {}),
    from: ask.from,
    ...(ask.since ? { since: ask.since } : {}),
    ...(ask.due ? { due: ask.due } : {}),
    ...(ask.overdue ? { overdue: true } : {}),
    options: ask.options
      .slice()
      .sort(
        (a, b) =>
          Number(b.id === ask.recommend?.id) -
          Number(a.id === ask.recommend?.id),
      ),
    ...(ask.recommend ? { recommend: ask.recommend.id } : {}),
    ...(ask.recommendWhy ? { recommendWhy: ask.recommendWhy } : {}),
    answerKind: ask.answerKind,
    ...(ask.production ? { production: true } : {}),
    ...(ask.gated ? { gated: ask.gated } : {}),
    links: (ask.links ?? []).flatMap((link) => {
      const safe = safeGithubUrl(link.url);
      return safe ? [{ label: link.label, url: safe }] : [];
    }),
    ...(() => {
      const url = tailnetAskUrl(options.tailnetOrigin, slug, options.project);
      return url ? { tailnetUrl: url } : {};
    })(),
  };
}

// ----------------------------------------------------------------- the log

const DONE_STATES = new Set([
  'landed',
  'passed',
  'done',
  'resolved',
  'green',
  'merged',
]);
const WRONG_STATES = new Set([
  'red',
  'failed',
  'rolled-back',
  'blocked-budget',
  'open-incident',
]);
const RUNNING_STATES = new Set([
  'ci',
  'running',
  'checking',
  'working',
  'held',
  'in-train',
]);

function who(by: string | undefined) {
  if (!by) return '';
  const [role, rest] = by.split(':');
  if (role === 'collector') return collectorName(rest ?? '');
  if (role === 'owner') return 'you';
  return role ?? '';
}

function subjectTitle(event: FactoryEvent, state: FactoryState | null) {
  const subject = state?.subjects?.[event.subject];
  const [kind, id] = event.subject.split(/:(.*)/s);
  const title = subject?.title ?? event.title;
  if (kind === 'pr') return `#${id}${title ? ` ${title}` : ''}`;
  if (kind === 'train')
    return title ? `${trainName(id!)} · ${title}` : trainName(id!);
  return title ?? event.subject;
}

/** One line of the Activity log, or null for events the owner needn't see. */
export function logLine(
  logged: LoggedEvent,
  state: FactoryState | null,
): LogLine | null {
  const { event } = logged;
  if (!showsInLog(event)) return null;
  const title = subjectTitle(event, state);
  let kind: MarkKind = 'next';
  let lead: string | undefined;
  let word: string | undefined;
  let highlight = false;
  const forOwner = state?.subjects?.[event.subject]?.fields?.for === 'owner';
  switch (event.op) {
    case 'ask':
      kind = 'waiting';
      lead = forOwner ? 'New ask for you:' : 'New ask:';
      highlight = forOwner;
      break;
    case 'resolve':
      kind = 'done';
      lead = 'Answered:';
      break;
    case 'withdraw':
      // Taken off the list unanswered: said so, not shown as an answer.
      kind = 'blocked';
      lead = 'Withdrawn:';
      break;
    case 'note':
      break;
    default: {
      const value = event.state;
      if (value && DONE_STATES.has(value)) kind = 'done';
      else if (value && WRONG_STATES.has(value)) kind = 'wrong';
      else if (value === 'blocked') kind = 'blocked';
      else if (value && RUNNING_STATES.has(value)) kind = 'running';
      if (value) word = stateWord(value);
    }
  }
  // A withdrawal's reason is its note.
  const reason =
    event.op === 'withdraw' && typeof event.fields?.reason === 'string'
      ? event.fields.reason
      : undefined;
  const note = event.note ?? reason;
  const by = who(event.by);
  return {
    key: `ev:${logged.at}`,
    ts: event.ts,
    kind,
    title,
    ...(event.subject.startsWith('pr:') ? { subject: event.subject } : {}),
    ...(lead ? { lead } : {}),
    ...(highlight ? { highlight } : {}),
    ...(word ? { word } : {}),
    ...(note ? { note } : {}),
    ...(by ? { by } : {}),
  };
}

// ------------------------------------------------------- the truth check

/**
 * How old a truth report may be and still count: the check runs every 15
 * minutes, so one older than this means it has stopped.
 */
export const TRUTH_STALE_AFTER = 2 * 3_600_000;

/**
 * The Inbox's line about the truth check: what it found while its report is
 * fresh, that it is clean (with its age, as the proof the page was checked),
 * or that it has not run lately.
 */
export function truthNote(
  report: TruthReport | undefined,
  now: number,
  settings: FactoryState['deploymentSettings'],
): TruthNote | null {
  if (!report) return null;
  const sources = truthSourceLabel(settings);
  const ago = (iso: string): Rich[number] => ({ ago: iso });
  const old = now - Date.parse(report.at);
  if (!(old <= TRUTH_STALE_AFTER))
    return {
      tone: 'wrong',
      paragraphs: [
        [
          `The check of this page against ${sources} last ran `,
          ago(report.at),
          ', and has not run since, so its answer may be out of date.',
        ],
      ],
    };
  const deferred: Rich[] = report.deferred
    ? [
        [
          `The check against ${sources} `,
          ago(report.at),
          ' was deferred until the state can be refreshed.',
          ...(report.deferredSince
            ? [' Deferred since ', ago(report.deferredSince), '.']
            : []),
        ],
      ]
    : [];
  const expired: Rich[] = truthDeferralExpired(report)
    ? [['No successful refresh for at least one hour.']]
    : [];
  const pendingCheck: Rich =
    report.deferred && report.stateAt
      ? ['The last successful check']
      : [`The check against ${sources} `, ago(report.at)];
  const pending: Rich[] = report.pendingFindings?.length
    ? [
        [
          ...pendingCheck,
          ` found differences awaiting confirmation on the next pass (${[...new Set(report.pendingFindings.map((finding) => finding.check))].join(', ')}).`,
        ],
      ]
    : [];
  if (report.deferred && !report.findings.length)
    return expired.length
      ? { tone: 'wrong', paragraphs: [...deferred, ...expired, ...pending] }
      : { tone: 'plain', paragraphs: [...deferred, ...pending] };
  if (!report.findings.length && pending.length)
    return { tone: 'plain', paragraphs: pending };
  if (!report.findings.length)
    return {
      tone: 'ok',
      paragraphs: [
        [`Checked against ${sources} `, ago(report.at), ': no differences.'],
      ],
    };
  const findingSources = truthSourceLabel(settings, 'or');
  const check: Rich = report.deferred
    ? ['last successful check']
    : ['check of ', ago(report.at)];
  const count = report.findings.length;
  return {
    tone: 'wrong',
    paragraphs: [
      ...deferred,
      ...expired,
      [
        'The ',
        ...check,
        ` found this page showing ${count === 1 ? 'one thing' : `${count} things`} differently from ${findingSources}:`,
      ],
    ],
    items: [
      ...report.findings
        .slice(0, 4)
        .map(
          (finding) =>
            `${finding.view}, ${finding.check}: shows ${finding.shown}; truth ${finding.truth}`,
        ),
      ...(count > 4 ? [`and ${count - 4} more`] : []),
    ],
    after: pending,
  };
}

// ---------------------------------------------------------------- the views

export interface ViewOptions {
  /** Configured tailnet HTTPS origin for local-page passkey links (never request Host). */
  tailnetOrigin?: string;
  /** The project this page is about, when the installation has several. */
  project?: string;
}

export function agentRows(
  subjects: { kind: string; id: string; fields?: Record<string, unknown> }[],
): AgentRow[] {
  const rows: AgentRow[] = [];
  for (const subject of subjects) {
    const details = subject.fields?.session_details;
    if (subject.kind !== 'agent' || !Array.isArray(details)) continue;
    for (const session of details) {
      if (typeof session?.id !== 'string' || typeof session.status !== 'string')
        continue;
      const role = subject.id;
      const provider =
        typeof session.provider === 'string' ? session.provider : null;
      const model = typeof session.model === 'string' ? session.model : null;
      rows.push({
        id: session.id,
        host: typeof session.host === 'string' ? session.host : 'local',
        role,
        status: session.status,
        task: typeof session.task === 'string' ? session.task : null,
        provider,
        model,
        account: provider ? accountOf(provider, model) : null,
        createdAt:
          typeof session.createdAt === 'string' ? session.createdAt : null,
        cost:
          typeof session.cost === 'number' && Number.isFinite(session.cost)
            ? session.cost
            : null,
      });
    }
  }
  return rows.sort(
    (a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id),
  );
}

// Use the same cards for alert targets and the inbox. Only the fixed title
// can appear on the lock screen, never the question, preview or command.
export function ownerRequests(state: FactoryState, items = ownerInbox(state)) {
  const requests: NonNullable<ViewData['requests']> = [];
  for (const { kind, id, question, command, preview, blocks } of items) {
    if (kind === 'decision' || kind === 'message') continue;
    const subject = state.subjects?.[id];
    if (!subject) continue;
    requests.push({
      kind,
      id,
      question,
      command,
      preview,
      blocks,
      key: id,
      slug: id.replace(':', '-'),
      since: kind === 'hold' ? ownerHoldSince(subject) : subject.updated,
      title:
        kind === 'hold'
          ? 'Owner hold ' + id
          : kind === 'setup'
            ? 'Setup approval'
            : 'Provider sign-in',
    });
  }
  return requests;
}

/** Every view's data for one snapshot, for both listeners. */
export function buildViews(
  snapshot: Snapshot,
  model: Model | null,
  events: LoggedEvent[],
  clock: Clock,
  truth?: TruthReport,
  options: ViewOptions = {},
): Omit<ViewData, 'version' | 'interactive'> {
  if (snapshot.status !== 'ok' || !model)
    return {
      now: clock.now,
      timeZone: clock.timeZone,
      status: snapshot.status === 'ok' ? 'empty' : snapshot.status,
      ...(snapshot.status === 'error' ? { message: snapshot.message } : {}),
      fresh: freshLine(null),
      needs: 0,
      model: null,
      asks: [],
      log: [],
      truth: null,
      stale: {},
    };
  const { state } = snapshot;
  const items = ownerInbox(state, undefined, new Date(clock.now));
  const requests = ownerRequests(state, items);
  const agents = agentRows(Object.values(state.subjects ?? {}));
  const hosts = state.subjects?.['agent:lead']?.fields?.host_slots;
  const hostSlots = Array.isArray(hosts)
    ? hosts.flatMap((host) =>
        typeof host?.name === 'string' &&
        Number.isInteger(host.free) &&
        Number.isInteger(host.maxTurns)
          ? [`${host.name} · ${host.free}/${host.maxTurns} slots free`]
          : [],
      )
    : [];
  return {
    ...(agents.length ? { agents } : {}),
    ...(hostSlots.length ? { hostSlots } : {}),
    now: clock.now,
    timeZone: clock.timeZone,
    status: 'ok',
    ...(state.generated_at ? { generatedAt: state.generated_at } : {}),
    fresh: freshLine(model),
    needs: items.length,
    ...(requests.length ? { requests } : {}),
    model: { ...model, asks: [] },
    asks: model.asks.map((ask) => askCard(ask, options)),
    log: events
      .slice()
      .reverse()
      .flatMap((logged) => logLine(logged, state) ?? []),
    truth: truthNote(truth, clock.now, state.deploymentSettings),
    stale: staleNotes(model),
  };
}

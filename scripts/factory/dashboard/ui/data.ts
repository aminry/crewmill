/**
 * What the server sends the page: the views' data (`/api/views`, the stream)
 * and the page's own settings (the boot block). The server builds it in
 * `src/views.ts`; the components in this folder only render it.
 */
import type { Model, Option } from '../src/model.ts';

/** A status shape, with its meaning for screen readers. */
export type MarkKind =
  'running' | 'next' | 'waiting' | 'done' | 'blocked' | 'wrong';

/** Text with relative times the page keeps current. */
export type Rich = (string | { ago: string })[];

export interface Fresh {
  /** A collector or the snapshot is behind. */
  late: boolean;
  text: string;
}

export interface AskCard {
  project?: string;
  instance?: number;
  question?: string;
  boundOptions?: Option[];
  key: string;
  slug: string;
  title: string;
  summary?: string;
  /** The body, rendered by the server's safe Markdown renderer. */
  bodyHtml?: string;
  issue?: string;
  from: string;
  since?: string;
  due?: string;
  overdue?: boolean;
  options: Option[];
  /** The recommended option's id. */
  recommend?: string;
  recommendWhy?: string;
  answerKind: string;
  /** Why the owner must answer in the desk session. */
  gated?: string;
  production?: boolean;
  /** Links to `https://github.com/` only. */
  links: { label: string; url: string }[];
  /** The tailnet page's card, from this Mac's read-only page. */
  tailnetUrl?: string;
}

export interface LogLine {
  key: string;
  ts: string;
  kind: MarkKind;
  title: string;
  /** A pull request's subject, so the line opens its timeline. */
  subject?: string;
  /** Words before the title ("New ask for you:"). */
  lead?: string;
  /** The title is an ask for the owner. */
  highlight?: boolean;
  /** The state the event set, in words. */
  word?: string;
  note?: string;
  by?: string;
}

export interface TruthNote {
  /** `wrong` is drawn as a warning; `ok` is the quiet "no differences". */
  tone: 'wrong' | 'ok' | 'plain';
  paragraphs: Rich[];
  items?: string[];
  after?: Rich[];
}

export interface AgentRow {
  host?: string;
  id: string;
  role: string;
  task: string | null;
  provider: string | null;
  model: string | null;
  account: string | null;
  status: string;
  createdAt: string | null;
  cost: number | null;
}

export interface TaskLink {
  project: string;
  repository: string;
  subject: string;
  n: number;
}

export interface IssueCard extends TaskLink {
  title: string;
  lane: 'Done' | 'Stuck' | 'Landing' | 'In review' | 'Working' | 'Planning';
  since?: string;
  reason: string;
  role?: string;
  session?: string;
  model?: string;
  sharedPr?: number;
  spend?: { total: number; incomplete: boolean };
  pulls: TaskLink[];
}

export interface TaskSnapshot {
  project: string;
  repository: string;
  generatedAt?: string;
  stale: boolean;
  rows: IssueCard[];
}

export interface IssueHistory extends TaskLink {
  gap: boolean;
  pulls: TaskLink[];
  entries: (TimelineEntry & {
    link: TaskLink;
    gate?: string;
    round?: number;
    head?: string;
    run?: number;
    train?: string;
  })[];
}

export interface ViewData {
  analytics?: import('../src/analytics.ts').AnalyticsSummary & {
    stale?: boolean;
    checks?: import('../src/analytics.ts').Check[];
  };
  analyticsProjects?: (NonNullable<ViewData['analytics']> & {
    version?: number;
  })[];
  tasks?: TaskSnapshot;
  /** The other worker can advance its log without moving a card. */
  taskProjects?: (TaskSnapshot & { version: number })[];
  hostSlots?: string[];
  agents?: AgentRow[];
  /** Bumped whenever the data changes; a message with the same changes nothing. */
  version: number;
  /** The server's clock when it built this; the page moves it on by itself. */
  now: number;
  timeZone: string;
  status: 'ok' | 'empty' | 'error';
  message?: string;
  generatedAt?: string;
  fresh: Fresh;
  /** All open owner items, including operational requests. */
  needs: number;
  /** The view model, without its asks (see `asks`). */
  model: Model | null;
  inboxAsks?: (AskCard & { interactive: boolean })[];
  asks: AskCard[];
  requests?: (Pick<
    import('../../inbox.ts').OwnerItem,
    'id' | 'question' | 'command' | 'preview' | 'blocks'
  > & {
    kind: 'hold' | 'setup' | 'signin';
    key: string;
    title: string;
    since?: string;
    slug: string;
  })[];
  /** The Activity log, newest first. */
  log: LogLine[];
  truth: TruthNote | null;
  /** Each section's note when its collector is behind. */
  stale: Partial<Record<'landing' | 'production' | 'plan', string>>;
  /** The page may answer with the owner's passkey (the tailnet listener only). */
  interactive: boolean;
  /** Every project of the installation with what waits in it, when it has several. */
  projects?: {
    id: string;
    needs: number;
    hostSlots?: string[];
    agents?: AgentRow[];
    status?: ViewData['status'];
  }[];
}

/** The page's settings, which do not change while it is open. */
export interface PageConfig {
  /** The dashboard's name, for the title. */
  name: string;
  /** The product's name, for the wordmark. */
  product: string;
  /** The project this page is about, when the installation has several. */
  project?: string;
  /** The project has a setup page. */
  setup: boolean;
  /** The project's chat, when it has one. */
  chat?: { send: boolean };
  /** Passkey device management (the tailnet listener with answers). */
  passkeys: boolean;
  /** Phone alerts: the server has a push key a device can subscribe with. */
  alerts?: boolean;
  /** The listener: `local` on this Mac, `tailnet` behind tailscale serve. */
  listener: 'local' | 'tailnet';
  /** The chat's tailnet HTTPS origin, for its link from this Mac's page. */
  tailnetOrigin?: string;
}

export interface Boot {
  config: PageConfig;
  views: ViewData;
}

/** One thing that happened to a pull request, on its timeline. */
export interface TimelineEntry {
  at: string;
  kind:
    | 'opened'
    | 'state'
    | 'review'
    | 'ci'
    | 'queue'
    | 'train'
    | 'landed'
    | 'note';
  mark: MarkKind;
  title: string;
  detail?: string;
  /** A review's findings: new ones, repeated ones and ones it missed before. */
  findings?: { new: number; repeat: number; missed: number };
  /** A review's own words, when they say more than its verdict. */
  text?: string;
  url?: string;
  urlLabel?: string;
}

/** What `/api/task` answers: a pull request's timeline, oldest first. */
export interface TaskTimeline {
  subject: string;
  n: number;
  title: string;
  /** The role whose session works on it. */
  role?: string;
  /** Its state now, in words. */
  state?: string;
  url?: string;
  issues: { n: number; url?: string }[];
  entries: TimelineEntry[];
}

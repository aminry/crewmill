import { AnswerBatches } from './answer-batches.ts';
import type { ReaderUpdate } from './reader.ts';
import { Worker } from 'node:worker_threads';
/**
 * The dashboard's HTTP server. It does nothing on the owner's behalf without
 * the owner's passkey: the writes are a device turning phone alerts on or
 * off, and on the tailnet listener the owner's passkey-confirmed answers,
 * device changes and chat messages.
 *
 *   GET /                 the page: the app's shell with the latest views'
 *                         data (with several projects, `?project=<id>`
 *                         picks one)
 *   GET /assets/app.js, /assets/app.css   the app, bundled from `ui/` at start
 *   GET /api/views        every view's data as JSON (the 30-second poll)
 *   GET /api/stream       the same, pushed as server-sent events on change
 *   GET /api/state        the raw state.json, as the dashboard read it
 *   GET /api/issue?subject=issue:N   an issue and its linked attempts
 *   GET /api/task?subject=pr:N   a pull request's timeline from the event log
 *   GET /api/analytics/checks?from=&until=&project=&model=&limit=   on-demand
 *                         check-run evidence for the Analytics dialog
 *   GET /healthz          lightweight loopback liveness probe (204 / 503)
 *   GET /setup            the page with the setup view open
 *   GET /api/setup        the setup view's data: the project's setup plan
 *   POST /api/setup/refresh   read the setup plan again (same-origin only)
 *   POST /api/setup/apply/challenge, /api/setup/apply   apply one step's
 *                         shown plan with the owner's passkey (tailnet only)
 *   GET /api/push/key     the public key a browser subscribes with
 *   POST /api/push/subscribe, /api/push/unsubscribe   phone alerts on or off
 *   GET /api/goals?goal=&pull=   the project's open goals or one checked design
 *   GET /api/chat?role=   the roster conversation, optionally pinned by session
 *   POST /api/chat/challenge, /api/chat/send   the owner's message to it,
 *                         confirmed with a passkey (tailnet listener only)
 *   GET /sw.js, /manifest.webmanifest, /assets/*, /fonts/*   static files
 *
 * Both listeners bind 127.0.0.1; `access.ts` decides who may read, and the
 * push and setup POST routes also need a same-origin request from the page.
 */
import { createHash } from 'node:crypto';
import { watch, readFileSync, type FSWatcher } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { deskLimit } from '../../desk-limit.ts';
import { parseHttpsOrigin } from '../../passkey.ts';
import { DASHBOARD_NAME, PRODUCT } from '../../project.ts';
import { canRead, type AccessConfig, type Listener } from './access.ts';
import type { Alerts } from './alerts.ts';
import { refusalLogger, type AnswerRoutes, type ApiResult } from './answers.ts';
import type { Bundle } from './bundle.ts';
import { CHAT_BODY_LIMIT, type ChatRoutes } from './chat-view.ts';
import type { OwnerDevices } from './owner-devices.ts';
import { readSubscription } from './push.ts';
import { renderShell } from './shell.ts';
import type { SetupApply } from './setup-apply.ts';
import type { SetupPlans } from './setup-plan.ts';
import { setupPayloadData } from './setup-render.ts';
import { readAnalyticsChecks, type Check } from './analytics.ts';
import type { FactoryState as Fold } from '../../fold.ts';
import { Store } from './store.ts';
import {
  readIssueHistory,
  buildTimeline,
  prNumber,
  readTaskEvents,
} from './timeline.ts';
import type { PageConfig, ViewData } from '../ui/data.ts';

/** One project of an installation, as the dashboard serves it. */
export interface DashboardProject {
  /** The registry's project id; it names the project in `?project=`. */
  id: string;
  store: Store;
  /** Passkey-authenticated owner answers for this project's asks. */
  answers?: AnswerRoutes;
  /** The chat page over the project's roster sessions. */
  chat?: ChatRoutes;
  /** The project's setup plan, for the setup page; without it there is no page. */
  setup?: SetupPlans;
  /** Apply on the setup page with the owner's passkey; tailnet only. */
  setupApply?: SetupApply;
}

export interface DashboardOptions {
  batchNow?: () => number;
  batchRefusal?: AnswerRoutes['recordRefusal'];
  /** Keep the listening process free while each project builds its views. */
  background?: boolean;
  /** The one project of a single-project factory; with `projects` it is not given. */
  store?: Store;
  /** The enabled projects of an installation, in the registry's order; the first is the default. */
  projects?: readonly DashboardProject[];
  access: AccessConfig;
  /** `scripts/factory/dashboard/public`. */
  publicDir: string;
  /** The app's script and style sheet (`bundleUi`). */
  bundle: Bundle;
  /** The project's heading font (WOFF2); without one the UI font draws headings. */
  displayFont?: Buffer;
  /** How often files are re-checked when no change was noticed (ms). */
  pollMs?: number;
  /** How often the views are re-rendered for the clock (ms). */
  tickMs?: number;
  /** How often an idle stream sends a comment, to keep proxies open (ms). */
  heartbeatMs?: number;
  /** Directory to watch for changes; usually the data directory. */
  watchDir?: string;
  /** More directories to watch, one per project home of an installation. */
  watchDirs?: readonly string[];
  /** Phone alerts for new owner asks and desk usage limits; off when absent. */
  alerts?: Alerts;
  /** Passkey-authenticated owner answers (tailnet listener only); off when absent. */
  answers?: AnswerRoutes;
  /** Configured tailnet HTTPS origin for local-page deep links (never request Host). */
  tailnetOrigin?: string;
  ownerDevices?: OwnerDevices;
}

/** The largest request body the server reads (a push subscription). */
export const BODY_LIMIT = 4096;

const STATIC: Record<string, { file: string; type: string }> = {
  '/assets/icon.svg': {
    file: 'icon.svg',
    type: 'image/svg+xml',
  },
  '/assets/icon-180.png': {
    file: 'icon-180.png',
    type: 'image/png',
  },
  '/assets/icon-192.png': {
    file: 'icon-192.png',
    type: 'image/png',
  },
  '/assets/icon-512.png': {
    file: 'icon-512.png',
    type: 'image/png',
  },
  // The service worker sits at the root so it controls the whole page.
  '/sw.js': {
    file: 'sw.js',
    type: 'text/javascript; charset=utf-8',
  },
  '/manifest.webmanifest': {
    file: 'manifest.webmanifest',
    type: 'application/manifest+json',
  },
  // Headings. `displayFont` replaces the file with the project's own.
  '/fonts/display.woff2': {
    file: 'fonts/inter-tight.woff2',
    type: 'font/woff2',
  },
  '/fonts/inter-tight.woff2': {
    file: 'fonts/inter-tight.woff2',
    type: 'font/woff2',
  },
};

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  // The app sets bar widths and chart positions through the CSSOM, which
  // style-src does not govern; no style attribute or element is inline.
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const BASE_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

export interface Dashboard {
  /** Handles one request as if it arrived on `listener`. */
  handle(listener: Listener, req: IncomingMessage, res: ServerResponse): void;
  /** Starts both listeners; resolves with their bound ports. */
  listen(ports: {
    local: number;
    tailnet: number;
  }): Promise<{ local: number; tailnet: number }>;
  /** Re-reads the files now and pushes any change. */
  refresh(): void;
  close(): Promise<void>;
  /** Open streams, for tests. */
  readonly streams: number;
}

export function createDashboard(options: DashboardOptions): Dashboard {
  const projects: readonly DashboardProject[] = options.projects?.length
    ? options.projects
    : options.store
      ? [{ id: '', store: options.store, answers: options.answers }]
      : [];
  if (!projects.length) throw new Error('the dashboard needs a store');
  const several = projects.length > 1;
  const ids = new Set(projects.map(({ id }) => id));
  if (ids.size !== projects.length)
    throw new Error('the dashboard’s project ids must differ');
  const batches = new AnswerBatches(
    projects,
    options.batchNow,
    options.batchRefusal,
  );
  const hasAnswers = projects.some(({ answers }) => answers);
  const deviceRefusal = refusalLogger();
  const files = new Map<string, { body: Buffer; etag: string }>();
  for (const [path, entry] of Object.entries(STATIC)) {
    const source =
      (path === '/fonts/display.woff2' && options.displayFont) ||
      readFileSync(join(options.publicDir, entry.file));
    const body =
      path === '/manifest.webmanifest'
        ? Buffer.from(
            JSON.stringify({
              name: DASHBOARD_NAME,
              ...JSON.parse(source.toString('utf8')),
            }),
          )
        : path === '/sw.js'
          ? Buffer.concat([
              Buffer.from(
                `const dashboardName = ${JSON.stringify(DASHBOARD_NAME)};\n`,
              ),
              source,
            ])
          : source;
    files.set(path, {
      body,
      etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`,
    });
  }
  // The page asks for its assets with this version, so a new build is never
  // served from a stale cache.
  const assetVersion = options.bundle.version;
  const tag = (body: Buffer) =>
    `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
  const appFiles: Record<string, { body: Buffer; etag: string; type: string }> =
    {
      '/assets/app.js': {
        body: options.bundle.js,
        etag: tag(options.bundle.js),
        type: 'text/javascript; charset=utf-8',
      },
      '/assets/app.css': {
        body: options.bundle.css,
        etag: tag(options.bundle.css),
        type: 'text/css; charset=utf-8',
      },
    };

  const streams = new Map<
    ServerResponse,
    { listener: Listener; project: DashboardProject }
  >();
  const servers: Server[] = [];
  const watchers: FSWatcher[] = [];
  const timers: NodeJS.Timeout[] = [];

  const readers = new Map<DashboardProject, Worker>();
  const loading = new Set<DashboardProject>();
  const failed = new Set<DashboardProject>();
  const pending = new Map<DashboardProject, number>();
  let closing = false;

  function readerFailed(project: DashboardProject, reason: string) {
    if (closing || failed.has(project)) return;
    loading.delete(project);
    failed.add(project);
    console.error(
      `Dashboard reader for ${project.id || 'default'} failed: ${reason}`,
    );
    const { store } = project;
    store.snapshot = {
      status: 'error',
      message: 'The dashboard reader is unavailable',
    };
    store.render();
    pushChanges([project]);
    announce();
  }

  function requestRead(project: DashboardProject, reason: 'refresh' | 'tick') {
    if (closing) return;
    if (!pending.has(project)) pending.set(project, performance.now());
    const active = readers.get(project);
    if (active) {
      active.postMessage(reason);
      return;
    }
    // An unexpected exit retires just this reader. The next poll starts it
    // from its own saved snapshot, with the HTTP stream version kept here.
    const { now, ...paths } = project.store.options;
    const reader = new Worker(new URL('./reader.ts', import.meta.url), {
      workerData: { ...paths, fixed: now?.() },
    });
    readers.set(project, reader);
    reader.on('message', (update: ReaderUpdate) => {
      if (closing || readers.get(project) !== reader) return;
      pending.delete(project);
      if (update === 'unchanged') return;
      if ('failure' in update) return readerFailed(project, update.failure);
      project.store.accept(update);
      failed.delete(project);
      loading.delete(project);
      pushChanges([project]);
      announce();
    });
    function retire(reason: string) {
      if (closing || readers.get(project) !== reader) return;
      readers.delete(project);
      pending.delete(project);
      readerFailed(project, reason);
    }
    reader.once('error', (error: Error) => retire(error.message));
    reader.once('exit', (code) => retire(`worker exited with code ${code}`));
  }

  function healthy() {
    if (failed.size) return false;
    // Loading is healthy until a reader misses the current-data deadline.
    for (const since of pending.values())
      if (performance.now() - since >= 30_000) return false;
    return true;
  }

  for (const project of projects) {
    const configuredOrigin =
      project.store.options.tailnetOrigin ??
      project.answers?.origin ??
      options.tailnetOrigin;
    if (configuredOrigin && !project.store.options.tailnetOrigin)
      project.store.options.tailnetOrigin = configuredOrigin;
    if (project.store.options.project === undefined)
      project.store.options.project = project.id;
    const { store } = project;
    if (!options.background) {
      store.refresh();
      continue;
    }
    store.render();
    loading.add(project);
    requestRead(project, 'refresh');
  }
  announce();

  const interactiveFor = (listener: Listener, project: DashboardProject) =>
    listener === 'tailnet' && Boolean(project.answers);

  /** The views' data as this listener's page gets it. */
  function viewsFor(listener: Listener, project: DashboardProject): ViewData {
    const { analytics: ownAnalytics, ...ownViews } = project.store.views!;
    return {
      ...(projects.length > 1 || project.id
        ? {
            inboxAsks: projects.flatMap((one) =>
              (one.store.views?.asks ?? []).map((card) => ({
                ...card,
                project: one.id,
                interactive: interactiveFor(listener, one),
              })),
            ),
          }
        : {}),
      ...ownViews,
      ...(!several && ownAnalytics ? { analytics: ownAnalytics } : {}),
      ...(loading.has(project) ? { message: 'Loading dashboard data…' } : {}),
      version: project.store.version,
      interactive: interactiveFor(listener, project),
      // The project switcher: every project with what waits for the owner in it.
      ...(several
        ? {
            analyticsProjects: projects.flatMap(({ store }) =>
              store.views?.analytics
                ? [{ ...store.views.analytics, version: store.version }]
                : [],
            ),
            taskProjects: projects.flatMap(({ store }) =>
              store.views?.tasks
                ? [{ ...store.views.tasks, version: store.version }]
                : [],
            ),
            projects: projects.map((one) => ({
              id: one.id,
              needs: one.store.views?.needs ?? 0,
              ...(one.store.views?.hostSlots
                ? { hostSlots: one.store.views.hostSlots }
                : {}),
              ...(one.store.views?.agents
                ? { agents: one.store.views.agents }
                : {}),
              ...(one.store.views?.status !== 'ok'
                ? { status: one.store.views?.status }
                : {}),
            })),
          }
        : {}),
    };
  }

  function payload(listener: Listener, project: DashboardProject) {
    return JSON.stringify(viewsFor(listener, project));
  }

  /** The page's settings on this listener. */
  function pageConfig(
    listener: Listener,
    project: DashboardProject,
  ): PageConfig {
    // The chat's tailnet page, for its link from this Mac's page: an https
    // origin only, so the page never links anywhere else.
    const origin = project.chat?.origin
      ? parseHttpsOrigin(project.chat.origin)?.origin
      : undefined;
    return {
      name: DASHBOARD_NAME,
      product: PRODUCT.name,
      ...(several ? { project: project.id } : {}),
      setup: Boolean(project.setup),
      ...(project.chat
        ? {
            chat: {
              send: listener === 'tailnet' && Boolean(project.chat.origin),
            },
          }
        : {}),
      passkeys:
        interactiveFor(listener, project) && Boolean(options.ownerDevices),
      ...(options.alerts ? { alerts: true } : {}),
      listener,
      ...(origin ? { tailnetOrigin: origin } : {}),
    };
  }

  const clockOf = (project: DashboardProject) => ({
    now: (project.store.options.now ?? Date.now)(),
    timeZone: project.store.options.timeZone,
  });

  /** What the setup page shows of Apply on this listener. */
  const applyFor = (listener: Listener, project: DashboardProject) =>
    project.setupApply
      ? {
          status: project.setupApply.status(),
          interactive: listener === 'tailnet',
        }
      : undefined;

  /** The setup view's data. */
  function setupPayload(listener: Listener, project: DashboardProject) {
    const status = project.setup!.status();
    const apply = applyFor(listener, project);
    return JSON.stringify(setupPayloadData(status, clockOf(project), apply));
  }

  function push(only?: readonly DashboardProject[]) {
    for (const [res, { listener, project }] of streams)
      if (!only || only.includes(project))
        res.write(
          `id: ${project.store.version}\nevent: views\ndata: ${payload(listener, project)}\n\n`,
        );
  }

  function announce() {
    if (!options.alerts || loading.size) return;
    const first = projects[0]!.store;
    const now = (first.options.now ?? Date.now)();
    // The asks of all projects are announced together, so one project's pass
    // does not forget the open asks of another; with several projects each
    // names its project.
    if (
      projects.every(
        ({ store }) =>
          store.model || (several && store.snapshot.status === 'empty'),
      )
    )
      options.alerts.announce(
        projects.flatMap(({ id, store }) =>
          [
            ...(store.model?.asks ?? []),
            ...(store.views?.requests ?? []).map(
              ({ key, title, since, slug }) => ({ key, title, since, slug }),
            ),
          ].map((ask) =>
            several
              ? {
                  ...ask,
                  key: `${id}:${ask.key}`,
                  title: `[${id}] ${ask.title}`,
                  project: id,
                }
              : ask,
          ),
        ),
        now,
        projects.flatMap(({ id, store }) =>
          (store.model?.incidents ?? [])
            .filter((item) => item.state !== 'resolved')
            .map((item) => ({
              key: several ? `${id}:${item.key}` : item.key,
              title: several ? `[${id}] ${item.title}` : item.title,
              project: several ? id : undefined,
            })),
        ),
      );
    for (const { id, store } of projects) {
      if (store.snapshot.status !== 'ok') continue;
      const incident = deskLimit(store.snapshot.state);
      if (incident)
        options.alerts.announceDeskLimit(
          incident,
          new Date(now),
          several ? id : undefined,
        );
    }
  }

  const switcherData = () =>
    JSON.stringify(
      projects.map(({ store }) => [
        store.views?.needs,
        store.views?.asks,
        store.analyticsDigest,
        store.views?.tasks,
        store.views?.agents,
        store.views?.hostSlots,
        store.views?.status,
      ]),
    );
  let shared = switcherData();
  /**
   * Tells the streams what changed: those of the projects whose views changed,
   * and every stream when a project's count, cards or sessions change, since
   * the switcher, Inbox and Agents cover the installation.
   */
  function pushChanges(changed: readonly DashboardProject[]) {
    const next = switcherData();
    if (several && next !== shared) push();
    else if (changed.length) push(changed);
    shared = next;
  }
  function refresh() {
    if (options.background) {
      for (const project of projects) requestRead(project, 'refresh');
      return;
    }
    pushChanges(projects.filter(({ store }) => store.refresh()));
    announce();
  }

  function send(
    res: ServerResponse,
    status: number,
    type: string,
    body: string | Buffer,
    extra: Record<string, string> = {},
    head = false,
  ) {
    res.writeHead(status, {
      ...BASE_HEADERS,
      'Content-Type': type,
      'Content-Length': String(Buffer.byteLength(body)),
      ...extra,
    });
    res.end(head ? undefined : body);
  }

  function handle(
    listener: Listener,
    req: IncomingMessage,
    res: ServerResponse,
  ) {
    const head = req.method === 'HEAD';
    let pathname: string;
    let requested: string | null;
    let requestedSession: string | null;
    let requestedRole: string | null;
    try {
      const url = new URL(req.url ?? '/', 'http://dashboard.example');
      pathname = url.pathname;
      requested = url.searchParams.get('project');
      requestedSession = url.searchParams.get('session');
      requestedRole = url.searchParams.get('role');
    } catch {
      send(res, 400, 'text/plain; charset=utf-8', 'Bad request.\n');
      return;
    }
    const pushPost =
      req.method === 'POST' &&
      Boolean(options.alerts) &&
      POST_ROUTES.has(pathname);
    // G6 ruling B: answer and challenge routes exist ONLY on the tailnet listener.
    const askPost =
      req.method === 'POST' &&
      listener === 'tailnet' &&
      hasAnswers &&
      ASK_POST_ROUTES.has(pathname);
    // Apply runs setup with the owner's passkey: tailnet only, as answers.
    const applyPost =
      req.method === 'POST' &&
      listener === 'tailnet' &&
      projects.some(({ setupApply }) => setupApply) &&
      APPLY_POST_ROUTES.has(pathname);
    const devicePost =
      req.method === 'POST' &&
      listener === 'tailnet' &&
      Boolean(options.ownerDevices) &&
      (pathname === '/api/passkey/change' ||
        pathname === '/api/passkey/confirm');
    const chatPost =
      req.method === 'POST' &&
      listener === 'tailnet' &&
      CHAT_POST_ROUTES.has(pathname) &&
      projects.some(({ chat }) => chat?.origin);
    // Reading the setup plan again runs a command, so only the page asks.
    const setupPost =
      req.method === 'POST' && pathname === '/api/setup/refresh';
    const post =
      pushPost || askPost || applyPost || devicePost || chatPost || setupPost;
    if (req.method !== 'GET' && !head && !post) {
      send(
        res,
        405,
        'text/plain; charset=utf-8',
        'This dashboard is read-only.\n',
        { Allow: 'GET, HEAD' },
      );
      return;
    }
    const decision = canRead(listener, req.headers, options.access);
    if (!decision.ok) {
      send(
        res,
        decision.status,
        'text/plain; charset=utf-8',
        `${decision.reason}\n`,
        { 'Cache-Control': 'no-store' },
        head,
      );
      return;
    }
    if (listener === 'local' && pathname === '/healthz') {
      res.writeHead(healthy() ? 204 : 503, {
        ...BASE_HEADERS,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    const path = pathname;
    // The project a request is about: the one named, else the registry's first.
    const project =
      requested === null || (!several && !projects[0]!.id)
        ? projects[0]!
        : projects.find(({ id }) => id === requested);
    if (applyPost) {
      if (
        !project?.setupApply ||
        (requested !== null && requested !== project.id)
      ) {
        req.resume();
        send(res, 404, 'text/plain; charset=utf-8', 'Not found.\n', {
          'Cache-Control': 'no-store',
        });
        return;
      }
      void receivePasskey(path, req, res, applyTarget(project.setupApply));
      return;
    }
    if (askPost || devicePost) {
      const target =
        askPost && requested !== null && projects[0]!.id
          ? projects.find(({ id }) => id === requested)
          : project;
      if (!target) {
        req.resume();
        send(res, 404, 'text/plain; charset=utf-8', 'No such project.\n', {
          'Cache-Control': 'no-store',
        });
        return;
      }
      if (askPost && !target.answers) {
        req.resume();
        send(
          res,
          405,
          'text/plain; charset=utf-8',
          'This project is read-only.\n',
          {
            Allow: 'GET, HEAD',
            'Cache-Control': 'no-store',
          },
        );
        return;
      }
      void receivePasskey(
        path,
        req,
        res,
        askPost ? answerTarget(target.answers!, pathname) : deviceTarget(),
      );
      return;
    }
    if (chatPost) {
      const target =
        requested === null || requested === project?.id ? project : undefined;
      const chat = target?.chat;
      if (!target || !chat?.origin) {
        req.resume();
        send(
          res,
          target ? 405 : 404,
          'text/plain; charset=utf-8',
          target
            ? 'This project has no chat to send to.\n'
            : 'No such project.\n',
          target
            ? { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }
            : { 'Cache-Control': 'no-store' },
        );
        return;
      }
      void receivePasskey(path, req, res, chatTarget(chat, chat.origin));
      return;
    }
    if (pushPost) {
      void receive(listener, path, req, res);
      return;
    }
    if (setupPost) {
      req.resume();
      const noStore = { 'Cache-Control': 'no-store' };
      if (!project?.setup) {
        send(res, 404, 'text/plain; charset=utf-8', 'Not found.\n', noStore);
        return;
      }
      if (!exactOrigin(listener, req, options.tailnetOrigin)) {
        send(
          res,
          403,
          'application/json; charset=utf-8',
          JSON.stringify({
            error: 'Only the dashboard’s own page can do this.',
          }),
          noStore,
        );
        return;
      }
      void project.setup.refresh();
      send(
        res,
        202,
        'application/json; charset=utf-8',
        setupPayload(listener, project),
        noStore,
      );
      return;
    }
    const app = appFiles[path];
    if (app) {
      if (req.headers['if-none-match'] === app.etag) {
        res.writeHead(304, { ...BASE_HEADERS, ETag: app.etag });
        res.end();
        return;
      }
      send(
        res,
        200,
        app.type,
        app.body,
        { ETag: app.etag, 'Cache-Control': 'no-cache' },
        head,
      );
      return;
    }
    const fixed = STATIC[path];
    if (fixed) {
      const file = files.get(path)!;
      if (req.headers['if-none-match'] === file.etag) {
        res.writeHead(304, { ...BASE_HEADERS, ETag: file.etag });
        res.end();
        return;
      }
      send(
        res,
        200,
        fixed.type,
        file.body,
        {
          ETag: file.etag,
          'Cache-Control': 'no-cache',
        },
        head,
      );
      return;
    }
    const noStore = { 'Cache-Control': 'no-store' };
    const perProject = [
      '/',
      '/api/views',
      '/api/state',
      '/api/stream',
      '/api/goals',
      '/api/chat',
      '/api/issue',
      '/api/task',
      '/setup',
      '/api/setup',
    ];
    if (!project && perProject.includes(path)) {
      send(
        res,
        404,
        'text/plain; charset=utf-8',
        'No such project.\n',
        noStore,
        head,
      );
      return;
    }
    const store = project?.store as Store;
    switch (path) {
      case '/':
        if (!options.background) store.render();
        send(
          res,
          200,
          'text/html; charset=utf-8',
          renderShell(
            {
              config: pageConfig(listener, project!),
              views: viewsFor(listener, project!),
            },
            assetVersion,
          ),
          noStore,
          head,
        );
        return;
      case '/setup':
      case '/api/setup':
        if (!project!.setup) {
          send(
            res,
            404,
            'text/plain; charset=utf-8',
            'Not found.\n',
            noStore,
            head,
          );
          return;
        }
        if (path === '/api/setup') {
          send(
            res,
            200,
            'application/json; charset=utf-8',
            setupPayload(listener, project!),
            noStore,
            head,
          );
          return;
        }
        if (!options.background) store.render();
        send(
          res,
          200,
          'text/html; charset=utf-8',
          renderShell(
            {
              config: pageConfig(listener, project!),
              views: viewsFor(listener, project!),
            },
            assetVersion,
          ),
          noStore,
          head,
        );
        return;
      case '/api/views':
        if (!options.background) store.render();
        send(
          res,
          200,
          'application/json; charset=utf-8',
          payload(listener, project!),
          noStore,
          head,
        );
        return;
      case '/api/state':
        send(
          res,
          store.snapshot.status === 'ok' ? 200 : 503,
          'application/json; charset=utf-8',
          JSON.stringify(
            store.snapshot.status === 'ok'
              ? store.snapshot.state
              : {
                  status: store.snapshot.status,
                  ...(store.snapshot.status === 'error'
                    ? { message: store.snapshot.message }
                    : {}),
                },
          ),
          noStore,
          head,
        );
        return;
      case '/api/stream': {
        if (head) {
          send(res, 200, 'text/event-stream', '', noStore, true);
          return;
        }
        res.writeHead(200, {
          ...BASE_HEADERS,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          // Ask proxies (Tailscale Serve included) not to buffer the stream.
          'X-Accel-Buffering': 'no',
        });
        if (!options.background) store.render();
        res.write(
          `retry: 5000\nid: ${store.version}\nevent: views\ndata: ${payload(listener, project!)}\n\n`,
        );
        streams.set(res, { listener, project: project! });
        const drop = () => streams.delete(res);
        req.on('close', drop);
        res.on('error', drop);
        return;
      }
      case '/api/analytics/checks': {
        const params = new URL(req.url ?? '/', 'http://dashboard.example')
          .searchParams;
        const fromText = params.get('from') ?? '';
        const untilText = params.get('until') ?? '';
        const fromMs = Date.parse(fromText);
        const untilMs = Date.parse(untilText);
        if (
          !Number.isFinite(fromMs) ||
          !Number.isFinite(untilMs) ||
          !(fromMs < untilMs)
        ) {
          send(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Choose a valid UTC date range.' }),
            noStore,
            head,
          );
          return;
        }
        const limitParam = params.get('limit');
        let limit = 200;
        if (limitParam !== null && limitParam !== '') {
          if (!/^[1-9]\d{0,4}$/.test(limitParam)) {
            send(
              res,
              400,
              'application/json; charset=utf-8',
              JSON.stringify({ error: 'Limit must be a positive integer.' }),
              noStore,
              head,
            );
            return;
          }
          limit = Math.min(500, Number(limitParam));
        }
        const modelParam = params.get('model') ?? '';
        if (modelParam.length > 200) {
          send(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Invalid model filter.' }),
            noStore,
            head,
          );
          return;
        }
        const selectedProjects =
          requested === null || requested === ''
            ? projects
            : projects.filter(({ id }) => id === requested);
        if (
          requested !== null &&
          requested !== '' &&
          !selectedProjects.length
        ) {
          send(
            res,
            404,
            'text/plain; charset=utf-8',
            'No such project.\n',
            noStore,
            head,
          );
          return;
        }
        void serveAnalyticsChecks(
          selectedProjects,
          {
            from: fromMs,
            until: untilMs,
            model: modelParam || undefined,
            limit,
          },
          res,
          head,
        );
        return;
      }
      case '/api/issue': {
        const subject =
          new URL(req.url ?? '/', 'http://dashboard.example').searchParams.get(
            'subject',
          ) ?? '';
        if (!/^issue:[1-9]\d{0,8}$/.test(subject)) {
          send(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Name an issue as issue:N.' }),
            noStore,
            head,
          );
          return;
        }
        void serveTask(project!, Number(subject.slice(6)), res, head, true);
        return;
      }
      case '/api/task': {
        const n = prNumber(
          new URL(req.url ?? '/', 'http://dashboard.example').searchParams.get(
            'subject',
          ) ?? '',
        );
        if (n === null) {
          send(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Name a pull request as pr:N.' }),
            noStore,
            head,
          );
          return;
        }
        void serveTask(project!, n, res, head);
        return;
      }
      case '/api/goals': {
        if (requested !== null && requested !== project!.id) {
          send(
            res,
            404,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Unknown project.' }),
            noStore,
            head,
          );
          return;
        }
        const params = new URL(req.url ?? '/', 'http://dashboard.example')
          .searchParams;
        const unavailable = () =>
          send(
            res,
            503,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Goals unavailable.' }),
            noStore,
            head,
          );
        const chat = project!.chat;
        if (!chat?.goals) return unavailable();
        void chat
          .goals({ goal: params.get('goal'), pull: params.get('pull') })
          .then(
            (result) =>
              send(
                res,
                result.status,
                'application/json; charset=utf-8',
                JSON.stringify(result.body),
                noStore,
                head,
              ),
            unavailable,
          );
        return;
      }
      case '/api/chat':
        if (project!.chat) {
          void serveChat(
            listener,
            project!,
            project!.chat,
            requestedRole ?? '',
            requestedSession ?? undefined,
            res,
            head,
          );
          return;
        }
        send(
          res,
          404,
          'text/plain; charset=utf-8',
          'Not found.\n',
          noStore,
          head,
        );
        return;
      case '/api/passkey/config':
        if (listener === 'tailnet' && options.ownerDevices) {
          const result = options.ownerDevices.config();
          send(
            res,
            result.status,
            'application/json; charset=utf-8',
            JSON.stringify(result.body),
            noStore,
            head,
          );
          return;
        }
        send(
          res,
          404,
          'text/plain; charset=utf-8',
          'Not found.\n',
          noStore,
          head,
        );
        return;
      case '/api/push/key':
        if (options.alerts) {
          send(
            res,
            200,
            'application/json; charset=utf-8',
            JSON.stringify({ publicKey: options.alerts.keys.publicKey }),
            noStore,
            head,
          );
          return;
        }
      // falls through: without alerts there is no key
      default:
        send(
          res,
          404,
          'text/plain; charset=utf-8',
          'Not found.\n',
          noStore,
          head,
        );
    }
  }

  /** A device turning alerts on or off: same-origin JSON, small, checked. */
  async function receive(
    listener: Listener,
    path: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) {
    const json = (status: number, value: unknown) =>
      send(
        res,
        status,
        'application/json; charset=utf-8',
        JSON.stringify(value),
        {
          'Cache-Control': 'no-store',
        },
      );
    if (!sameOrigin(listener, req)) {
      req.resume();
      return json(403, { error: 'Only the dashboard’s own page can do this.' });
    }
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      req.resume();
      return json(415, { error: 'Send JSON.' });
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, BODY_LIMIT)).toString('utf8'));
    } catch (error) {
      return (error as Error).message === 'too large'
        ? json(413, { error: 'Too large.' })
        : json(400, { error: 'Not JSON.' });
    }
    const alerts = options.alerts!;
    if (path === '/api/push/unsubscribe') {
      const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
      if (typeof endpoint !== 'string')
        return json(400, { error: 'No endpoint.' });
      alerts.unsubscribe(endpoint);
      return json(200, { ok: true });
    }
    const read = readSubscription(body);
    if (!read.ok) return json(400, { error: read.reason });
    if (alerts.subscribe(read.subscription) === 'full')
      return json(409, {
        error: 'Alerts are on for too many devices already.',
      });
    return json(201, { ok: true });
  }

  /** What a passkey write route checks its request against, and answers it with. */
  interface PasskeyTarget {
    /** The configured tailnet origin the request's Origin must be. */
    origin: string;
    refuse: (route: string, status: number, reason: string) => void;
    /** The largest body the route reads. */
    limit: number;
    answer: (path: string, body: unknown) => Promise<ApiResult>;
    /** What the owner reads when the route's process could not answer. */
    unavailable: string;
    /** The refusal log's reason for that. */
    failure: string;
  }

  const answerTarget = (
    answers: AnswerRoutes,
    pathname: string,
  ): PasskeyTarget => ({
    origin: answers.origin,
    refuse: pathname.startsWith('/api/ask/batch/')
      ? batches.log
      : answers.recordRefusal.bind(answers),
    limit: pathname.startsWith('/api/ask/batch/') ? 64 * 1024 : BODY_LIMIT,
    unavailable:
      'Owner passkey state could not be verified. Check the `crewmill doctor` report.',
    failure: 'owner passkey state could not be verified',
    answer: async (path, body) => {
      if (path === '/api/ask/batch/challenge')
        return batches.challenge(answers.origin, body);
      if (path === '/api/ask/batch/answer') {
        const response = await batches.answer(answers.origin, body);
        if (response.status === 200) refresh();
        return response;
      }
      if (path === '/api/ask/challenge') return answers.issueChallenge(body);
      const result = await answers.submitAnswer(body);
      if (result.status === 200) refresh();
      return result;
    },
  });

  const deviceTarget = (): PasskeyTarget => {
    const devices = options.ownerDevices!;
    return {
      origin: devices.origin,
      refuse: deviceRefusal,
      limit: BODY_LIMIT,
      unavailable:
        'Owner passkey state could not be verified. Check the `crewmill doctor` report.',
      failure: 'owner passkey state could not be verified',
      answer: async (path, body) =>
        path === '/api/passkey/change'
          ? devices.issue(body)
          : devices.submit(body),
    };
  };

  const applyTarget = (apply: SetupApply): PasskeyTarget => ({
    origin: apply.origin,
    refuse: apply.recordRefusal,
    limit: BODY_LIMIT,
    unavailable:
      'Owner passkey state could not be verified. Check the `crewmill doctor` report.',
    failure: 'owner passkey state could not be verified',
    answer: async (path, body) =>
      path === '/api/setup/preview'
        ? apply.preview(body)
        : path === '/api/setup/apply/challenge'
          ? apply.issueChallenge(body)
          : apply.submit(body),
  });

  const chatTarget = (chat: ChatRoutes, origin: string): PasskeyTarget => ({
    origin,
    refuse: chat.recordRefusal.bind(chat),
    limit: CHAT_BODY_LIMIT,
    unavailable: 'The project could not take the message. Try again.',
    failure: 'the project chat process could not answer',
    answer: (path, body) =>
      path === '/api/chat/challenge'
        ? chat.issueChallenge(body)
        : chat.submit(body),
  });

  /** Passkey writes require the tailnet listener, configured Origin and bounded JSON. */
  async function receivePasskey(
    path: string,
    req: IncomingMessage,
    res: ServerResponse,
    target: PasskeyTarget,
  ) {
    const { origin, refuse } = target;
    const json = (status: number, value: unknown) =>
      send(
        res,
        status,
        'application/json; charset=utf-8',
        JSON.stringify(value),
        { 'Cache-Control': 'no-store' },
      );
    // G6 ruling B: compare Origin strictly against configured tailnet origin, never Host.
    if (req.headers.origin !== origin) {
      req.resume();
      refuse(path, 403, 'origin mismatch');
      return json(403, {
        error: 'Only the dashboard’s tailnet page can do this.',
      });
    }
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      req.resume();
      refuse(path, 415, 'non-json content-type');
      return json(415, { error: 'Send JSON.' });
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, target.limit)).toString('utf8'));
    } catch (error) {
      if ((error as Error).message === 'too large') {
        refuse(path, 413, 'body too large');
        return json(413, { error: 'Too large.' });
      }
      refuse(path, 400, 'invalid json');
      return json(400, { error: 'Not JSON.' });
    }
    try {
      const result = await target.answer(path, body);
      return json(result.status, result.body);
    } catch {
      refuse(path, 503, target.failure);
      return json(503, { error: target.unavailable });
    }
  }

  /** On-demand check-run evidence for the Analytics dialog, streamed from events.jsonl. */
  async function serveAnalyticsChecks(
    targets: readonly DashboardProject[],
    filter: { from: number; until: number; model?: string; limit: number },
    res: ServerResponse,
    head: boolean,
  ) {
    const noStore = { 'Cache-Control': 'no-store' };
    try {
      // Match ui/analytics.ts: one latest snapshot per repository slug.
      // Capture summary and state synchronously before any await.
      const latest = new Map<
        string,
        {
          project: DashboardProject;
          summary: NonNullable<NonNullable<Store['views']>['analytics']>;
          state: NonNullable<Store['state']>;
        }
      >();
      for (const one of targets) {
        const summary = one.store.views?.analytics;
        const state = one.store.state;
        if (
          !summary ||
          !state ||
          summary.unavailable.includes('repository') ||
          summary.unavailable.includes('events')
        )
          continue;
        const key = summary.repo.toLowerCase();
        const previous = latest.get(key);
        if (
          !previous ||
          Date.parse(previous.summary.asOf) < Date.parse(summary.asOf)
        )
          latest.set(key, { project: one, summary, state });
      }
      const checks: Check[] = [];
      let total = 0;
      for (const { project: one, summary, state } of latest.values()) {
        const pulls = filter.model
          ? new Set(
              summary.landings
                .filter((l) => l.model === filter.model)
                .map((l) => l.number),
            )
          : undefined;
        const asOfMs = Date.parse(summary.asOf);
        const now = new Date(
          Number.isFinite(asOfMs)
            ? asOfMs
            : (one.store.options.now ?? Date.now)(),
        );
        const rows = await readAnalyticsChecks(
          one.store.options.logPath,
          state as unknown as Fold,
          summary.project,
          summary.repo,
          now,
          { from: filter.from, until: filter.until, pulls },
        );
        total += rows.length;
        for (const row of rows) {
          if (checks.length >= filter.limit) break;
          checks.push(row);
        }
      }
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({
          checks,
          total,
          truncated: total > checks.length,
        }),
        noStore,
        head,
      );
    } catch {
      send(
        res,
        503,
        'application/json; charset=utf-8',
        JSON.stringify({
          error: 'The event log could not be read. Try again.',
        }),
        noStore,
        head,
      );
    }
  }

  /** A pull request's timeline, read from the project's whole event log. */
  async function serveTask(
    project: DashboardProject,
    n: number,
    res: ServerResponse,
    head: boolean,
    issue = false,
  ) {
    const noStore = { 'Cache-Control': 'no-store' };
    const store = project.store;
    try {
      const row = store.views?.tasks?.rows.find((item) => item.n === n);
      const timeline = issue
        ? row &&
          (await readIssueHistory(store.options.logPath, row, store.state))
        : buildTimeline(
            n,
            await readTaskEvents(store.options.logPath, n),
            store.state,
            store.options.repository ?? store.state?.repository,
          );
      if (!timeline) {
        send(
          res,
          404,
          'application/json; charset=utf-8',
          JSON.stringify({ error: `Nothing is recorded on #${n}.` }),
          noStore,
          head,
        );
        return;
      }
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify(timeline),
        noStore,
        head,
      );
    } catch {
      send(
        res,
        503,
        'application/json; charset=utf-8',
        JSON.stringify({
          error: 'The event log could not be read. Try again.',
        }),
        noStore,
        head,
      );
    }
  }

  /** The conversation with a role, as the chat log shows it. */
  async function serveChat(
    listener: Listener,
    project: DashboardProject,
    chat: ChatRoutes,
    role: string,
    session: string | undefined,
    res: ServerResponse,
    head: boolean,
  ) {
    const noStore = { 'Cache-Control': 'no-store' };
    let body: string;
    let status = 200;
    try {
      const view = await chat.view(role.slice(0, 64), session);
      body = JSON.stringify({
        ...view,
        // A message goes only where the tailnet page can confirm it.
        sendable:
          listener === 'tailnet' &&
          Boolean(chat.origin) &&
          session === undefined &&
          !view.problem &&
          (view.runtime === 'standalone' ||
            (view.runtime === 'paseo' && Boolean(view.latest))) &&
          Boolean(view.session) &&
          view.session?.status !== 'archived',
      });
    } catch {
      status = 503;
      body = JSON.stringify({
        error: 'The project’s conversation could not be read. Try again.',
      });
    }
    send(res, status, 'application/json; charset=utf-8', body, noStore, head);
  }

  async function listen(ports: { local: number; tailnet: number }) {
    const bound = { local: 0, tailnet: 0 };
    for (const listener of ['local', 'tailnet'] as const) {
      const server = createServer((req, res) => handle(listener, req, res));
      // Streams stay open; only idle keep-alive sockets time out.
      server.requestTimeout = 0;
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(ports[listener], '127.0.0.1', () => resolve());
      });
      const address = server.address();
      bound[listener] =
        typeof address === 'object' && address ? address.port : 0;
      if (listener === 'local') options.access.localPort = bound.local;
    }
    const directories = [
      ...(options.watchDir ? [options.watchDir] : []),
      ...(options.watchDirs ?? []),
    ];
    for (const dir of new Set(directories.map((path) => resolve(path)))) {
      const watched = projects.filter(
        ({ store }) => dirname(resolve(store.options.statePath)) === dir,
      );
      try {
        const watcher = watch(dir, (_, name) => {
          if (
            !name ||
            [
              'state.json',
              'events.jsonl',
              'task-costs.json',
              'review-sessions.json',
              'review-sessions-archive.jsonl',
              'truth-latest.json',
              'collect-schedule',
            ].includes(name)
          ) {
            if (!options.background) refresh();
            else for (const project of watched) requestRead(project, 'refresh');
          }
        });
        watcher.on('error', () => undefined);
        watchers.push(watcher);
      } catch {
        // The directory may not exist yet; the poll below covers it.
      }
    }
    timers.push(setInterval(refresh, options.pollMs ?? 2000));
    timers.push(
      setInterval(() => {
        if (options.background) {
          for (const project of projects) requestRead(project, 'tick');
        } else pushChanges(projects.filter(({ store }) => store.render()));
      }, options.tickMs ?? 30_000),
    );
    timers.push(
      setInterval(() => {
        for (const res of streams.keys()) res.write(': keep-alive\n\n');
      }, options.heartbeatMs ?? 25_000),
    );
    for (const timer of timers) timer.unref();
    return bound;
  }

  async function close() {
    closing = true;
    for (const reader of readers.values()) reader.removeAllListeners('message');
    for (const timer of timers) clearInterval(timer);
    for (const watcher of watchers) watcher.close();
    for (const res of streams.keys()) res.end();
    streams.clear();
    await Promise.all(
      [...readers.values()].map((reader) => reader.terminate()),
    );
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  }

  return {
    handle,
    listen,
    refresh,
    close,
    get streams() {
      return streams.size;
    },
  };
}

const POST_ROUTES = new Set(['/api/push/subscribe', '/api/push/unsubscribe']);
const ASK_POST_ROUTES = new Set([
  '/api/ask/challenge',
  '/api/ask/answer',
  '/api/ask/batch/challenge',
  '/api/ask/batch/answer',
]);
const APPLY_POST_ROUTES = new Set([
  '/api/setup/preview',
  '/api/setup/apply/challenge',
  '/api/setup/apply',
]);
const CHAT_POST_ROUTES = new Set(['/api/chat/challenge', '/api/chat/send']);

/**
 * Whether a request comes from the dashboard's own page: its Origin names the
 * host it was sent to, over the scheme that listener serves (https through
 * Tailscale Serve, http on this Mac). Browsers always send Origin on a POST.
 */
export function sameOrigin(listener: Listener, req: IncomingMessage) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const scheme = listener === 'tailnet' ? 'https:' : 'http:';
  const hostName = host.trim().toLowerCase().replace(/:\d+$/, '');
  return url.protocol === scheme && url.hostname.toLowerCase() === hostName;
}

/**
 * Whether a request comes from this listener's own page, port included: on
 * this Mac another local server's page shares the host name but not the port,
 * and on the tailnet the configured origin is the page's when it is set.
 */
export function exactOrigin(
  listener: Listener,
  req: IncomingMessage,
  tailnetOrigin?: string,
) {
  const origin = req.headers.origin;
  const host = req.headers.host?.trim().toLowerCase();
  if (!origin || !host) return false;
  if (listener === 'tailnet' && tailnetOrigin) return origin === tailnetOrigin;
  return (
    origin.toLowerCase() ===
    `${listener === 'tailnet' ? 'https' : 'http'}://${host}`
  );
}

/** Reads a request body, refusing more than `limit` bytes. */
function readBody(req: IncomingMessage, limit: number) {
  return new Promise<Buffer>((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners('data');
        req.resume();
        fail(new Error('too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks)));
    req.on('error', fail);
  });
}

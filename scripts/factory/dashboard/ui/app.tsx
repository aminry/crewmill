import { projectQuery } from './api.ts';
/**
 * The dashboard's shell: the bar with the views, the project, the command
 * palette, the theme, phone alerts, passkeys and the lead chat; the open view;
 * and the panels (chat, a pull request's timeline, passkeys). On a phone the
 * views move to a tab bar at the bottom.
 *
 * Views are addressed by the hash (`#inbox`, `#control`, `#agents`, `#plan`,
 * `#activity`; the earlier `#brief`, `#landing`, `#log` and `#chat` still
 * work), the setup page by its path (`/setup`), a pull request's timeline by
 * `#pr-N`, and an ask's card by `#ask-<slug>`.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'preact/hooks';
import {
  Activity,
  ChartColumn,
  Command,
  GitFork,
  GitPullRequest,
  Inbox,
  KeyRound,
  ListChecks,
  MessagesSquare,
  Moon,
  PanelsTopLeft,
  Search,
  Sun,
  X,
  Users,
  type LucideIcon,
} from './icons.ts';
import { AnalyticsView } from './metrics.tsx';
import { ActivityView } from './activity.tsx';
import { AlertsButton } from './alerts.tsx';
import { Chat } from './chat.tsx';
import { AgentsView } from './agents.tsx';
import { Dialog } from './dialog.tsx';
import { Tasks, RoomLinks } from './tasks.tsx';
import { ControlView } from './control.tsx';
import type { Boot, PageConfig, ViewData } from './data.ts';
import { InboxView, useAnswerDrafts } from './inbox.tsx';
import { useLive } from './live.ts';
import { ClockContext, PageHead } from './parts.tsx';
import { PasskeysPanel } from './passkeys.tsx';
import { GoalsPage } from './goals.tsx';
import { PlanView } from './plan.tsx';
import { SetupView } from './setup.tsx';
import { TimelineBody, useTimeline } from './timeline.tsx';

export type Route =
  | 'inbox'
  | 'control'
  | 'tasks'
  | 'analytics'
  | 'agents'
  | 'plan'
  | 'activity'
  | 'setup';

const TABS: { id: Route; label: string; icon: LucideIcon }[] = [
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'control', label: 'Control room', icon: PanelsTopLeft },
  { id: 'agents', label: 'Agents', icon: Users },
  { id: 'plan', label: 'Plan', icon: GitFork },
  { id: 'activity', label: 'Activity', icon: Activity },
  { id: 'analytics', label: 'Analytics', icon: ChartColumn },
  { id: 'setup', label: 'Setup', icon: ListChecks },
];

const ALIASES: Record<string, Route> = {
  brief: 'inbox',
  landing: 'control',
  log: 'activity',
};

/** Where the address points: the view, and a panel to open over it. */
export function parseLocation(path: string, hash: string) {
  const name = hash.replace(/^#/, '');
  if (path === '/setup') return { route: 'setup' as Route };
  const issue = /^tasks\/([^/]*)\/([1-9]\d{0,8})$/.exec(name);
  if (issue)
    return {
      route: 'tasks' as const,
      issue: { project: issue[1]!, n: Number(issue[2]) },
    };
  if (name === 'tasks') return { route: 'tasks' as const };
  const pr = /^pr-(\d{1,9})$/.exec(name);
  if (pr) return { route: 'control' as Route, task: `pr:${pr[1]}` };
  const draft = /^chat\/issue-([1-9]\d{0,8})$/.exec(name);
  if (draft) return { route: 'inbox' as Route, chat: true, draft: draft[1] };
  if (name === 'chat') return { route: 'inbox' as Route, chat: true };
  if (name.startsWith('ask-')) return { route: 'inbox' as Route, ask: name };
  if (name === 'plan/goals' || name.startsWith('plan/goal-'))
    return { route: 'plan' as const };
  const route = (ALIASES[name] ?? name) as Route;
  return {
    route: TABS.some((tab) => tab.id === route && route !== 'setup')
      ? route
      : ('inbox' as Route),
  };
}

/** A view's address on this page. */
export const hrefOf = (route: Route, config: PageConfig) =>
  route === 'setup'
    ? `/setup${projectQuery(config)}`
    : `/${projectQuery(config)}#${route}`;

type Theme = 'light' | 'dark';
const systemTheme = (): Theme =>
  matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
/** The owner's pick, else the device's. */
export function savedTheme(): Theme {
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Storage can be off; the device's theme stands.
  }
  return systemTheme();
}

function Brand({ config }: { config: PageConfig }) {
  return (
    <a class="brand" href={hrefOf('inbox', config)}>
      <svg
        class="lucide"
        viewBox="0 0 40 40"
        fill="none"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path
          d="M31 21 30 33 6 34 5 8 29 6 30 12 M6 9 7 32 28 33"
          stroke="var(--ink)"
          stroke-width="2.6"
        />
        <path
          d="m14 23 22-8m-8-4 9 4-5 9"
          stroke="var(--accent)"
          stroke-width="3"
        />
      </svg>
      <span class="name">{config.project ?? config.product}</span>
      <span class="room">Factory</span>
    </a>
  );
}

function Fresh({ views, connected }: { views: ViewData; connected: boolean }) {
  return (
    <span
      class={`fresh${views.fresh.late ? ' late' : ''}${connected ? '' : ' down'}`}
      title={`${connected ? 'Live' : 'Reconnecting'} · ${views.fresh.text}`}
    >
      <span class="live" aria-hidden="true" />
      <span class="conn">{connected ? 'Live' : 'Reconnecting'}</span>
      <span class="text"> · {views.fresh.text}</span>
    </span>
  );
}

interface Command {
  id: string;
  label: string;
  hint?: string;
  icon: LucideIcon;
  run: () => void;
}

function Palette({
  commands,
  onClose,
}: {
  commands: Command[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = commands.filter((command) =>
    words.every((word) =>
      `${command.label} ${command.hint ?? ''}`.toLowerCase().includes(word),
    ),
  );
  const pick = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };
  return (
    <div class="palette">
      <label class="sr-only" for="palette-input">
        Find a view, a pull request or an ask
      </label>
      <input
        id="palette-input"
        autoFocus
        autoComplete="off"
        placeholder="Find a view, a pull request or an ask"
        value={query}
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={
          shown[index] ? `cmd-${shown[index]!.id}` : undefined
        }
        onInput={(e) => {
          setQuery(e.currentTarget.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setIndex((i) =>
              shown.length ? (i + step + shown.length) % shown.length : 0,
            );
          } else if (e.key === 'Enter') {
            e.preventDefault();
            pick(shown[index]);
          }
        }}
      />
      <ul id="palette-list" role="listbox" aria-label="Commands">
        {shown.length ? (
          shown.map((command, i) => {
            const Icon = command.icon;
            return (
              <li key={command.id}>
                <button
                  type="button"
                  id={`cmd-${command.id}`}
                  role="option"
                  aria-selected={i === index}
                  tabIndex={-1}
                  onMouseMove={() => setIndex(i)}
                  onClick={() => pick(command)}
                >
                  <Icon aria-hidden="true" />
                  <span>{command.label}</span>
                  {command.hint ? <small>{command.hint}</small> : null}
                </button>
              </li>
            );
          })
        ) : (
          <li class="empty">Nothing matches.</li>
        )}
      </ul>
    </div>
  );
}

function TimelinePanel({
  subject,
  chat,
  onClose,
}: {
  subject: string;
  chat: boolean;
  onClose: () => void;
}) {
  const { timeline, error } = useTimeline(subject);
  return (
    <>
      <div class="panel-head">
        <GitPullRequest aria-hidden="true" />
        <h2>
          {timeline
            ? `#${timeline.n} ${timeline.title}`
            : `#${subject.replace(/^pr:/, '')}`}
        </h2>
        <button
          type="button"
          class="quiet"
          aria-label="Close"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <div class="panel-body">
        {timeline ? (
          <TimelineBody timeline={timeline} chat={chat} />
        ) : (
          <p class="empty">{error || 'Loading the timeline…'}</p>
        )}
      </div>
    </>
  );
}

export function issueDraft(
  views: Pick<ViewData, 'tasks'>,
  n: string,
  project?: string,
) {
  const repo = views.tasks?.repository;
  const link = repo
    ? 'https://github.com/' + repo + '/issues/' + n
    : location.origin +
      location.pathname +
      location.search +
      '#tasks/' +
      encodeURIComponent(views.tasks?.project ?? project ?? '') +
      '/' +
      n;
  return link + ' ';
}

export function App({ boot }: { boot: Boot }) {
  const { config } = boot;
  const review = useAnswerDrafts();
  const live = useLive(boot.views);
  const { views } = live;
  const start = parseLocation(location.pathname, location.hash);
  const [route, setRoute] = useState<Route>(start.route);
  const [issue, setIssue] = useState(start.issue);
  const [task, setTask] = useState<string | null>(start.task ?? null);
  const [draftIssue, setDraftIssue] = useState(start.draft);
  const [chatOpen, setChatOpen] = useState(Boolean(start.chat && config.chat));
  const [keysOpen, setKeysOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>(savedTheme);
  const main = useRef<HTMLElement>(null);
  /** The items the open view showed, and which view that was. */
  const keys = useRef<{ route: Route; shown: Set<string> } | null>(null);

  // The address changes the view; the browser's back and forward work.
  useEffect(() => {
    const follow = () => {
      const next = parseLocation(location.pathname, location.hash);
      setRoute(next.route);
      setIssue(next.issue);
      setTask(next.task ?? null);
      if (next.chat && config.chat) {
        setDraftIssue(next.draft);
        setChatOpen(true);
      } else {
        setDraftIssue(undefined);
        setChatOpen(false);
      }
    };
    addEventListener('hashchange', follow);
    addEventListener('popstate', follow);
    return () => {
      removeEventListener('hashchange', follow);
      removeEventListener('popstate', follow);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => {
      try {
        if (localStorage.getItem('theme')) return;
      } catch {
        // Storage off: follow the device.
      }
      setTheme(systemTheme());
    };
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, [theme]);

  // An ask's address scrolls to its card once it is there.
  useEffect(() => {
    if (!start.ask) return;
    document.getElementById(start.ask)?.scrollIntoView({ block: 'start' });
  }, []);

  // Cmd-K or Ctrl-K opens the palette from anywhere.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);

  // New items rise in; redraws of known items do not.
  useLayoutEffect(() => {
    const root = main.current;
    if (!root) return;
    const now = new Set(
      [...root.querySelectorAll<HTMLElement>('[data-key]')].map(
        (el) => el.dataset.key!,
      ),
    );
    const before = keys.current;
    keys.current = { route, shown: now };
    // A view just opened shows what it has; nothing in it is new.
    if (!before || before.route !== route) return;
    for (const el of root.querySelectorAll<HTMLElement>('[data-key]')) {
      if (before.shown.has(el.dataset.key!)) continue;
      el.classList.add('rise');
      setTimeout(() => el.classList.remove('rise'), 4000);
    }
  }, [views.version, route]);

  function go(next: Route) {
    const href = hrefOf(next, config);
    if (next === 'setup' || route === 'setup')
      history.pushState(null, '', href);
    else history.pushState(null, '', `#${next}`);
    setRoute(next);
    setIssue(undefined);
    setTask(null);
    scrollTo(0, 0);
  }

  function openTask(subject: string) {
    setIssue(undefined);
    setTask(subject);
    const n = subject.replace(/^pr:/, '');
    if (location.hash !== `#pr-${n}`) history.pushState(null, '', `#pr-${n}`);
  }

  function closeTask() {
    setTask(null);
    if (location.hash.startsWith('#pr-'))
      history.pushState(null, '', `#${route}`);
  }

  function closeChat() {
    setChatOpen(false);
    setDraftIssue(undefined);
    if (location.hash.startsWith('#chat/issue-'))
      history.replaceState(null, '', '#inbox');
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem('theme', next);
    } catch {
      // The pick lasts this page only.
    }
    setTheme(next);
  }

  const tabs = TABS.filter((tab) => tab.id !== 'setup' || config.setup);
  const model = views.model;

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = tabs.map((tab) => ({
      id: `view-${tab.id}`,
      label: `Go to ${tab.label}`,
      icon: tab.icon,
      run: () => go(tab.id),
    }));
    for (const [id, label] of [
      ['tasks', 'Tasks'],
      ['control', 'Delivery'],
    ] as const)
      list.push({
        id,
        label: 'Control room: ' + label,
        icon: PanelsTopLeft,
        run: () => go(id),
      });
    if (config.chat)
      list.push({
        id: 'chat',
        label: 'Open the lead chat',
        icon: MessagesSquare,
        run: () => setChatOpen(true),
      });
    list.push({
      id: 'theme',
      label: theme === 'dark' ? 'Use the light theme' : 'Use the dark theme',
      icon: theme === 'dark' ? Sun : Moon,
      run: toggleTheme,
    });
    if (config.passkeys)
      list.push({
        id: 'passkeys',
        label: 'Manage owner passkeys',
        icon: KeyRound,
        run: () => setKeysOpen(true),
      });
    list.push({
      icon: GitFork,
      id: 'goals',
      label: 'Goals',
      hint: 'Plan',
      run: () => {
        location.hash = 'plan/goals';
      },
    });
    for (const ask of views.asks)
      list.push({
        id: `ask-${ask.slug}`,
        label: ask.title,
        hint: `Ask from ${ask.from}`,
        icon: Inbox,
        run: () => {
          go('inbox');
          requestAnimationFrame(() =>
            document
              .getElementById(`ask-${ask.slug}`)
              ?.scrollIntoView({ block: 'start' }),
          );
        },
      });
    const prs = new Map<string, string>();
    for (const pr of [...(model?.queue ?? []), ...(model?.blocked ?? [])])
      prs.set(pr.key, `#${pr.n} ${pr.title}`);
    for (const station of model?.rail ?? [])
      for (const item of station.tickets)
        if (item.type === 'pr')
          prs.set(item.pr.key, `#${item.pr.n} ${item.pr.title}`);
    for (const [key, label] of prs)
      list.push({
        id: key.replace(':', '-'),
        label,
        hint: 'Timeline',
        icon: GitPullRequest,
        run: () => openTask(key),
      });
    return list;
  }, [views.version, theme, route]);

  const tailnetChat =
    config.tailnetOrigin !== undefined
      ? `${config.tailnetOrigin}/${projectQuery(config)}#chat`
      : undefined;

  let body;
  if (route === 'setup' && config.setup)
    body = <SetupView interactive={config.listener === 'tailnet'} />;
  else if (
    route === 'agents' &&
    (views.projects?.length || views.status === 'ok')
  )
    body = <AgentsView views={views} />;
  else if (route === 'analytics')
    body = (
      <AnalyticsView
        views={views}
        current={config.project}
        connected={live.connected}
      />
    );
  else if (route === 'tasks')
    body = (
      <Tasks
        views={views}
        config={config}
        connected={live.connected}
        issue={issue}
      />
    );
  else if (views.status !== 'ok' || !model)
    body = (
      <div class="empty-view">
        <PageHead
          title={
            views.status === 'error'
              ? 'The factory’s state can’t be read.'
              : (views.message ?? 'No data yet.')
          }
        />
        <p>
          {views.status === 'error'
            ? `${views.message}. The page tries again by itself.`
            : views.message
              ? ''
              : 'The factory’s collector hasn’t written its state yet. This page fills in by itself once it does.'}
        </p>
      </div>
    );
  else if (route === 'control')
    body = <ControlView views={views} open={openTask} />;
  else if (route === 'plan')
    body = <PlanTabs config={config} views={views} open={openTask} />;
  else if (route === 'activity')
    body = <ActivityView views={views} open={openTask} />;
  else body = <InboxView views={views} setup={config.setup} review={review} />;
  // An installation with several projects has a project select in the bar.
  const several = (views.projects?.length ?? 0) > 1;

  const inboxCount = views.inboxAsks
    ? views.inboxAsks.length + (views.requests?.length ?? 0)
    : views.needs;
  return (
    <ClockContext.Provider value={{ now: live.now, timeZone: views.timeZone }}>
      <header class={several ? 'bar several' : 'bar'}>
        <Brand config={config} />
        {several && route !== 'agents' ? (
          <select
            class="project-pick"
            aria-label="Project"
            value={config.project}
            onChange={(e) => {
              location.href = `${route === 'setup' ? '/setup' : '/'}?project=${encodeURIComponent(e.currentTarget.value)}${route === 'tasks' ? '#tasks' : ''}`;
            }}
          >
            {views.projects!.map((one) => (
              <option value={one.id}>
                {one.id}
                {one.needs ? ` (${one.needs} waiting)` : ''}
              </option>
            ))}
          </select>
        ) : null}
        <nav class="tabs" aria-label="Sections">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <a
                href={hrefOf(tab.id, config)}
                aria-current={
                  (route === 'tasks' ? 'control' : route) === tab.id
                    ? 'page'
                    : undefined
                }
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                  e.preventDefault();
                  go(tab.id);
                }}
              >
                <Icon aria-hidden="true" />
                <span>{tab.label}</span>
                {tab.id === 'inbox' && inboxCount ? (
                  <span
                    class="count"
                    aria-label={`${inboxCount} ${inboxCount === 1 ? 'item' : 'items'}`}
                  >
                    {inboxCount}
                  </span>
                ) : null}
              </a>
            );
          })}
        </nav>
        <div class="tools">
          <Fresh views={views} connected={live.connected} />
          <button
            type="button"
            aria-label="Commands"
            aria-keyshortcuts="Meta+K Control+K"
            title="Find (Cmd-K)"
            onClick={() => setPaletteOpen(true)}
          >
            <Search aria-hidden="true" />
            <span class="kbd">
              <Command aria-hidden="true" class="inline-icon" />K
            </span>
          </button>
          <button
            type="button"
            aria-label={
              theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'
            }
            title="Theme"
            onClick={toggleTheme}
          >
            {theme === 'dark' ? (
              <Sun aria-hidden="true" />
            ) : (
              <Moon aria-hidden="true" />
            )}
          </button>
          {config.alerts ? <AlertsButton /> : null}
          {config.passkeys ? (
            <button
              type="button"
              aria-label="Passkeys"
              title="Passkeys"
              onClick={() => setKeysOpen(true)}
            >
              <KeyRound aria-hidden="true" />
              <span class="label">Passkeys</span>
            </button>
          ) : null}
          {config.chat ? (
            <button
              type="button"
              class="primary"
              aria-label="Lead chat"
              onClick={() => setChatOpen(true)}
            >
              <MessagesSquare aria-hidden="true" />
              <span class="label">Lead chat</span>
            </button>
          ) : null}
        </div>
      </header>
      <main
        ref={main}
        class={route === 'inbox' || route === 'setup' ? 'narrow' : ''}
      >
        {route === 'control' ? <RoomLinks tasks={false} /> : null}
        {body}
      </main>
      <Dialog
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        class="modal"
        label="Commands"
      >
        <Palette commands={commands} onClose={() => setPaletteOpen(false)} />
      </Dialog>
      <Dialog
        open={task !== null}
        onClose={closeTask}
        class="panel"
        label="Timeline"
      >
        {task ? (
          <TimelinePanel
            subject={task}
            chat={Boolean(config.chat)}
            onClose={closeTask}
          />
        ) : null}
      </Dialog>
      {config.chat ? (
        <Dialog
          dock
          open={chatOpen}
          onClose={closeChat}
          class="panel chat-panel"
          label="Chat"
        >
          <div class="panel-head">
            <MessagesSquare aria-hidden="true" />
            <h2 tabIndex={-1} autoFocus>
              {config.project ?? config.product} · Chat
            </h2>
            <button
              type="button"
              class="quiet"
              aria-label="Close"
              onClick={closeChat}
            >
              <X aria-hidden="true" />
            </button>
          </div>
          <div class="panel-body chat-body">
            <Chat
              key={config.project + '/' + draftIssue}
              repository={views.tasks?.repository}
              initialText={
                draftIssue ? issueDraft(views, draftIssue, config.project) : ''
              }
              active={chatOpen}
              send={config.chat.send}
              tailnetUrl={
                draftIssue && tailnetChat
                  ? tailnetChat + '/issue-' + draftIssue
                  : tailnetChat
              }
            />
          </div>
        </Dialog>
      ) : null}
      {config.passkeys ? (
        <Dialog
          open={keysOpen}
          onClose={() => setKeysOpen(false)}
          class="panel"
          label="Passkeys"
        >
          <PasskeysPanel onClose={() => setKeysOpen(false)} />
        </Dialog>
      ) : null}
    </ClockContext.Provider>
  );
}

function PlanTabs({
  views,
  open,
  config,
}: {
  config: PageConfig;
  views: ViewData;
  open: (subject: string) => void;
}) {
  const [goals, setGoals] = useState(location.hash === '#plan/goals');
  useEffect(() => {
    const sync = () => setGoals(location.hash === '#plan/goals');
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  return (
    <>
      <nav class="goal-toolbar" aria-label="Plan sections">
        <a
          aria-current={!goals ? 'page' : undefined}
          href="#plan"
          onClick={() => setGoals(false)}
        >
          Waves and epics
        </a>
        <a aria-current={goals ? 'page' : undefined} href="#plan/goals">
          Goals
        </a>
      </nav>
      {goals ? (
        <GoalsPage config={config} views={views} open={open} />
      ) : (
        <PlanView views={views} />
      )}
    </>
  );
}

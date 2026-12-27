/**
 * Phone alerts for new "Needs you" items and desk usage-limit incidents. Each owner ask is announced once,
 * to every device that turned alerts on, with its title as the only content
 * (G6). What was announced is saved, so a restart sends nothing twice; the
 * first start counts the asks already open as announced, so turning the
 * feature on doesn't send a burst.
 */
import {
  deliver,
  gone,
  loadOrCreateVapidKeys,
  loadPushState,
  MAX_SUBSCRIPTIONS,
  savePushState,
  type Fetch,
  type PushState,
  type Subscription,
  type VapidKeys,
} from './push.ts';
import { ASK_REMINDER_MS } from '../../issue-decisions.ts';
import type { InboxAlerts } from '../../runtime/settings.ts';
import { DEFAULT_TIME_ZONE } from './format.ts';
import type { AskView } from './model.ts';
import {
  deskLimitKey,
  deskLimitStatus,
  type DeskLimit,
} from '../../desk-limit.ts';

type AlertAsk = Pick<AskView, 'key' | 'slug' | 'title' | 'since'> & {
  project?: string;
  incident?: boolean;
};

function inQuietHours(time: string, hours: InboxAlerts['quietHours']) {
  if (!hours) return false;
  const { start, end } = hours;
  return start <= end
    ? time >= start && time < end
    : time >= start || time < end;
}

function digestBody(items: readonly AlertAsk[]) {
  // Bound even multibyte titles well below the single push record limit.
  const lines: string[] = [];
  for (const item of items) {
    const line = item.title.replace(/\s+/g, ' ').slice(0, 100);
    if (Buffer.byteLength(JSON.stringify([...lines, line])) > 2600) break;
    lines.push(line);
  }
  if (lines.length < items.length)
    lines.push(`+ ${items.length - lines.length} more`);
  return lines.join('\n');
}

const briefUrl = (project?: string) =>
  project ? `/?project=${encodeURIComponent(project)}#brief` : '/#brief';

export interface AlertsOptions {
  /** The VAPID key pair's file, outside git. */
  keysPath: string;
  schedule?: InboxAlerts;
  timeZone?: string;
  /** Subscriptions and announced asks. */
  statePath: string;
  /** Who sends, for the push service: the dashboard's https origin. */
  subject: string;
  fetcher?: Fetch;
  log?: (line: string) => void;
}

export class Alerts {
  readonly keys: VapidKeys;
  private state: PushState | null;
  private readonly options: AlertsOptions;
  /** Resolves when the sends in flight are done (for tests). */
  pending: Promise<unknown> = Promise.resolve();

  private readonly clock: Intl.DateTimeFormat;

  constructor(options: AlertsOptions) {
    this.clock = new Intl.DateTimeFormat('sv-SE', {
      timeZone: options.timeZone ?? DEFAULT_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    this.options = options;
    this.keys = loadOrCreateVapidKeys(options.keysPath);
    this.state = loadPushState(options.statePath);
  }

  get subscriptions(): readonly Subscription[] {
    return this.state?.subscriptions ?? [];
  }

  private save() {
    savePushState(this.options.statePath, this.state!);
  }

  private log(line: string) {
    (this.options.log ?? console.log)(line);
  }

  /** Adds a device (or refreshes it) and sends it a first alert. */
  subscribe(subscription: Subscription): 'added' | 'full' {
    this.state ??= { subscriptions: [], announced: [], primed: false };
    const others = this.state.subscriptions.filter(
      (item) => item.endpoint !== subscription.endpoint,
    );
    if (others.length >= MAX_SUBSCRIPTIONS) return 'full';
    this.state.subscriptions = [...others, subscription];
    this.save();
    this.send([subscription], {
      title: 'Alerts are on',
      body: 'New Needs-you items and desk usage-limit alerts will show here.',
      tag: 'alerts-on',
    });
    return 'added';
  }

  unsubscribe(endpoint: string) {
    if (!this.state) return;
    this.state.subscriptions = this.state.subscriptions.filter(
      (item) => item.endpoint !== endpoint,
    );
    this.save();
  }

  /** Announces the asks not announced yet; forgets the ones now closed. */
  announce(
    inbox: readonly AlertAsk[],
    now = Date.now(),
    incidents: readonly AlertAsk[] = [],
  ) {
    const asks: AlertAsk[] = [
      ...inbox,
      ...incidents.map((item) => ({ ...item, incident: true })),
    ];
    const schedule = this.options.schedule;
    const local = this.clock.format(now);
    const day = local.slice(0, 10);
    const time = local.slice(-5);
    const quiet = inQuietHours(time, schedule?.quietHours);
    const digestTime = schedule?.digestTime ?? '09:00';
    // A late evening digest held past midnight belongs to the next morning.
    const deliveryTime =
      schedule?.quietHours && inQuietHours(digestTime, schedule.quietHours)
        ? schedule.quietHours.end
        : digestTime;
    const due = time >= deliveryTime;
    const open = new Set(asks.map((ask) => ask.key));
    if (!this.state?.primed || !this.state.announcedAt) {
      // On upgrade the old baseline only covers decisions. Start the clock
      // for inherited items now, preserving any reminders already attempted.
      this.state = {
        ...this.state,
        subscriptions: this.state?.subscriptions ?? [],
        announced: [...open],
        announcedAt: Object.fromEntries([...open].map((key) => [key, now])),
        primed: true,
        ...(due ? { digestDay: day } : {}),
      };
      this.save();
    }
    const state = this.state;
    const known = new Set(state.announced);
    const attempts = state.announcedAt!;
    const fresh = asks.filter(
      (ask) => !known.has(ask.key) && (!quiet || ask.incident),
    );
    const kept = state.announced.filter((key) => open.has(key));
    const reminded = new Set(state.reminded?.filter((key) => open.has(key)));
    const minutes = schedule?.reminderMinutes ?? ASK_REMINDER_MS / 60_000;
    const delay = minutes * 60_000;
    const reminders =
      state.subscriptions.length && !quiet
        ? asks.filter(
            (ask) =>
              known.has(ask.key) &&
              !ask.incident &&
              !reminded.has(ask.key) &&
              now - (attempts[ask.key] ?? now) >= delay,
          )
        : [];
    const digest = due && !quiet && state.digestDay !== day;
    if (
      !fresh.length &&
      !reminders.length &&
      !digest &&
      kept.length === state.announced.length
    )
      return;
    state.announced = [...kept, ...fresh.map((ask) => ask.key)];
    state.announcedAt = Object.fromEntries(
      state.announced.map((key) => [key, attempts[key] ?? now]),
    );
    state.reminded = [...reminded, ...reminders.map((ask) => ask.key)];
    if (digest) state.digestDay = day;
    // Persist attempts before delivery so a restart cannot repeat them.
    this.save();
    const notify = (
      { key, title, slug, project, incident }: AlertAsk,
      suffix = '',
    ) => {
      const page = briefUrl(project);
      const anchor = incident
        ? 'activity'
        : slug
          ? 'ask-' + encodeURIComponent(slug)
          : 'brief';
      this.send(state.subscriptions, {
        title: incident ? 'Incident' : 'Needs you',
        body: title.slice(0, 400) + suffix,
        tag: key,
        url: page.replace('#brief', '#' + anchor),
      });
    };
    for (const ask of fresh) notify(ask);
    for (const ask of reminders) {
      const opened = Date.parse(ask.since ?? '');
      const since = Number.isFinite(opened) ? opened : attempts[ask.key]!;
      const age = Math.max(0, Math.floor((now - since) / 60_000));
      const hours = Math.floor(age / 60);
      const waiting = hours
        ? `${hours}h` + (age % 60 ? ` ${age % 60}m` : '')
        : `${age}m`;
      notify(ask, ` (waiting ${waiting})`);
    }
    if (digest && state.subscriptions.length) {
      const items = asks
        .filter((item) => !item.incident)
        .sort(
          (a, b) =>
            (Date.parse(a.since ?? '') || now) -
            (Date.parse(b.since ?? '') || now),
        );
      if (items.length)
        this.send(state.subscriptions, {
          title: `Inbox: ${items.length} open`,
          body: digestBody(items),
          tag: 'inbox-digest',
          url: briefUrl(items[0]!.project),
        });
    }
  }

  announceDeskLimit(incident: DeskLimit, now: Date, project?: string) {
    if (!this.state?.subscriptions.length || !deskLimitStatus(incident, now))
      return;
    const key = deskLimitKey(incident);
    const previous = project
      ? (this.state.projectDeskLimitNotices?.[project] ??
        this.state.deskLimitNotice)
      : this.state.deskLimitNotice;
    if (previous === key) return;
    if (project)
      this.state.projectDeskLimitNotices = {
        ...this.state.projectDeskLimitNotices,
        [project]: key,
      };
    else this.state.deskLimitNotice = key;
    this.save();
    this.send(this.state.subscriptions, {
      title: project
        ? `[${project}] Desk usage limit`
        : 'Factory desk usage limit',
      body: incident.movedTo
        ? 'The desk switched to another account.'
        : 'The desk is waiting at an account usage limit.',
      tag: project ? `${project}:${key}` : key,
      url: briefUrl(project),
    });
  }

  private send(
    to: readonly Subscription[],
    message: { title: string; body?: string; tag?: string; url?: string },
  ) {
    if (!to.length) return;
    const sends = to.map((subscription) =>
      deliver(
        subscription,
        message,
        this.keys,
        this.options.subject,
        this.options.fetcher,
      ),
    );
    this.pending = Promise.all([this.pending, ...sends]).then(() =>
      Promise.all(sends).then((results) => {
        const dead = results.filter((result) => gone(result.status));
        for (const result of results)
          if (result.status < 200 || result.status >= 300)
            this.log(
              `push to ${new URL(result.endpoint).host}: ${result.status || 'no answer'}`,
            );
        if (dead.length && this.state) {
          const ends = new Set(dead.map((result) => result.endpoint));
          this.state.subscriptions = this.state.subscriptions.filter(
            (item) => !ends.has(item.endpoint),
          );
          this.save();
        }
      }),
    );
  }
}

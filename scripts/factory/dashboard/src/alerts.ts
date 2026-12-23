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
import type { AskView } from './model.ts';
import {
  deskLimitKey,
  deskLimitStatus,
  type DeskLimit,
} from '../../desk-limit.ts';

type AlertAsk = AskView & { project?: string };

const briefUrl = (project?: string) =>
  project ? `/?project=${encodeURIComponent(project)}#brief` : '/#brief';

export interface AlertsOptions {
  /** The VAPID key pair's file, outside git. */
  keysPath: string;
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

  constructor(options: AlertsOptions) {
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
  announce(asks: readonly AlertAsk[], now = Date.now()) {
    const open = asks.map((ask) => ask.key);
    const primed = this.state?.primed === true;
    if (!this.state?.primed) {
      // The first start: what is open now is not news, even when a device
      // subscribed before this first look at the asks.
      this.state = {
        ...this.state,
        subscriptions: this.state?.subscriptions ?? [],
        announced: open,
        primed: true,
      };
      this.save();
    }
    const known = new Set(this.state.announced);
    const fresh = asks.filter((ask) => !known.has(ask.key));
    const kept = this.state.announced.filter((key) => open.includes(key));
    const reminded = new Set(this.state.reminded);
    const reminders = this.state.subscriptions.length
      ? asks.filter(
          (ask) =>
            !reminded.has(ask.key) &&
            now - Date.parse(ask.since ?? '') >= ASK_REMINDER_MS,
        )
      : [];
    if (
      !fresh.length &&
      !reminders.length &&
      kept.length === this.state.announced.length
    )
      return;
    this.state.announced = [...kept, ...fresh.map((ask) => ask.key)];
    this.state.reminded = [...reminded, ...reminders.map((ask) => ask.key)];
    // Record the send attempt before making requests. Restarts cannot repeat
    // a reminder even if they happen while a push service is responding.
    this.save();
    const notify = ({ key, title, project }: AlertAsk, suffix = '') =>
      this.send(this.state!.subscriptions, {
        title: 'Needs you',
        body: title + suffix,
        tag: key,
        url: briefUrl(project),
      });
    if (primed) for (const ask of fresh) notify(ask);
    for (const ask of reminders) notify(ask, ' (waiting 4h)');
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

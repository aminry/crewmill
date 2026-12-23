/**
 * Times as the owner reads them: clock times in their own time zone, and
 * relative times ("5 min ago", "in 1 h 20 min"). The page's small clock
 * script (`public/client.js`) repeats `ago` and `until` so relative times stay
 * true between updates; `test/format.test.ts` keeps the two in step.
 */

export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';
/** Seattle time (Pacific Time, PST/PDT), used on owner decision cards. */
export const SEATTLE_TIME_ZONE = DEFAULT_TIME_ZONE;

const MINUTE = 60_000;

export interface Clock {
  now: number;
  timeZone: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string, options: Intl.DateTimeFormatOptions) {
  const key = `${timeZone}|${JSON.stringify(options)}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', { ...options, timeZone });
    formatters.set(key, found);
  }
  return found;
}

const valid = (iso: string | undefined): iso is string =>
  Boolean(iso) && Number.isFinite(Date.parse(iso!));

/** "3:10 AM" */
export function clockTime(iso: string | undefined, clock: Clock) {
  if (!valid(iso)) return '';
  return (
    formatter(clock.timeZone, { hour: 'numeric', minute: '2-digit' })
      .format(new Date(iso))
      // Some ICU versions put a narrow no-break space before AM and PM.
      .replace(/\u202f/g, ' ')
  );
}

/** "Dec 1, 2:50 AM PST" or "Jul 1, 9:30 AM PDT" */
export function seattleTime(iso: string | undefined) {
  if (!valid(iso)) return '';
  return formatter(SEATTLE_TIME_ZONE, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  })
    .format(new Date(iso))
    .replace(/\u202f/g, ' ');
}

/** "Tuesday, December 1" */
export function longDate(iso: string | number, clock: Clock) {
  return formatter(clock.timeZone, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(new Date(iso));
}

/** "Dec 3" */
export function shortDate(iso: string | undefined, clock: Clock) {
  if (!valid(iso)) return '';
  // A plain date (2026-12-03) is a calendar day, not a UTC midnight.
  const date = /^\d{4}-\d{2}-\d{2}$/.test(iso)
    ? new Date(`${iso}T12:00:00Z`)
    : new Date(iso);
  return formatter(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? 'UTC' : clock.timeZone, {
    month: 'short',
    day: 'numeric',
  }).format(date);
}

/** Whether `iso` falls on another calendar day than now, for the owner. */
export function otherDay(iso: string | undefined, clock: Clock) {
  if (!valid(iso)) return false;
  const day = (at: number) =>
    formatter(clock.timeZone, { dateStyle: 'short' }).format(new Date(at));
  return day(Date.parse(iso)) !== day(clock.now);
}

/** "now", "5 min ago", "2 h ago", "3 days ago" */
export function ago(iso: string | undefined, now: number) {
  if (!valid(iso)) return '';
  const minutes = Math.round((now - Date.parse(iso)) / MINUTE);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** "in 15 min", "in 1 h 20 min", "due" */
export function until(iso: string | undefined, now: number) {
  if (!valid(iso)) return '';
  const minutes = Math.round((Date.parse(iso) - now) / MINUTE);
  if (minutes <= 0) return 'due';
  if (minutes < 60) return `in ${minutes} min`;
  const rest = minutes % 60;
  return `in ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

/** An age without "ago": "1 min", "2 h". */
export function age(iso: string | undefined, now: number) {
  const text = ago(iso, now);
  return text === 'now' ? 'under a minute' : text.replace(/ ago$/, '');
}

/** Sources read by the truth checker for this project's deployment settings. */
export function truthSourceLabel(
  settings?: import('../../fold.ts').DeploymentSettings,
  conjunction: 'and' | 'or' = 'and',
): string {
  if (!settings) return 'GitHub, production ' + conjunction + ' Actions';
  const sources = ['GitHub'];
  if (settings.productionHealth) sources.push('production');
  if (settings.stagingHealth) sources.push('staging');
  if (
    settings.productionSmoke ||
    (settings.stagingWorkflow && settings.stagingHealth)
  )
    sources.push('Actions');
  const last = sources.pop()!;
  return sources.length
    ? sources.join(', ') + ' ' + conjunction + ' ' + last
    : last;
}

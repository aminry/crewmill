// The builder seats' working, idle and gone hours over a window, and the pull
// requests that landed in it: the same figures for any two
// windows, so a change to how seats work can be compared with the time before
// it. A seat is one builder: it works while either of its sessions works, else
// it is idle while either is idle, else gone while either is gone. Time before
// a seat's first reading is not counted.
import { reportSubjects, type FactoryState } from './fold.ts';

const HOUR = 3_600_000;
const STATES = ['working', 'idle', 'gone'] as const;
type State = (typeof STATES)[number];
export type Hours = Record<State, number>;

interface Change {
  at: number;
  role: string;
  state: State;
}

/**
 * Each session's state changes, oldest first. A second session's history ends
 * when it is archived: its seat then has one session again, not an idle one.
 */
function changes(
  lines: readonly string[],
  lanes: ReadonlyMap<string, boolean>,
): Change[] {
  const found: Change[] = [];
  for (const line of lines) {
    // The log holds every event; only the sessions' are parsed.
    if (!line.includes('"agent:')) continue;
    let event: {
      subject?: unknown;
      state?: unknown;
      note?: unknown;
      ts?: unknown;
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const subject = typeof event?.subject === 'string' ? event.subject : '';
    const role = subject.startsWith('agent:') ? subject.slice(6) : '';
    const second = lanes.get(role);
    const at = Date.parse(String(event?.ts));
    if (second === undefined || !Number.isFinite(at)) continue;
    const state =
      second && String(event.note ?? '').startsWith('archived ')
        ? 'gone'
        : STATES.find((one) => one === event.state);
    if (state) found.push({ at, role, state });
  }
  return found.sort((a, b) => a.at - b.at);
}

export function seatHours(
  lines: readonly string[],
  seats: readonly { seat: string; second: string | null }[],
  from: number,
  to: number,
): Map<string, Hours> {
  const lanes = new Map<string, boolean>();
  for (const { seat, second } of seats) {
    lanes.set(seat, false);
    if (second) lanes.set(second, true);
  }
  const all = changes(lines, lanes);
  return new Map(
    seats.map(({ seat, second }) => {
      const hours: Hours = { working: 0, idle: 0, gone: 0 };
      const now = new Map<string, State>();
      let since = from;
      const count = (until: number) => {
        const end = Math.min(until, to);
        if (end <= since) return;
        const state = STATES.find((one) => [...now.values()].includes(one));
        if (state) hours[state] += (end - since) / HOUR;
        since = end;
      };
      for (const change of all) {
        if (change.role !== seat && change.role !== second) continue;
        count(change.at);
        // An archived second session is no session, not a gone one.
        if (change.role === second && change.state === 'gone')
          now.delete(change.role);
        else now.set(change.role, change.state);
      }
      count(to);
      return [seat, hours];
    }),
  );
}

/** How many product pull requests landed in the window, by `landed_at`. */
export function landedBetween(
  state: FactoryState,
  from: number,
  to: number,
): number {
  return reportSubjects(state)
    .flatMap((rows) => Object.values(rows))
    .filter((subject) => {
      if (subject.kind !== 'pr' || subject.state !== 'landed') return false;
      const { landed_at: landedAt } = subject.fields;
      const at = Date.parse(
        typeof landedAt === 'string' ? landedAt : String(subject.since),
      );
      return at >= from && at < to;
    }).length;
}

export function seatHoursReport(input: {
  lines: readonly string[];
  state: FactoryState;
  seats: readonly { seat: string; second: string | null }[];
  from: number;
  to: number;
  /** Factory pull requests merged in the window, or null when not read. */
  factoryMerged: number | null;
}): string {
  const { from, to, seats } = input;
  const days = (to - from) / (24 * HOUR);
  const hours = seatHours(input.lines, seats, from, to);
  const total: Hours = { working: 0, idle: 0, gone: 0 };
  for (const one of hours.values())
    for (const state of STATES) total[state] += one[state];
  const cell = (value: number) => value.toFixed(1);
  const row = (name: string, one: Hours) =>
    `| ${name} | ${cell(one.working)} | ${cell(one.idle)} | ${cell(one.gone)} |`;
  const product = landedBetween(input.state, from, to);
  const landed = (name: string, count: number) =>
    `- ${name}: ${count}, ${cell(count / days)} per day`;
  return [
    `# Builder seats, ${new Date(from).toISOString()} to ${new Date(to).toISOString()} (${cell(days)} days)`,
    '',
    '| Seat | Working h | Idle h | Gone h |',
    '| --- | --- | --- | --- |',
    ...[...hours].map(([seat, one]) => row(seat, one)),
    row('**All**', total),
    '',
    `Idle builder-hours per day: ${cell(total.idle / days)}`,
    '',
    'Landed pull requests:',
    '',
    landed('product', product),
    input.factoryMerged === null
      ? '- factory: not read'
      : landed('factory', input.factoryMerged),
    '',
  ].join('\n');
}

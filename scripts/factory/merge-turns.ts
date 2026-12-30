import type { Pull, Comparison } from './factory-merge.ts';
import { labelUrgency } from './revert-lane.ts';

interface Candidate {
  head: string;
  approved: number;
  conflict?: string;
  until?: number;
  cooldown?: number;
}

export interface Turns {
  candidates: Record<number, Candidate>;
  waiting: Record<number, { holder: number; files: string[] }>;
}

const timestamp = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 8.64e15;

export function readTurns(raw: Turns | undefined): Turns | undefined {
  if (!raw?.candidates || !raw.waiting) return;
  const candidates: Turns['candidates'] = {};
  const waiting: Turns['waiting'] = {};
  for (const [key, entry] of Object.entries(raw.candidates)) {
    if (
      !/^[1-9]\d*$/.test(key) ||
      !entry ||
      typeof entry.head !== 'string' ||
      !timestamp(entry.approved) ||
      (entry.conflict !== undefined && typeof entry.conflict !== 'string') ||
      (entry.until !== undefined && !timestamp(entry.until)) ||
      (entry.cooldown !== undefined && !timestamp(entry.cooldown))
    )
      continue;
    candidates[Number(key)] = entry;
  }
  for (const [key, wait] of Object.entries(raw.waiting)) {
    if (
      /^[1-9]\d*$/.test(key) &&
      wait &&
      Number.isSafeInteger(wait.holder) &&
      candidates[wait.holder]?.until &&
      Array.isArray(wait.files) &&
      wait.files.every((path) => typeof path === 'string')
    )
      waiting[Number(key)] = wait;
  }
  return { candidates, waiting };
}

export function turnLines(turns: Turns | undefined, now: number): string[] {
  if (!turns?.candidates || !turns.waiting) return [];
  const lines: string[] = [];
  for (const [number, candidate] of Object.entries(turns.candidates)) {
    if (!candidate.until || candidate.until <= now) continue;
    lines.push(
      `#${number} has the turn until ${new Date(candidate.until).toISOString()}`,
    );
    for (const [other, wait] of Object.entries(turns.waiting))
      if (String(wait.holder) === number)
        lines.push(
          `#${other} waits for #${number} on ${wait.files.join(', ')}`,
        );
  }
  return lines;
}

/** Undirected, transitive membership, even when only one member names the others. */
function groups(pulls: Pull[], trusted: (pull: Pull) => boolean) {
  const eligible = new Set(pulls.filter(trusted).map((p) => p.number));
  const sets = new Map(pulls.map((p) => [p.number, new Set([p])]));
  for (const pull of pulls) {
    if (!eligible.has(pull.number)) continue;
    for (const line of (pull.body ?? '').split(/\r?\n/)) {
      if (!/^Land together: *#\d+(?: *, *#\d+)* *$/i.test(line)) continue;
      const group = sets.get(pull.number)!;
      for (const id of line.match(/\d+/g) ?? []) {
        const other = sets.get(Number(id));
        if (!other || other === group || !eligible.has(Number(id))) continue;
        for (const member of other) {
          group.add(member);
          sets.set(member.number, group);
        }
      }
    }
  }
  return sets;
}

function urgent(pull: Pull, trusted: boolean) {
  return (
    labelUrgency(
      (pull.labels ?? []).map(({ name }) => ({ name: name ?? '' })),
    ) > 0 ||
    pull.labels?.some(({ name }) =>
      [
        'incident',
        'incident-fix',
        'priority',
        'revert',
        'main-red',
        'train-priority',
        'release-critical',
      ].includes(name ?? ''),
    ) ||
    (trusted && /^revert\b/i.test(pull.title ?? ''))
  );
}

export function mergeTurns(
  state: Turns,
  pulls: Pull[],
  now: number,
  minutes: number,
  compare: (head: string) => Comparison | null,
  trusted: (pull: Pull) => boolean = () => true,
) {
  const { candidates } = state;
  // Only conflict history belongs in the receipt. Rebuild approval evidence each pass.
  const approvals = new Map<number, Candidate>();
  let readable = true;
  state.waiting = {};
  const members = groups(pulls, trusted);
  const duration = minutes * 60_000;
  for (const [id, entry] of Object.entries(candidates)) {
    const number = Number(id);
    if (
      (entry.cooldown && entry.cooldown <= now) ||
      (entry.until && entry.until + 2 * 60 * 60_000 <= now) ||
      (!members.has(number) && (entry.cooldown ?? 0) <= now)
    )
      delete candidates[number];
    else if (entry.until && now >= entry.until) {
      candidates[number] = {
        head: entry.head,
        approved: entry.approved,
        cooldown: entry.until + 2 * 60 * 60_000,
      };
    }
  }
  const paths = (number: number) => {
    const files = new Set<string>();
    try {
      for (const pull of members.get(number)!) {
        const change = compare(pull.head?.sha ?? '');
        // GitHub caps comparison responses at 300 files.
        if (!change?.files.length || change.files.length >= 300) {
          return null;
        }
        for (const file of change.files) {
          if (
            !file.filename ||
            (file.status === 'renamed' && !file.previous_filename)
          )
            return null;
          files.add(file.filename);
          if (file.previous_filename) files.add(file.previous_filename);
        }
      }
    } catch {
      return null;
    }
    return files;
  };
  // Judge holders and possible second conflicts before a new admission.
  // A queued member still follows the engine's normal audit path.
  const rank = (number: number) => {
    const entry = candidates[number];
    if (entry?.until) return 0;
    if (entry?.conflict) return 1;
    return 2;
  };
  function blocker(number: number, admitting = true, pending: number[] = []) {
    if (!readable) return;
    const group = members.get(number)!;
    if (
      [...group].some(
        (p) =>
          (admitting && urgent(p, trusted(p))) || candidates[p.number]?.until,
      )
    )
      return;
    const holders = Object.keys(candidates)
      .map(Number)
      .filter((id) => candidates[id]?.until && members.has(id));
    holders.push(...pending);
    if (!holders.length) return;
    const own = paths(number);
    if (!own) return;
    for (const holder of holders) {
      const files = [...(paths(holder) ?? [])].filter((file) => own.has(file));
      if (files.length) return { holder, files };
    }
  }
  return {
    unavailable() {
      readable = false;
      state.waiting = {};
    },
    pendingConflict(number: number, updating: number[]) {
      const contenders = updating.filter(
        (id) =>
          candidates[id]?.conflict &&
          !candidates[id]?.until &&
          members.get(number) !== members.get(id),
      );
      if (!contenders.length) return;
      const wait = blocker(number, true, contenders);
      if (wait && contenders.includes(wait.holder)) return wait.holder;
    },
    order: [...pulls].sort(
      (a, b) =>
        rank(a.number) - rank(b.number) ||
        (candidates[a.number]?.approved ?? Infinity) -
          (candidates[b.number]?.approved ?? Infinity),
    ),
    forget(number: number) {
      const entry = candidates[number];
      if (entry?.cooldown && entry.cooldown > now) return;
      approvals.delete(number);
      delete candidates[number];
    },
    approve(number: number, head: string, approved: number) {
      const entry = candidates[number] ?? { head, approved };
      approvals.set(number, entry);
      entry.head = head;
    },
    conflict(number: number, head: string) {
      const entry = approvals.get(number);
      if (
        !entry ||
        entry.head !== head ||
        entry.until ||
        entry.conflict === head ||
        (entry.cooldown ?? 0) > now
      )
        return;
      if (
        readable &&
        entry.conflict &&
        ![...members.get(number)!].some((p) => candidates[p.number]?.until) &&
        !blocker(number, false)
      )
        entry.until = now + duration;
      else if (!entry.conflict) {
        entry.conflict = head;
        candidates[number] = entry;
      }
    },
    wait(number: number) {
      const wait = blocker(number);
      if (!wait) return;
      state.waiting[number] = wait;
      return { ...wait, until: candidates[wait.holder]!.until! };
    },
  };
}

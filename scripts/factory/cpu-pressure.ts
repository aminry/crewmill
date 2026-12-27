import {
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { refuseRealFactoryHome } from './log.ts';
import { withLock } from './lock.ts';

const DAY = 24 * 60 * 60 * 1000;
const name = '[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}';
export const CPU_NOTE = new RegExp(
  '^NOTE hw-cpu-pressure (host:[a-z0-9-]+) busy (?:100|[1-9]?[0-9]) load [0-9]{1,6}(?:[.][0-9]{1,6})? threads [1-9][0-9]{0,5}' +
    `(?: containers ${name}(?:,${name}){0,15})?$`,
);

interface Reading {
  line: string;
  at: number;
  lastNote?: number;
}

const file = (root: string) => join(root, 'cpu-pressure.json');

function readings(root: string): Record<string, Reading> {
  try {
    const data = JSON.parse(readFileSync(file(root), 'utf8')) as Record<
      string,
      Reading
    >;
    return Object.fromEntries(
      Object.entries(data).filter(
        ([host, value]) =>
          typeof value?.line === 'string' &&
          CPU_NOTE.exec(value.line)?.[1] === host &&
          Number.isFinite(value.at) &&
          (value.lastNote === undefined || Number.isFinite(value.lastNote)),
      ),
    );
  } catch {
    return {};
  }
}

/** Only named readings produce a local note. Refresh status even during cooldown. */
export function recordPressureNotes(
  root: string,
  notes: string[],
  now: Date,
): string[] {
  if (!notes.length) return [];
  refuseRealFactoryHome(root);
  const path = file(root);
  return withLock(path + '.lock', () => {
    const state = readings(root);
    const due: string[] = [];
    const at = now.getTime();
    for (const line of notes) {
      const host = CPU_NOTE.exec(line)?.[1];
      if (!host) continue;
      let lastNote = state[host]?.lastNote;
      if (
        line.includes(' containers ') &&
        (lastNote === undefined || lastNote > at || at - lastNote >= DAY)
      ) {
        due.push(line);
        lastNote = at;
      }
      state[host] = { line, at, lastNote };
    }
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
    return due;
  });
}

// Keep informational readings out of the router even when local storage fails.
export function pressureWatchLines(
  root: string,
  lines: string[],
  now: Date,
  notify: boolean,
  log: (line: string) => void,
): string[] {
  const notes = lines.filter((line) =>
    line.startsWith('NOTE hw-cpu-pressure '),
  );
  if (!notes.length) return lines;
  const alerts = lines.filter(
    (line) => !line.startsWith('NOTE hw-cpu-pressure '),
  );
  if (notify) {
    try {
      for (const note of recordPressureNotes(root, notes, now)) log(note);
    } catch {
      process.stderr.write('Could not record local CPU pressure notes.\n');
    }
  }
  return alerts;
}

export function cpuPressureStatus(root: string, now: Date): string[] {
  return Object.values(readings(root))
    .filter(({ at }) => at <= now.getTime() && now.getTime() - at < DAY)
    .map(({ at, line }) => `${new Date(at).toISOString()} ${line}`);
}

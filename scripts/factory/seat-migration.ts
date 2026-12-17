// The explicit, one-time move. Runtime code reads only the new state.
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { refuseRealFactoryHome } from './log.ts';
import { isBuilderRole } from './builders.ts';
import { parseRoster } from './product.ts';
import { KEY, ROW, seedRoster } from './roster.ts';
import {
  HANDOVER_DIR,
  readSeatState,
  rosterPath,
  saveSeatState,
  writePrivate,
  type SeatDecision,
} from './seat-state.ts';

const STANDING_HANDOVERS = ['lead.md', 'g5-reviewer-2.md', 'g5.md', 'g6.md'];
const LEGACY_ROSTER = 'team-brief.md';
const ARCHIVED_ROSTER = 'legacy-team-brief.md';

function statOf(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function regularFile(path: string): string | null {
  const stat = statOf(path);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`expected a regular file at ${path}`);
  return readFileSync(path, 'utf8');
}

function legacyHandoverDirectory(program: string) {
  if (!statOf(program)?.isDirectory())
    throw new Error('the legacy program path must be a real directory');
  const handover = join(program, HANDOVER_DIR);
  const stat = statOf(handover);
  if (stat && !stat.isDirectory())
    throw new Error('the legacy handover path must be a real directory');
  return handover;
}

/** Preserve the old session-bound stop rule only while importing it. */
export function legacyStops(brief: string, at: string): SeatDecision[] {
  const roster = parseRoster(brief);
  if (!roster) throw new Error('the legacy roster is invalid');
  const lines = brief.split('\n').filter((line) => /^- Stopped\b/.test(line));
  return Object.entries(ROW).flatMap(([label, title]) => {
    if (label === 'release-manager' || isBuilderRole(label)) return [];
    const role = KEY[label]!;
    const stopped = lines.some((line) => {
      const session = new RegExp(`\\b${title} \`([0-9a-f]{8})`).exec(line)?.[1];
      return (
        session !== undefined && (roster[role] ?? session).startsWith(session)
      );
    });
    return stopped
      ? [
          {
            role,
            action: 'stop',
            at,
            reason: 'Imported an explicit stop from the former roster',
          },
        ]
      : [];
  });
}

function preserve(path: string, content: string) {
  const existing = regularFile(path);
  if (existing === content) return;
  if (existing !== null)
    throw new Error(`existing private state differs at ${path}`);
  writePrivate(path, content);
}

export function importSeats(root: string, program: string, now: Date) {
  refuseRealFactoryHome(root);
  if (readSeatState(root)) return false;
  const legacyHandover = legacyHandoverDirectory(program);
  const brief = regularFile(join(program, LEGACY_ROSTER));
  if (!brief) throw new Error('the legacy roster could not be read');
  const roster = seedRoster(brief);
  const decisions = legacyStops(brief, now.toISOString());
  const handover = join(root, HANDOVER_DIR);
  mkdirSync(handover, { recursive: true, mode: 0o700 });
  if (!lstatSync(handover).isDirectory())
    throw new Error('the private handover path must be a real directory');
  chmodSync(handover, 0o700);
  for (const name of STANDING_HANDOVERS) {
    const text = regularFile(join(legacyHandover, name));
    if (text !== null) preserve(join(handover, name), text);
  }
  preserve(join(root, ARCHIVED_ROSTER), brief);
  preserve(rosterPath(root), roster);
  // The initialized state is visible only after every input has been copied.
  saveSeatState(root, decisions);
  return true;
}

/** Put pointers in place after callers run on the new state. Refuse to lose a live edit. */
export function writeSeatPointers(root: string, program: string) {
  if (!readSeatState(root))
    throw new Error('initialize private seat state first');
  refuseRealFactoryHome(root);
  const legacyHandover = legacyHandoverDirectory(program);
  const privateHandover = join(root, HANDOVER_DIR);
  if (!statOf(privateHandover)?.isDirectory())
    throw new Error('the private handover path must be a real directory');
  const legacyRoster = join(program, LEGACY_ROSTER);
  const rosterPointer =
    'The roster moved to factory home. Run `crewmill roster`.\n';
  const pointers: [string, string][] = [];
  const check = (previous: string, migrated: string, pointer: string) => {
    const legacy = regularFile(previous);
    if (legacy === null || legacy === pointer) return;
    if (legacy !== regularFile(migrated))
      throw new Error(
        `reconcile edits at ${previous} before replacing it with a pointer`,
      );
    pointers.push([previous, pointer]);
  };
  check(legacyRoster, join(root, ARCHIVED_ROSTER), rosterPointer);
  for (const name of STANDING_HANDOVERS) {
    const privatePath = join(privateHandover, name);
    check(
      join(legacyHandover, name),
      privatePath,
      `The handover moved to ${privatePath}.\n`,
    );
  }
  for (const [path, pointer] of pointers) writePrivate(path, pointer);
  return pointers.length;
}

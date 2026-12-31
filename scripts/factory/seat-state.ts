// Private operator decisions. Paseo status never changes seat intent.
import {
  chmodSync,
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  ensureRoot,
  factoryPaths,
  refuseRealFactoryHome,
  type Paths,
} from './log.ts';
import { withLock } from './lock.ts';
import { isBuilderRole } from './builders.ts';
import type { Role } from './product.ts';
import { ROLE_LABEL, ROLE_NAMES } from './send.ts';

export const SEAT_STATE = 'seat-state.json';
export const ROSTER_FILE = 'roster.md';
export const HANDOVER_DIR = 'handover';
export const seatStateLockPath = (root: string) =>
  join(root, 'seat-state.lock');
export const rosterLockPath = (root: string) => join(root, 'roster.lock');

export interface SeatDecision {
  role: Role;
  action: 'stop' | 'start';
  at: string;
  reason: string;
}

interface SeatState {
  version: 1;
  decisions: SeatDecision[];
}

export const rosterPath = (root = factoryPaths().root) =>
  join(root, ROSTER_FILE);

/** A complete private file becomes visible at once, including on a retry. */
export function writePrivate(path: string, text: string) {
  refuseRealFactoryHome(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

export const validReason = (reason: unknown): reason is string =>
  typeof reason === 'string' &&
  reason.trim().length > 0 &&
  reason.length <= 500 &&
  !/[\r\n]/.test(reason);

const retiredSeat = (role: string) =>
  role === 'dispatcher' || role === 'ciTests';

function validDecision(
  value: unknown,
  readHistory = false,
): value is SeatDecision {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<SeatDecision>;
  return (
    typeof item.role === 'string' &&
    ((readHistory && retiredSeat(item.role)) ||
      (Object.hasOwn(ROLE_LABEL, item.role) &&
        ROLE_LABEL[item.role] !== undefined &&
        item.role !== 'releaseManager')) &&
    (item.action === 'start' || item.action === 'stop') &&
    typeof item.at === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.at) &&
    Number.isFinite(Date.parse(item.at)) &&
    validReason(item.reason)
  );
}

function storedSeatState(root: string): SeatState | null {
  let text: string;
  try {
    text = readFileSync(join(root, SEAT_STATE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const value = JSON.parse(text) as Partial<SeatState> | null;
  if (
    value?.version !== 1 ||
    !Array.isArray(value.decisions) ||
    !value.decisions.every((item) => validDecision(item, true))
  ) {
    throw new Error('seat-state.json has invalid seat decisions');
  }
  return { version: 1, decisions: value.decisions };
}

export function readSeatState(root: string): SeatState | null {
  const value = storedSeatState(root);
  if (!value) return null;
  return {
    version: 1,
    decisions: value.decisions.filter((item) => !retiredSeat(item.role)),
  };
}

export function saveSeatState(root: string, decisions: SeatDecision[]) {
  if (!decisions.every((item) => validDecision(item)))
    throw new Error('invalid seat decision');
  writePrivate(
    join(root, SEAT_STATE),
    JSON.stringify({ version: 1, decisions }, null, 2) + '\n',
  );
}

export const ARCHIVED_ROSTER = 'legacy-team-brief.md';

export const missingHandover =
  'private handover folder missing: check the backup first, then if no private handovers existed run crewmill seat init --repair-handover';

export function repairHandover(root: string) {
  refuseRealFactoryHome(root);
  const state = join(root, SEAT_STATE);
  if (
    !lstatSync(state, { throwIfNoEntry: false })?.isFile() ||
    lstatSync(join(root, ARCHIVED_ROSTER), { throwIfNoEntry: false }) ||
    storedSeatState(root)?.decisions.length !== 0
  )
    throw new Error(
      'seat history or import may contain standing handovers: check the backup first and restore private standing handovers',
    );
  mkdirSync(join(root, HANDOVER_DIR), { mode: 0o700 });
}

export function initSeatState(root: string): boolean {
  refuseRealFactoryHome(root);
  if (readSeatState(root)) return false;
  const handover = join(root, HANDOVER_DIR);
  const existing = lstatSync(handover, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory())
    throw new Error('the private handover path must be a real directory');
  if (!existing) mkdirSync(handover, { recursive: true, mode: 0o700 });
  chmodSync(handover, 0o700);
  saveSeatState(root, []);
  return true;
}

export function updateSeat(paths: Paths, decision: SeatDecision) {
  ensureRoot(paths);
  return withLock(seatStateLockPath(paths.root), () => {
    const prev = readSeatState(paths.root);
    if (!prev)
      throw new Error(
        'initialize private seat state with crewmill seat init or crewmill seat import',
      );
    saveSeatState(paths.root, [...prev.decisions, decision]);
  });
}

export function stoppedSeats(root: string) {
  const latest = new Map<Role, SeatDecision>();
  for (const decision of readSeatState(root)?.decisions ?? [])
    latest.set(decision.role, decision);
  // Existing builder entries are historical. The task runner now caps slots.
  return new Map(
    [...latest].filter(
      ([role, decision]) =>
        decision.action === 'stop' && !isBuilderRole(ROLE_LABEL[role] ?? ''),
    ),
  );
}

/** Consumers use both Paseo labels and the watch fold's role aliases. */
export function readStoppedRoles(root: string): ReadonlySet<string> {
  const stopped = stoppedSeats(root);
  return new Set(
    Object.keys(ROLE_NAMES).filter((name) => stopped.has(ROLE_NAMES[name]!)),
  );
}

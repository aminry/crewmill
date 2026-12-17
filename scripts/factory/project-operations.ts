import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { modelRouteOrder } from './model-routes.ts';
import { validateProjectConfig } from './project-file.ts';
import type { BuilderSeat, ProjectFile } from './project-types.ts';

const taskKeys = [
  'maxBuilderSessions',
  'maxBuilderSessionsWithoutAccount',
  'maxSecondSessions',
  'startsPerTick',
  'waveOrder',
  'startWaves',
  'modelRoutes',
] as const;

export const OPERATIONS_SUBJECT = 'ref:operating-settings';

export function operationsPath(root: string, repo: string) {
  return join(
    root,
    'operations-' + encodeURIComponent(repo.toLowerCase()) + '.json',
  );
}

export function operationsPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an operating settings object');
  const entries = Object.entries(value);
  for (const [key] of entries)
    if (
      key !== 'addBuilderSeats' &&
      !taskKeys.some((allowed) => allowed === key)
    )
      throw new Error('Only installation operating settings may be overridden');
  return Object.fromEntries(entries);
}

type Operations = Record<string, unknown>;

export interface PendingOperations {
  id: string;
  offset: number;
  bytes: number;
  next: Operations;
}

/** A complete audit line commits the settings at the byte where it was appended. */
function hasAudit(log: string, pending: PendingOperations) {
  const { id, offset, bytes } = pending;
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > 1024 * 1024
  )
    throw new Error('Invalid operating settings receipt');
  let fd: number;
  try {
    fd = openSync(log, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(bytes);
    const count = readSync(fd, buffer, 0, bytes, offset);
    const lines = buffer.toString('utf8', 0, count).replace(/^\n/, '');
    const end = lines.indexOf('\n');
    if (end < 0) return false;
    try {
      const event = JSON.parse(lines.slice(0, end));
      return (
        event?.subject === OPERATIONS_SUBJECT &&
        event?.by === 'collector:config' &&
        event?.fields?.operationId === id
      );
    } catch {
      return false;
    }
  } finally {
    closeSync(fd);
  }
}

export function readOperations(file: string, log: string): Operations {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  try {
    const { version, current, pending } = JSON.parse(raw);
    if (version !== 1) throw new Error('Unknown operating settings format');
    return operationsPatch(
      pending && hasAudit(log, pending) ? pending.next : current,
    );
  } catch {
    throw new Error('Cannot read valid installation settings from ' + file);
  }
}

export function stageOperations(
  file: string,
  current: Operations,
  pending: PendingOperations,
) {
  const staged = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(
      staged,
      JSON.stringify({ version: 1, current, pending }, null, 2) + '\n',
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
    renameSync(staged, file);
  } finally {
    rmSync(staged, { force: true });
  }
}

function seatAdditions(value: unknown): BuilderSeat[] {
  if (
    !Array.isArray(value) ||
    value.some(
      (seat) => !seat || typeof seat !== 'object' || Array.isArray(seat),
    )
  )
    throw new Error('Expected a list of builder seats');
  return value as BuilderSeat[];
}

export function effectiveProjectConfig(
  defaults: ProjectFile,
  overrides: Record<string, unknown>,
): ProjectFile {
  const seats = defaults.builderSeats.slice();
  const additions = seatAdditions(overrides.addBuilderSeats ?? []);
  const roles = new Set<string>();
  for (const seat of additions) {
    if (roles.has(seat.role))
      throw new Error('Builder seat additions contain a duplicate role');
    roles.add(seat.role);
    // A new default can absorb an identical local addition.
    if (!seats.some((existing) => isDeepStrictEqual(existing, seat)))
      seats.push(seat);
  }
  const task = {
    ...defaults.task,
    ...Object.fromEntries(
      taskKeys.flatMap((key) =>
        Object.hasOwn(overrides, key) ? [[key, overrides[key]]] : [],
      ),
    ),
  };
  return validateProjectConfig(
    { ...defaults, builderSeats: seats, task },
    defaults.product.base,
  );
}

export function mergeOperations(
  previous: Record<string, unknown>,
  patch: Record<string, unknown>,
) {
  const next = { ...previous };
  for (const [key, value] of Object.entries(operationsPatch(patch))) {
    if (key === 'addBuilderSeats') {
      // A retry after a successful write leaves existing additions in place.
      const seats = seatAdditions(previous.addBuilderSeats ?? []).slice();
      for (const seat of seatAdditions(value)) {
        if (!seats.some((existing) => isDeepStrictEqual(existing, seat)))
          seats.push(seat);
      }
      next.addBuilderSeats = seats;
    } else if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

export function operatingSettings(config: ProjectFile) {
  return {
    builderSeats: config.builderSeats,
    ...Object.fromEntries(
      taskKeys.map((key) => [key, config.task[key] ?? null]),
    ),
    modelRoutes: modelRouteOrder(config),
  };
}

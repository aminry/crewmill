// Reviewed project hook output. No project path or issue-label convention is
// built into the factory. An incomplete map cannot establish disjoint areas.
import { posix } from 'node:path';
import { runOpsHook, type OpsCheckout } from './ops-hook.ts';
import type { OpsHook } from './project-types.ts';
import { textProblem } from './schema.ts';

export interface Area {
  paths: string[];
  labels: string[];
  pauseOnly?: boolean;
}

export interface TestAreas {
  testFiles: Record<string, string[]>;
  jobs?: Record<string, string[]>;
  ignorePaths?: string[];
  areas: Record<string, Area>;
}

export interface PauseScope {
  affected: string[];
  known: string[];
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (
  value: unknown,
  valid: (item: unknown) => boolean,
): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= 100 &&
  value.every(valid);
const areaName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(value);
const label = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9_.: -]{0,99}$/.test(value) &&
  !textProblem('label', value);

export const safeJobName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= 300 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
  !textProblem('job', value);

function relative(value: unknown, wildcard = false): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 240 &&
    value
      .split('/')
      .every(
        (part) =>
          part !== '.' &&
          part !== '..' &&
          (wildcard ? /^[A-Za-z0-9_.@*?-]+$/ : /^[A-Za-z0-9_.@-]+$/).test(part),
      )
  );
}

const catchAllIgnorePattern = (pattern: string) =>
  pattern.split('/').every((part) => /^[?*.]+$/.test(part));

export function parseTestAreas(stdout: string): TestAreas | null {
  if (Buffer.byteLength(stdout) > 1024 * 1024) return null;
  try {
    const value: unknown = JSON.parse(stdout);
    if (
      !object(value) ||
      value.version !== 1 ||
      !object(value.testFiles) ||
      !object(value.areas)
    )
      return null;
    const areas = Object.entries(value.areas);
    if (
      !areas.length ||
      areas.length > 200 ||
      !areas.every(
        ([name, area]) =>
          areaName(name) &&
          object(area) &&
          list(area.paths, (path) => relative(path, true)) &&
          list(area.labels, label) &&
          (area.pauseOnly === undefined || typeof area.pauseOnly === 'boolean'),
      )
    )
      return null;
    const files = Object.entries(value.testFiles);
    const areaIds = (names: unknown) =>
      list(
        names,
        (name) => areaName(name) && Object.hasOwn(value.areas as object, name),
      );
    if (
      files.length > 5000 ||
      !files.every(([file, names]) => relative(file) && areaIds(names))
    )
      return null;
    if (
      value.jobs !== undefined &&
      (!object(value.jobs) ||
        Object.keys(value.jobs).length > 5000 ||
        !Object.entries(value.jobs).every(
          ([job, names]) => safeJobName(job) && areaIds(names),
        ))
    )
      return null;
    if (
      value.ignorePaths !== undefined &&
      (!Array.isArray(value.ignorePaths) ||
        value.ignorePaths.length > 100 ||
        !value.ignorePaths.every(
          (path) => relative(path, true) && !catchAllIgnorePattern(path),
        ))
    )
      return null;
    return {
      areas: value.areas,
      testFiles: value.testFiles,
      jobs: value.jobs,
      ignorePaths: value.ignorePaths,
    } as TestAreas;
  } catch {
    return null;
  }
}

export function readTestAreas(
  hook: OpsHook,
  checkout: OpsCheckout,
): TestAreas | null {
  try {
    const result = runOpsHook(hook, checkout, [], { timeoutMs: 30_000 });
    return result.code === 0 ? parseTestAreas(result.stdout) : null;
  } catch {
    return null;
  }
}

export function safeChangedPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 500 &&
    !value.startsWith('/') &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    value
      .split('/')
      .every((part) => part.length > 0 && part !== '.' && part !== '..')
  );
}

/** Map a failing test file to its declared areas, or null when invalid or unmapped. */
export function areasForTestFile(
  map: TestAreas,
  file: string,
  { includePauseOnly = true }: { includePauseOnly?: boolean } = {},
): string[] | null {
  if (!relative(file)) return null;
  if (Object.hasOwn(map.testFiles, file)) {
    const explicit = map.testFiles[file]!;
    if (
      !includePauseOnly &&
      explicit.some((name) => map.areas[name]?.pauseOnly === true)
    )
      return null;
    return explicit.length ? [...new Set(explicit)].sort() : null;
  }
  const names = Object.entries(map.areas)
    .filter(
      ([, area]) =>
        (includePauseOnly || area.pauseOnly !== true) &&
        area.paths.some((pattern) => posix.matchesGlob(file, pattern)),
    )
    .map(([name]) => name);
  return names.length ? [...new Set(names)].sort() : null;
}

/**
 * Map a pull request's changed file to its declared areas, or null when the
 * path is invalid. When `unionTestFiles` is true, explicit `testFiles` entries
 * are combined with glob matches so a candidate's own changes are judged
 * conservatively. When `includePauseOnly` is false, areas marked `pauseOnly`
 * are ignored and explicit `testFiles` entries that include a `pauseOnly` area
 * yield `[]` so stacked-draft requeue fails closed.
 */
export function areasForChangedFile(
  map: TestAreas,
  file: string,
  {
    unionTestFiles = false,
    includePauseOnly = true,
  }: { unionTestFiles?: boolean; includePauseOnly?: boolean } = {},
): string[] | null {
  if (!safeChangedPath(file)) return null;
  const explicit = Object.hasOwn(map.testFiles, file)
    ? map.testFiles[file]!
    : null;
  if (
    explicit &&
    !includePauseOnly &&
    explicit.some((name) => map.areas[name]?.pauseOnly === true)
  )
    return [];
  if (explicit && !unionTestFiles) return [...new Set(explicit)].sort();
  const matched = Object.entries(map.areas)
    .filter(
      ([, area]) =>
        (includePauseOnly || area.pauseOnly !== true) &&
        area.paths.some((pattern) => posix.matchesGlob(file, pattern)),
    )
    .map(([name]) => name);
  return [...new Set([...(explicit ?? []), ...matched])].sort();
}

/**
 * Return whether a changed file matches a declared `ignorePaths` glob.
 * Callers must check `areasForChangedFile` first so declared `testFiles` and
 * `areas` always take precedence over `ignorePaths`.
 */
export function isIgnoredChangedPath(map: TestAreas, file: string): boolean {
  if (!safeChangedPath(file) || !map.ignorePaths?.length) return false;
  return map.ignorePaths.some(
    (pattern) =>
      relative(pattern, true) &&
      !catchAllIgnorePattern(pattern) &&
      posix.matchesGlob(file, pattern),
  );
}

export function pauseScope(
  map: TestAreas | null,
  files: readonly string[],
  jobs: readonly string[] = [],
): PauseScope | null {
  if (!map || (!files.length && !jobs.length)) return null;
  const affected = new Set<string>();
  for (const file of files) {
    const names = areasForTestFile(map, file);
    if (!names) return null;
    for (const name of names)
      for (const label of map.areas[name]!.labels) affected.add(label);
  }
  for (const job of jobs) {
    if (!map.jobs || !Object.hasOwn(map.jobs, job)) return null;
    for (const name of map.jobs[job]!)
      for (const label of map.areas[name]!.labels) affected.add(label);
  }
  return {
    affected: [...affected].sort(),
    known: [
      ...new Set(Object.values(map.areas).flatMap((area) => area.labels)),
    ].sort(),
  };
}

/** What keeps `pauseScope` from scoping a pause, for the log. */
export function scopeGap(
  map: TestAreas | null,
  files: readonly string[],
  jobs: readonly string[] = [],
): string {
  if (!map) return 'the test-areas hook output is unavailable or invalid';
  const file = files.find((one) => !areasForTestFile(map, one));
  if (file !== undefined)
    return relative(file) && !textProblem('file', file)
      ? `no area maps test file ${file}`
      : 'a test file name is invalid';
  const job = jobs.find((one) => !map.jobs || !Object.hasOwn(map.jobs, one));
  if (job !== undefined)
    return safeJobName(job)
      ? `no area maps unread job ${job}`
      : 'an unread job name is invalid';
  return 'nothing failed to scope';
}

/** Validate the folded scope once before considering a backlog of issues. */
export function checkedPauseScope(scope: unknown) {
  if (
    !object(scope) ||
    !Array.isArray(scope.affected) ||
    !scope.affected.length ||
    !scope.affected.every(label) ||
    !Array.isArray(scope.known) ||
    !scope.known.every(label)
  )
    return null;
  const known = new Set<string>(scope.known);
  if (!scope.affected.every((label) => known.has(label))) return null;
  return { affected: new Set<string>(scope.affected), known };
}

/** An issue with no known area cannot be shown to be disjoint. */
export function disjointFromPause(
  scope: ReturnType<typeof checkedPauseScope>,
  labels: unknown,
): boolean {
  if (!scope || !Array.isArray(labels)) return false;
  return (
    labels.some((label) => scope.known.has(label)) &&
    !labels.some((label) => scope.affected.has(label))
  );
}

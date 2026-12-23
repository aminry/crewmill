// Watch alerts a project declares for its own watch probes (issue 380). The
// project file names each alert's kind, route and repeat interval under its
// probe in `ops.watchProbes`; every watch pass runs each probe that declares
// one, with the installation's state directory and the time, and accepts only
// lines of one fixed grammar: the word ACTION and a declared kind, a subject, a
// lower-case word, a number and at most 12 names, each part of a fixed character
// set and a bounded length, with no spaces or control characters inside a part.
// Any other line refuses the whole output. The grammar bounds the characters and
// the length, not the meaning: a word or a name can still read as an
// instruction, so a probe must not copy outside text (an item's title, a
// branch name) into its lines.
import type { DeclaredAlert, WatchProbe } from './project-types.ts';

export interface DeclaredRoute {
  to: DeclaredAlert['to'];
  everyMin: number;
  once?: true;
}

/** At most this many names follow a line's number. */
export const MAX_NAMES = 12;
const NAME = '[A-Za-z0-9][A-Za-z0-9._/-]{0,80}';
const SUBJECT = '[a-z][a-z-]{0,30}:[A-Za-z0-9][A-Za-z0-9.-]{0,60}';
const WORD = '[a-z][a-z-]{0,30}';
const COUNT = '(?:0|[1-9]\\d{0,9})';

/**
 * The routes of every declared alert whose kind is not one of the factory's
 * own, and the kinds that are: the factory's route wins, and a probe that
 * declares such a kind fails every pass until the project renames it.
 */
export function declaredRoutes(
  probes: readonly WatchProbe[],
  factoryKinds: ReadonlySet<string>,
): { routes: Record<string, DeclaredRoute>; clashes: string[] } {
  const routes: Record<string, DeclaredRoute> = {};
  const clashes: string[] = [];
  for (const probe of probes)
    for (const alert of probe.alerts ?? []) {
      if (factoryKinds.has(alert.kind) || Object.hasOwn(routes, alert.kind)) {
        clashes.push(alert.kind);
        continue;
      }
      routes[alert.kind] = {
        to: alert.to,
        everyMin: alert.everyMin,
        ...(alert.once ? { once: true as const } : {}),
      };
    }
  return { routes, clashes };
}

/** Whether a line is in the declared grammar for one of these kinds. */
export function declaredLine(line: string, kinds: ReadonlySet<string>) {
  const match = new RegExp(
    `^ACTION ([a-z][a-z-]{2,40}) ${SUBJECT} ${WORD} ${COUNT}(?:: ${NAME}(?:, ${NAME}){0,${MAX_NAMES - 1}})?$(?![\\s\\S])`,
  ).exec(line);
  return !!match && kinds.has(match[1]!);
}

export interface DeclaredRun {
  /** The probe's exit code and output, or undefined when it could not start. */
  (
    probe: WatchProbe,
    args: readonly string[],
    timeoutMs: number,
  ): { code: number; stdout: string } | undefined;
}

/** One probe may take this long, and all of them together this long. */
export const DECLARED_PROBE_MS = 30_000;
export const DECLARED_PASS_MS = 60_000;

export interface DeclaredFailure {
  id: string;
  /** Its declared kinds the factory routes, whose send times it keeps. */
  kinds: string[];
  /** Fixed words: why, never the probe's own output or error text. */
  reason: string;
}

/**
 * Run each probe that declares an alert one of `only` names (every one when
 * absent), and keep its lines only when every line is in the grammar and of a
 * kind it declared. A probe that fails says nothing; its id, kinds and reason
 * are returned so the caller can report it and keep its alerts' send times. The
 * probes share one time budget, so hung probes cannot hold the watch tick.
 */
export function declaredAlertLines({
  probes,
  routes,
  only,
  run,
  root,
  now,
  describe = () => 'could not start',
  clock = Date.now,
  probeMs = DECLARED_PROBE_MS,
  passMs = DECLARED_PASS_MS,
}: {
  probes: readonly WatchProbe[];
  /** The declared routes the factory kept (watch-notify.ts). */
  routes: Readonly<Record<string, unknown>>;
  only?: ReadonlySet<string>;
  run: DeclaredRun;
  root: string;
  now: Date;
  /** Fixed words for an error a run threw (the hook refusal's class). */
  describe?: (error: unknown) => string;
  clock?: () => number;
  probeMs?: number;
  passMs?: number;
}): { lines: string[]; failed: DeclaredFailure[] } {
  const lines: string[] = [];
  const failed: DeclaredFailure[] = [];
  const deadline = clock() + passMs;
  for (const probe of probes) {
    const declared = (probe.alerts ?? []).map(({ kind }) => kind);
    if (!declared.length || (only && !declared.some((kind) => only.has(kind))))
      continue;
    const kinds = declared.filter((kind) => Object.hasOwn(routes, kind));
    const fail = (reason: string) =>
      failed.push({ id: probe.id, kinds, reason });
    const clashes = declared.filter((kind) => !Object.hasOwn(routes, kind));
    if (clashes.length) {
      fail(`declares ${clashes.join(', ')}, a factory kind`);
      continue;
    }
    const left = deadline - clock();
    if (left < 1_000) {
      fail('not run, the pass is out of time');
      continue;
    }
    let result: { code: number; stdout: string } | undefined;
    try {
      result = run(probe, [root, now.toISOString()], Math.min(probeMs, left));
    } catch (error) {
      fail(describe(error));
      continue;
    }
    if (!result) {
      fail('could not start');
      continue;
    }
    if (result.code !== 0) {
      fail(`exit ${result.code}`);
      continue;
    }
    const own = new Set(kinds);
    const output = result.stdout.split('\n');
    if (output.at(-1) === '') output.pop();
    if (!output.every((line) => declaredLine(line, own))) {
      fail('a line outside the declared grammar');
      continue;
    }
    lines.push(...output);
  }
  return { lines, failed };
}

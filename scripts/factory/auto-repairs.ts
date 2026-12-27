// The watch job's repair pass (`crewmill doctor --auto`, from watch/tick.sh):
// every ten minutes it runs the doctor's lead-safe repairs by itself, behind
// the `watch.repairs` switch (`watchRepairs` in `crewmill config apply`):
//
// - `off`: the pass does nothing.
// - `dry` (the default): it logs each repair it would make, once while the
//   repair stays the same, and changes nothing else.
// - `on`: it applies each one as an approved `crewmill doctor --fix` would,
//   recorded in the event log with caller `watch`, logs it and tells the lead.
//
// Owner-only repairs never run here. A failure with no repair is left to the
// watch routes and the doctor, as before; a repair that fails on two passes
// in a row is escalated to the lead (escalate.ts). A pass that met a held lock
// (the setup lock, or one a repair takes, such as the recycle job's) runs
// again on the next tick instead of after its interval.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Escalation } from './escalate.ts';
import { LockBusyError, withAsyncLock } from './lock.ts';
import { secretIn } from './schema.ts';
import type { WatchRepairMode } from './project-types.ts';
import { writePrivate } from './seat-state.ts';
import type { AutoRepair, AutoRepairReport } from './setup/engine.ts';

/** How often the pass runs, though the watch job ticks every 2 minutes. */
export const AUTO_REPAIR_INTERVAL_MS = 10 * 60_000;
/** The log the lead reads, in the project home. */
export const REPAIR_LOG = 'repairs.log';
const STATE = 'auto-repairs.json';
const LOCK = 'auto-repairs.lock';
const LOG_LIMIT = 1_000_000;
const LOG_KEPT_LINES = 2_000;
/** Consecutive failed passes of one repair before the lead is told. */
const FAILURES_TO_ESCALATE = 2;
/** At most this many repairs are listed in one message to the lead. */
const LISTED = 8;

export interface AutoRepairDeps {
  /** The project home. */
  root: string;
  mode: WatchRepairMode;
  now: () => Date;
  /** One doctor pass: `runAutoRepairs` over the repair steps. */
  pass: (mode: 'dry' | 'on') => Promise<AutoRepairReport>;
  /** A message to the lead; resolves to why it was not delivered. */
  tellLead: (message: string) => Promise<string | undefined>;
  escalate: (key: string, escalation: Escalation) => Promise<void>;
  out: (line: string) => void;
}

interface PassState {
  /** When the last pass started, ISO. */
  at?: string;
  /** What the last pass logged as found, so a lasting finding is logged once. */
  seen: string[];
  /** Consecutive failed passes by repair. */
  failed: Record<string, number>;
  /** The last pass met a held lock: the next tick runs again. */
  retry?: true;
}

function readState(file: string): PassState {
  const empty: PassState = { seen: [], failed: {} };
  if (!existsSync(file)) return empty;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PassState>;
    return {
      ...(typeof raw.at === 'string' ? { at: raw.at } : {}),
      ...(raw.retry === true ? { retry: true as const } : {}),
      seen: Array.isArray(raw.seen)
        ? raw.seen.filter((key): key is string => typeof key === 'string')
        : [],
      failed:
        raw.failed && typeof raw.failed === 'object'
          ? Object.fromEntries(
              Object.entries(raw.failed).filter(
                ([, count]) => Number.isSafeInteger(count) && count > 0,
              ),
            )
          : {},
    };
  } catch {
    // A damaged record costs one early pass and one repeated log line.
    return empty;
  }
}

const keyOf = (...parts: string[]) =>
  createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);

/** A repair's identity, which its failure count and escalation follow. */
const repairKey = (repair: AutoRepair) => keyOf(repair.step, repair.check);

/**
 * What a repair would do, for logging it once while it lasts: its preview
 * without the times a check stamps on each pass (the archived owner's
 * `checkedAt`), so a lasting repair keeps its key and a changed one is new.
 */
const findingKey = (repair: AutoRepair) =>
  keyOf(
    repair.step,
    repair.check,
    repair.preview.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, ''),
  );

const named = (repair: AutoRepair) =>
  `${repair.step}/${repair.check}: ${repair.preview}`;

/** No line breaks, control or format characters. */
const oneLine = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');

/** One line for the log: bounded too. */
const flat = (text: string) => oneLine(text).slice(0, 400);

/**
 * Text from outside the factory (a command's error, a check's failure) as
 * the log keeps it: withheld when it looks like a secret, as escalate.ts does.
 */
const told = (text: string) =>
  secretIn(text) ? '(withheld: it looked like a secret)' : text;

/** Append to the repair log, keeping its last lines once it grows past its limit. */
function appendLog(file: string, lines: readonly string[]) {
  if (!lines.length) return;
  appendFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  if (statSync(file).size <= LOG_LIMIT) return;
  const kept = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .slice(-LOG_KEPT_LINES);
  writePrivate(file, kept.join('\n') + '\n');
}

/**
 * The watch job's pass: 0 when it ran, was not due or another pass of the
 * project was running, 1 when it could not run. One pass of a project runs
 * at a time (the watch job's and a lead's), so two never take the same
 * repairs or write the record and log at once.
 */
export async function autoRepairPass(deps: AutoRepairDeps): Promise<number> {
  const { mode } = deps;
  if (mode === 'off') return 0;
  try {
    return await withAsyncLock(
      join(deps.root, LOCK),
      () => onePass(deps, mode),
      {
        timeoutMs: 0,
      },
    );
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    deps.out(
      `${deps.now().toISOString()} ${deps.mode} skipped: another repair pass of this project is running`,
    );
    return 0;
  }
}

async function onePass(
  deps: AutoRepairDeps,
  mode: 'dry' | 'on',
): Promise<number> {
  const now = deps.now();
  const stateFile = join(deps.root, STATE);
  const previous = readState(stateFile);
  const last = Date.parse(previous.at ?? '');
  // A clock set back past the last pass starts a new one.
  if (
    !previous.retry &&
    Number.isFinite(last) &&
    last <= now.getTime() &&
    now.getTime() - last < AUTO_REPAIR_INTERVAL_MS
  )
    return 0;
  // Recorded before the pass, so a pass that keeps failing costs one try in
  // each interval, not one in every watch tick.
  const started: PassState = {
    at: now.toISOString(),
    seen: previous.seen,
    failed: previous.failed,
  };
  writePrivate(stateFile, JSON.stringify(started));
  const stamp = now.toISOString();
  const lines: string[] = [];
  const log = (line: string) =>
    lines.push(flat(`${stamp} ${deps.mode} ${line}`));
  const logFile = join(deps.root, REPAIR_LOG);
  let report: AutoRepairReport;
  try {
    report = await deps.pass(mode);
  } catch (error) {
    log(`pass failed: ${told(String(error))}`);
    appendLog(logFile, lines);
    lines.forEach((line) => deps.out(line));
    return 1;
  }
  if (report.busy) log('skipped: another setup or doctor repair is running');
  const seenBefore = new Set(previous.seen);
  const seen: string[] = [];
  // A finding is logged when it first appears, and again only after a pass
  // that did not find it.
  const once = (key: string, line: string) => {
    seen.push(key);
    if (!seenBefore.has(key)) log(line);
  };
  for (const unchecked of report.unchecked)
    once(keyOf('unchecked', unchecked), `could not check ${told(unchecked)}`);
  for (const repair of report.ownerOnly)
    once(
      keyOf('owner', findingKey(repair)),
      `left for the owner (owner-only): ${named(repair)}`,
    );
  const failed: Record<string, number> = {};
  const applied: AutoRepair[] = [];
  let deferred = false;
  for (const repair of report.repairs) {
    const key = repairKey(repair);
    if (repair.outcome === 'would') {
      once(findingKey(repair), `would repair ${named(repair)}`);
      continue;
    }
    if (repair.outcome === 'deferred') {
      // Another job holds a lock the repair takes: it waits for the next
      // tick, with its failure count as it was.
      log(`deferred, a lock was held: ${named(repair)}`);
      if (previous.failed[key]) failed[key] = previous.failed[key];
      deferred = true;
      continue;
    }
    if (repair.outcome === 'applied') {
      log(`repaired ${named(repair)}`);
      applied.push(repair);
      continue;
    }
    const count = (previous.failed[key] ?? 0) + 1;
    failed[key] = count;
    log(
      `repair failed (${count} in a row) ${named(repair)}: ${told(repair.error ?? '')}`,
    );
    if (count >= FAILURES_TO_ESCALATE)
      try {
        await deps.escalate(`doctor-repair:${key}`, {
          what: `the watch job's doctor repair ${repair.step}/${repair.check} failed on ${count} passes in a row`,
          evidence: repair.error ?? 'no error text',
          tried: repair.preview,
          decide: `repair it by hand (crewmill doctor --fix) or switch the pass off with crewmill config apply {"watchRepairs":"off"}`,
        });
      } catch (error) {
        // The log and the record still get this pass; the next one raises it again.
        log(`could not escalate ${named(repair)}: ${told(String(error))}`);
      }
  }
  if (applied.length) {
    const listed = applied
      .slice(0, LISTED)
      .map((repair) => flat(named(repair)));
    if (applied.length > LISTED)
      listed.push(`and ${applied.length - LISTED} more`);
    const refused = await deps
      .tellLead(
        oneLine(
          `WATCH: the doctor repaired ${applied.length} by itself (watch repairs on): ${listed.join('; ')}. Log: ${logFile}`,
        ),
      )
      .catch((error: unknown) => String(error));
    if (refused) log(`could not tell the lead: ${told(refused)}`);
  }
  appendLog(logFile, lines);
  lines.forEach((line) => deps.out(line));
  writePrivate(
    stateFile,
    JSON.stringify({
      at: now.toISOString(),
      // A busy pass applied nothing: keep what the last one found as well.
      seen: report.busy ? [...new Set([...previous.seen, ...seen])] : seen,
      failed: report.busy ? previous.failed : failed,
      ...(report.busy || deferred ? { retry: true } : {}),
    }),
  );
  return 0;
}

/** `crewmill doctor --auto` on this installation: the switch, the doctor and the lead. */
export async function realAutoRepairPass(): Promise<number> {
  const { WATCH_REPAIRS } = await import('./project.ts');
  if (WATCH_REPAIRS === 'off') return 0;
  // Before the pass's record is touched: a session's run must not stand in
  // for the watch job's.
  const { callerSessionId } = await import('./runtime/runtime.ts');
  if (callerSessionId(process.env) || process.env.FACTORY_AGENT_ROLE) {
    const { setupCaller } = await import('./setup/cli.ts');
    if ((await setupCaller(process.env)).kind === 'session') {
      process.stderr.write(
        'doctor: the automatic repair pass is for the watch job or the lead\n',
      );
      return 1;
    }
  }
  const { commandPaths } = await import('./command-registry.ts');
  const paths = await commandPaths();
  const out = (line: string) => process.stdout.write(`${line}\n`);
  return autoRepairPass({
    root: paths.root,
    mode: WATCH_REPAIRS,
    now: () => new Date(),
    async pass(mode) {
      // Loaded only when a pass is due, not on every watch tick.
      const { realEngineDeps, realSetupIo } = await import('./setup/cli.ts');
      const { runAutoRepairs } = await import('./setup/engine.ts');
      const { createStateStep } = await import('./setup/steps/state.ts');
      const { recoveryStep } = await import('./setup/steps/recovery.ts');
      const { realRunner } = await import('./runner.ts');
      const { loadOwnerKeysFromGit } = await import('./passkey.ts');
      const deps = await realEngineDeps(realSetupIo(false), true);
      return runAutoRepairs(
        {
          ...deps,
          steps: [
            // The installed app's origin/main, which update.sh keeps
            // fetched: no fetch of its own on every pass.
            createStateStep({
              repairsOnly: true,
              loadKeys: () => loadOwnerKeysFromGit({ skipFetch: true }),
            }),
            recoveryStep(realRunner, undefined, { worktrees: false }),
          ],
        },
        mode,
      );
    },
    async tellLead(message) {
      const { deskTag, sendToRole } = await import('./send.ts');
      const { readRoster } = await import('./product.ts');
      const { realRunner } = await import('./runner.ts');
      const sent = sendToRole(
        { run: realRunner, roster: readRoster(), env: process.env, out },
        'lead',
        deskTag('lead', process.env) + message,
      );
      return sent.code === 0 ? undefined : (sent.error ?? 'not delivered');
    },
    async escalate(key, escalation) {
      const { escalate } = await import('./escalate.ts');
      escalate(paths, key, escalation, new Date());
    },
    out,
  });
}

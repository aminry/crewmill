// crewmill doctor: inspect the event log from scratch against origin/main's
// committed owner-keys.json (G6 High 2 & Condition C on product #2603).
// Lists every registered owner passkey fingerprint so changes are visible, and
// surfaces any malformed line or unverified owner resolve in events.jsonl.
import { emptyState, foldLines, type Problem } from './fold.ts';
import type { Paths } from './log.ts';
import { allowsLegacyOwnerProof, loadRevocationTail } from './state.ts';
import {
  loadOwnerKeysFromGit,
  shortFingerprint,
  type LoadedOwnerKeys,
  type OwnerKey,
} from './passkey.ts';

export interface DoctorOptions {
  paths: Paths;
  /** Override key loading for tests; defaults to loadOwnerKeysFromGit(). */
  loadKeys?: () => LoadedOwnerKeys;
  /** Optional configured tailnet origin to enforce during fold replay. */
  ownerOrigin?: string;
}

export interface DoctorReport {
  ok: boolean;
  keys: OwnerKey[];
  keysError?: string;
  linesCount: number;
  malformed: number;
  ignored: number;
  unverifiedOwnerResolves: Problem[];
  reopenedOwnerDecisions: string[];
  lines: string[];
}

export function runDoctor(options: DoctorOptions): DoctorReport {
  const loaded = (options.loadKeys ?? loadOwnerKeysFromGit)();
  const out: string[] = [];
  if (loaded.error) {
    out.push(`owner-keys: ERROR (${loaded.error})`);
  } else if (loaded.keys.length === 0) {
    out.push(
      `owner-keys (origin/main, ${loaded.fetched ? 'fetched' : 'cached'}): none registered`,
    );
  } else {
    out.push(
      `owner-keys (origin/main, ${loaded.fetched ? 'fetched' : 'cached'}): ${loaded.keys.length} registered`,
    );
    for (const key of loaded.keys) {
      out.push(
        `  - ${key.device}  ${shortFingerprint(key.fingerprint)}  (${key.fingerprint})  cred:${key.credential_id.slice(0, 12)}`,
      );
    }
  }

  const state = emptyState();
  const unverified: Problem[] = [];
  let history: ReturnType<typeof loadRevocationTail> | undefined;
  try {
    history = loadRevocationTail(options.paths, 0, loaded.revoked ?? []);
  } catch (error) {
    out.push(`events.jsonl: ERROR (${(error as Error).message})`);
  }
  if (history)
    foldLines(
      state,
      history.tail.lines.map((entry) => entry.text),
      {
        ownerKeys: loaded.keys,
        ownerOrigin: options.ownerOrigin,
        ownerRevocations: history.ownerRevocations,
        allowLegacyOwnerProof: allowsLegacyOwnerProof(options.paths),
        onProblem: (_kind, entry, raw) => {
          const by =
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? (raw as Record<string, unknown>).by
              : undefined;
          if (
            entry.reason.startsWith('unverified owner resolve') ||
            (typeof by === 'string' && by.startsWith('owner:'))
          )
            unverified.push(entry);
        },
      },
    );
  if (history)
    out.push(
      `events.jsonl: ${state.log_lines} lines folded, ${state.problems.malformed} malformed, ${state.problems.ignored} ignored`,
    );
  if (unverified.length > 0) {
    out.push(`unverified owner resolves: ${unverified.length}`);
    for (const item of unverified)
      out.push(`  - line ${item.line}: ${item.reason}`);
  } else {
    out.push('unverified owner resolves: 0');
  }

  const reopenedOwnerDecisions = Object.keys(
    state.reopened_owner_decisions ?? {},
  ).sort();
  if (reopenedOwnerDecisions.length > 0) {
    out.push('Decisions reopened after owner passkey compromise:');
    for (const subject of reopenedOwnerDecisions) out.push(`  - ${subject}`);
  }
  const ok = Boolean(history) && !loaded.error && unverified.length === 0;
  return {
    ok,
    keys: loaded.keys,
    ...(loaded.error ? { keysError: loaded.error } : {}),
    linesCount: state.log_lines,
    malformed: state.problems.malformed,
    ignored: state.problems.ignored,
    unverifiedOwnerResolves: unverified,
    reopenedOwnerDecisions,
    lines: out,
  };
}

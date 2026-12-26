// Contract notices (issue 190): while the installation runs the contract
// suites on the factory's pull requests (contract-runs.ts), the merge job
// refuses a head one of them failed on, and the check notices
// (pr-check-notices.ts), which read workflow runs, never saw these results.
// So the check notice pass also tells a factory pull request's owner, once
// per head, which suite failed on its current head, the first test that
// failed and where the run's log is; with no live owner here, the lead.
//
// The results come from the contract state in the factory project's home on
// this installation, which the runs keep (`contract-runs.json`): no GitHub
// read, and the details no public status carries.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONTRACT_RUNS_LOGS,
  CONTRACT_RUNS_SWITCH,
  readContractState,
  type ContractResult,
  type ContractState,
} from './contract-runs.ts';
import { sharedRoot, type Paths } from './log.ts';
import { FACTORY, sharedRepository } from './project.ts';
import { enabledProjects, projectHome, readRegistry } from './projects.ts';
import { writePrivate } from './seat-state.ts';

/** The notices told, by pull request number, beside the check notices. */
export const CONTRACT_NOTICES = 'pr-contract-notices.json';

/** The contract runs' results, read from the factory project's home. */
export interface Contracts {
  home: string;
  state: ContractState;
}

/** One suite that failed on a head, every field checked against its source. */
export interface ContractFailure {
  /** `Contract: project <n>`. */
  context: string;
  reason: string;
  /** The first failing test, `<file> > <name>` (firstFailingTest). */
  test?: string;
  /** The log's file name in `contract-runs/` of the factory home. */
  log?: string;
}

const SHA = /^[0-9a-f]{40}$/;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CONTEXT = /^Contract: project [1-9]\d{0,2}$/;
// runOne's name: the head's first 12 characters, the project's number, a hash.
const LOG = /^[0-9a-f]{12}-p[1-9]\d{0,2}-[0-9a-f]{6}\.log$/;
// firstFailingTest's shape: a contract test file with no `..` segment.
const TEST =
  /^scripts\/factory\/contract\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.test\.ts(?: > [\x20-\x7e]{1,160})?$/;
/** At most this many failing suites are named in one notice. */
const MAX_NAMED = 5;

/** Printable and bounded, as the merge job's own reasons are. */
function shown(text: string | undefined): string | undefined {
  const line = (text ?? '').split('\n')[0]!.trim();
  if (!line) return undefined;
  const printable = line.replace(/[^\x20-\x7e]/g, '?');
  return printable.length > 200 ? `${printable.slice(0, 197)}...` : printable;
}

/**
 * The factory project's home on this installation: this project's own when
 * its repository is the factory's, else the enabled project of the
 * installation's registry whose repository is; null when there is none.
 */
export function contractHome(
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (sharedRepository()) return paths.root;
  const root = sharedRoot(paths, env);
  try {
    const registry = readRegistry(root);
    const entry =
      registry &&
      enabledProjects(registry).find(
        ({ repo }) => repo.toLowerCase() === FACTORY.repo.toLowerCase(),
      );
    return entry ? projectHome(root, entry) : null;
  } catch {
    return null;
  }
}

/**
 * The pull requests' contract results while the runs are switched on in the
 * home (`contract-runs.on`, which the merge job also requires to hold a head
 * to them), or null.
 */
export function readContracts(home: string | null): Contracts | null {
  if (!home || !existsSync(join(home, CONTRACT_RUNS_SWITCH))) return null;
  return { home, state: readContractState(home, 'pulls') };
}

/**
 * The suites that failed on this pull request's head, from the same results
 * the merge job reads. Unlike its contractProblem, this does not compare the
 * record with the current projects and pair lines: a failure recorded before
 * they changed can still be named until the next contract pass runs the head
 * again, which only means one early notice for that head.
 */
export function contractFailures(
  state: ContractState,
  number: number,
  head: string,
): ContractFailure[] {
  if (!SHA.test(head) || !Object.hasOwn(state.heads, head)) return [];
  // The file is the installation's own, but a malformed record names nothing.
  const record = state.heads[head] as ContractState['heads'][string] | null;
  if (!record || typeof record !== 'object') return [];
  if (record.subject !== `pr:${number}` || record.held) return [];
  const { contexts, results } = record;
  if (!Array.isArray(contexts) || !results || typeof results !== 'object')
    return [];
  return contexts.flatMap((context) => {
    if (typeof context !== 'string' || !CONTEXT.test(context)) return [];
    const result = Object.hasOwn(results, context)
      ? (results[context] as ContractResult | null)
      : undefined;
    if (!result || result.state !== 'failed') return [];
    return [
      {
        context,
        reason: shown(result.reason) ?? 'failed',
        ...(typeof result.test === 'string' && TEST.test(result.test)
          ? { test: result.test }
          : {}),
        ...(typeof result.log === 'string' && LOG.test(result.log)
          ? { log: result.log }
          : {}),
      },
    ];
  });
}

/** "Contract: project 2: the contract tests failed, first failing test ..., log <home>/contract-runs/<name>.log" */
export function failureText(
  failures: readonly ContractFailure[],
  home: string,
): string {
  const named = failures.slice(0, MAX_NAMED).map((failure) => {
    const parts = [`${failure.context}: ${failure.reason}`];
    if (failure.test) parts.push(`first failing test ${failure.test}`);
    if (failure.log)
      parts.push(`log ${join(home, CONTRACT_RUNS_LOGS, failure.log)}`);
    return parts.join(', ');
  });
  const more =
    failures.length > MAX_NAMED
      ? `; and ${failures.length - MAX_NAMED} more`
      : '';
  return `${named.join('; ')}${more}`;
}

interface Told {
  head: string;
  to: 'owner' | 'lead';
  at: string;
}

function readTold(file: string): Record<string, Told> {
  try {
    const read: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return read && typeof read === 'object' && !Array.isArray(read)
      ? (read as Record<string, Told>)
      : {};
  } catch {
    return {};
  }
}

/** The part of an open factory pull request the notices read. */
export interface NoticedPull {
  number: number;
  headRefOid: string;
  foreignHead?: boolean;
}

export interface ContractNoticeDeps<P extends NoticedPull = NoticedPull> {
  contracts: Contracts;
  /** The open pull requests of the factory's repository, as listed this pass. */
  pulls: readonly P[];
  stateFile: string;
  /** The pull request's live builder session of this project, or null. */
  ownerOf: (pull: P) => string | null;
  /** Whether a pull request with no live owner is this project's to tell its lead of. */
  ours: (pull: P) => boolean;
  /** Whether the owner's session is closed, so its notice may reload it. */
  asleep?: (owner: string) => boolean;
  notify: (
    owner: string,
    message: string,
    reload?: boolean,
  ) => boolean | 'absent';
  notifyLead?: (message: string) => boolean;
  out: (line: string) => void;
  now?: () => Date;
}

/**
 * Tells each open pull request's owner, once per head, of the contract suites
 * that failed on its current head; the lead instead when the pull request is
 * this project's and has no live owner. A delivery that fails is tried on
 * the next pass. False when one failed.
 */
export function contractNotices<P extends NoticedPull>(
  deps: ContractNoticeDeps<P>,
): boolean {
  const told = readTold(deps.stateFile);
  const now = deps.now ?? (() => new Date());
  let changed = false;
  let ok = true;
  const open = new Set(deps.pulls.map(({ number }) => String(number)));
  for (const key of Object.keys(told))
    if (!open.has(key)) {
      delete told[key];
      changed = true;
    }
  const save = () => {
    writePrivate(deps.stateFile, JSON.stringify(told));
    changed = false;
  };
  for (const pull of deps.pulls) {
    const { number, headRefOid: head } = pull;
    const key = String(number);
    if (
      pull.foreignHead ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !SHA.test(head)
    )
      continue;
    if (told[key]?.head === head) continue;
    const failures = contractFailures(deps.contracts.state, number, head);
    if (!failures.length) continue;
    const subject = `${FACTORY.repo}#${number}`;
    const details = failureText(failures, deps.contracts.home);
    const owner = deps.ownerOf(pull);
    // An owner the runtime finds absent leaves the pull request to the lead.
    if (owner && SESSION.test(owner)) {
      const sent = deps.notify(
        owner,
        `Contract runs red for ${subject} at ${head}: ${details}. The merge job does not land this head until every contract suite passes on it: read the log and fix the cause: a new head runs again, and so does a suite that failed against a project's default branch once that branch moves. https://github.com/${FACTORY.repo}/pull/${number}`,
        deps.asleep?.(owner) ? true : undefined,
      );
      if (sent === true) {
        told[key] = { head, to: 'owner', at: now().toISOString() };
        save();
        continue;
      }
      if (sent === false) {
        ok = false;
        deps.out(`contract-notices: ${subject}: delivery failed`);
        continue;
      }
    }
    if (!deps.ours(pull)) continue;
    const lead = deps.notifyLead?.(
      `ACTION contract-red-unowned: ${subject} at ${head.slice(0, 8)} has no live builder session as its owner, and the merge job refuses it for its contract runs: ${details}. https://github.com/${FACTORY.repo}/pull/${number}`,
    );
    if (lead) {
      told[key] = { head, to: 'lead', at: now().toISOString() };
      save();
    } else {
      ok = false;
      deps.out(`contract-notices: ${subject}: the lead could not be told`);
    }
  }
  if (changed) save();
  return ok;
}

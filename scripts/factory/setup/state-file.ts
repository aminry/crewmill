// setup-state.json in the installation home: the answers given so far and the
// steps that completed, so a run that stopped resumes where it stopped and asks
// nothing it already asked. A secret question's answer is never written here.
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isOwnerApproval, type OwnerApproval } from './approval.ts';
import type { HomeGuard } from './home-guard.ts';
import { isAnswerValue, QUESTION_ID, type AnswerValue } from './step.ts';

export const SETUP_STATE = 'setup-state.json';

export interface SetupState {
  version: 1;
  /** Answers keyed by question ID, none of them a secret's. */
  answers: Record<string, AnswerValue>;
  /** Optional jobs retained after replacing the repository snapshot. */
  installationJobs?: AnswerValue;
  /** Step IDs whose verify passed, in the order they completed. */
  completed: string[];
  /**
   * Every owner yes the lead recorded for an approval step, oldest first, with
   * its time and the owner's words; kept after use, for the record.
   */
  approvals: OwnerApproval[];
  /** The selected product path while onboarding before the clone exists. */
  pendingCheckout?: string;
  updatedAt?: string;
}

export const setupStatePath = (home: string) => join(home, SETUP_STATE);

export const emptySetupState = (): SetupState => ({
  version: 1,
  answers: {},
  completed: [],
  approvals: [],
});

/** The state, or an empty one on a first run; a damaged file is refused, not overwritten. */
export function loadSetupState(home: string): SetupState {
  const path = setupStatePath(home);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return emptySetupState();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`setup: ${path} is not JSON; move it aside to start over`);
  }
  const state = parsed as Partial<SetupState> | null;
  if (
    !state ||
    typeof state !== 'object' ||
    state.version !== 1 ||
    !state.answers ||
    typeof state.answers !== 'object' ||
    Array.isArray(state.answers) ||
    !isAnswerValue(state.answers) ||
    !Object.keys(state.answers).every((id) => QUESTION_ID.test(id)) ||
    (state.installationJobs !== undefined &&
      !isAnswerValue(state.installationJobs)) ||
    !Array.isArray(state.completed) ||
    !state.completed.every((id) => typeof id === 'string') ||
    (state.approvals !== undefined &&
      (!Array.isArray(state.approvals) ||
        !state.approvals.every((approval) => isOwnerApproval(approval))))
  )
    throw new Error(
      `setup: ${path} is not a version 1 setup state; move it aside to start over`,
    );
  return {
    version: 1,
    ...(typeof state.pendingCheckout === 'string'
      ? { pendingCheckout: state.pendingCheckout }
      : {}),
    answers: { ...state.answers },
    ...(state.installationJobs !== undefined
      ? { installationJobs: state.installationJobs }
      : {}),
    completed: [...state.completed],
    // A state written before approvals were recorded has none.
    approvals: (state.approvals ?? []).map((approval) => ({ ...approval })),
    ...(typeof state.updatedAt === 'string'
      ? { updatedAt: state.updatedAt }
      : {}),
  };
}

/**
 * Write the state privately and atomically. Refuses an answer to a question
 * marked secret, so a step that forgot to keep one out cannot leak it here.
 */
export function saveSetupState(
  home: string,
  state: SetupState,
  secretIds: ReadonlySet<string>,
  now: Date,
  /** Refuses the real factory home under a test (home-guard.ts). */
  guard: HomeGuard,
) {
  const leaked = Object.keys(state.answers).filter((id) => secretIds.has(id));
  if (state.installationJobs !== undefined && secretIds.has('jobs'))
    leaked.push('jobs');
  if (leaked.length)
    throw new Error(
      `setup: refusing to write the secret answer to ${leaked.join(', ')} to the setup state`,
    );
  const path = setupStatePath(home);
  guard(path);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  const next: SetupState = { ...state, updatedAt: now.toISOString() };
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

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
import type { HomeGuard } from './home-guard.ts';
import { isAnswerValue, QUESTION_ID, type AnswerValue } from './step.ts';

export const SETUP_STATE = 'setup-state.json';

export interface SetupState {
  version: 1;
  /** Answers keyed by question ID, none of them a secret's. */
  answers: Record<string, AnswerValue>;
  /** Step IDs whose verify passed, in the order they completed. */
  completed: string[];
  updatedAt?: string;
}

export const setupStatePath = (home: string) => join(home, SETUP_STATE);

export const emptySetupState = (): SetupState => ({
  version: 1,
  answers: {},
  completed: [],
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
    !Array.isArray(state.completed) ||
    !state.completed.every((id) => typeof id === 'string')
  )
    throw new Error(
      `setup: ${path} is not a version 1 setup state; move it aside to start over`,
    );
  return {
    version: 1,
    answers: { ...state.answers },
    completed: [...state.completed],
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

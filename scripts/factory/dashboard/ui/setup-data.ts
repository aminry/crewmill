/**
 * What the server sends the setup page (`/api/setup`, and the refresh POST's
 * answer): the project's setup plan as the page shows it. The server builds it
 * in `src/setup-render.ts`; `setup.tsx` only renders it.
 *
 * The plan's strings come from the repository and the Mac (names, labels, file
 * contents, commands), so the server passes every one through `printable`
 * first: each character a terminal or the browser's bidirectional layout would
 * act on arrives as a `\u` escape, and the page shows the rest as text.
 */

/** What the page holds: nothing read yet, a read or an apply going, the plan, or why the read failed. */
export type SetupState = 'unread' | 'running' | 'applying' | 'ok' | 'error';

/** Who the plan was read as, which decides whether approval steps need a recorded yes. */
export type SetupCaller = 'owner' | 'lead' | 'session';

/**
 * Apply on this listener: `none` where the dashboard cannot apply a step,
 * `local` on this Mac's page (Apply is on the tailnet page), `tailnet` where
 * the owner's passkey applies a step.
 */
export type SetupApplyMode = 'none' | 'local' | 'tailnet';

export interface SetupPayload {
  state: SetupState;
  view: SetupViewData;
}

export interface SetupViewData {
  /** The server's clock when it built this view (ms). */
  now: number;
  /** The project's `owner/repo`, as text. */
  repo: string;
  apply: SetupApplyMode;
  /** When the read going now started (ISO); null when none is. */
  reading: string | null;
  /** The latest read: the plan, or why there is none; null before the first ends. */
  read: SetupRead | null;
}

/**
 * The latest read. A failed read carries no steps, not even the last good
 * plan's, so the page never passes off an old plan as the current one.
 */
export type SetupRead = SetupPlanRead | SetupFailedRead;

export interface SetupPlanRead {
  ok: true;
  /** When the read ended (ISO). */
  at: string;
  caller: SetupCaller;
  steps: SetupStepData[];
}

export interface SetupFailedRead {
  ok: false;
  /** When the read ended (ISO). */
  at: string;
  /** Why it failed, one printable line per line. */
  error: string;
}

export interface SetupStepData {
  id: string;
  title: string;
  /** What setup found, one line each. */
  found: string[];
  questions: SetupQuestionData[];
  /** How many changes the step makes; null while it waits on answers. */
  changes: number | null;
  /** What each change does, as the plan previews it; null while the step waits on answers. */
  previews: SetupPreviewData[] | null;
  /** Why the step needs the owner's yes, when it does. */
  approval: SetupApprovalData | null;
  /** Apply for this step; null where the dashboard cannot apply a step. */
  apply: SetupStepApply | null;
}

export interface SetupQuestionData {
  id: string;
  prompt: string;
  kind: 'choice' | 'text' | 'boolean' | 'list';
  open: boolean;
  /** A secret is answered only at a hidden prompt in the owner's terminal. */
  secret: boolean;
  /** Ask again on a new run, even after the last run verified successfully. */
  runOnly: boolean;
  options: { value: string; label: string }[];
  /** The recorded answer of an answered question: a string as it is, other data as JSON. */
  answer: string | null;
  /** Setup's suggestion: a string as it is, other data as JSON. */
  suggestion: string | null;
  reason: string | null;
}

export interface SetupPreviewData {
  heading: string;
  /** The change's detail (a diff, a body, a file), one line each. */
  detail: string[];
}

export interface SetupApprovalData {
  reason: string;
  /** The digest of the plan a yes approves; null until the step's questions are answered. */
  digest: string | null;
  /** A session makes the changes only with the owner's recorded yes. */
  required: boolean;
  /** Why only the owner's passkey or their own shell applies the plan, or null. */
  passkey: string | null;
}

export interface SetupStepApply {
  /** The apply of this step going now. */
  running: SetupApplyRunning | null;
  /** The plan Apply signs, when the step has changes to make and is not being applied. */
  offer: { digest: string } | null;
  /** The latest apply of this step, unless it is being applied again. */
  result: SetupApplyResult | null;
}

export interface SetupApplyRunning {
  digest: string;
  /** The device whose passkey said yes. */
  device: string;
  /** When it started (ISO). */
  started: string;
}

export interface SetupApplyResult {
  /** applied; stale: the plan changed before it ran; refused: setup refused the yes; failed: a change or check failed. */
  outcome: 'applied' | 'stale' | 'refused' | 'failed';
  digest: string;
  device: string;
  /** When it started (ISO). */
  started: string;
  /** The run's output, one printable line per line; empty when it printed nothing. */
  output: string;
}

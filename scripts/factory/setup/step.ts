// The setup step contract (docs/plans/easy-setup-and-runtimes.md, "The step
// contract"). Setup is a fixed, ordered list of steps; `crewmill setup` runs
// each one's detect, questions, plan, apply and verify, and `crewmill doctor`
// runs only detect and verify. A step reads through the context and changes
// nothing itself: every effect is a typed Change record that `plan` returns and
// `apply` hands back to `context.perform`, which refuses any change `plan` did
// not return, so the preview is exactly what is applied.
import type { Runner } from '../runner.ts';

/** A value an answers file or a person gives for one question. */
export type AnswerValue =
  | string
  | number
  | boolean
  | null
  | AnswerValue[]
  | { [key: string]: AnswerValue };

/** Whether a value read from JSON or YAML is an answer: JSON data only. */
export function isAnswerValue(value: unknown, depth = 0): value is AnswerValue {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value))
    return value.every((item) => isAnswerValue(item, depth + 1));
  if (
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return Object.values(value).every((item) => isAnswerValue(item, depth + 1));
  return false;
}

/** A question ID: what the answers file and the setup state key by. */
export const QUESTION_ID = /^[A-Za-z][A-Za-z0-9_.-]*$/;

/** Answers keyed by question ID. */
export type Answers = Readonly<Record<string, AnswerValue>>;

export interface Question {
  /** Unique across every step: the answers file and the setup state key by it. */
  id: string;
  /** What the person is asked, as one line. */
  prompt: string;
  /**
   * `choice`: one of `options`; `text`: a line of text; `boolean`: yes or no;
   * `list`: strings (comma separated at a prompt).
   */
  kind: 'choice' | 'text' | 'boolean' | 'list';
  listChoices?: readonly string[];
  options?: readonly { value: string; label: string }[];
  /** The suggested answer, which a person accepts by pressing Enter. */
  suggestion?: AnswerValue;
  /** Why the suggestion, as one line. */
  reason?: string;
  /**
   * A key or token: asked at a hidden prompt, never read from an answers file
   * and never written to the setup state. No change may hold its value, since a
   * preview prints every field: the first step that stores one adds a change
   * kind that names the secret by question ID and is previewed without it.
   */
  secret?: boolean;
  /**
   * `false`: an approval asked again on every run. Its answer is taken from
   * the answers file or the person in this run, and never written to or read
   * from the setup state, so a yes given once cannot make the change again in
   * a later run after someone undid it.
   */
  remember?: false;
  /** A reason the value is refused, or undefined when it is acceptable. */
  validate?: (value: AnswerValue) => string | undefined;
}

/** What a step found in place, as lines to print and facts for the plan. */
export interface Detected<Facts = unknown> {
  lines: string[];
  /** JSON-serializable: `--plan --json` prints it. */
  facts: Facts;
}

/**
 * One effect a step makes, in the form its preview prints. A change never holds
 * a secret's value, since the preview prints every field: the engine refuses one.
 */
export type Change =
  | {
      kind: 'github';
      summary: string;
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      /** The API path, as `gh api` takes it: `repos/<owner>/<name>/labels`. */
      path: string;
      body?: AnswerValue;
    }
  | {
      kind: 'file';
      summary: string;
      /** Absolute path. */
      path: string;
      content: string;
      /** Defaults to 0o600. */
      mode?: number;
    }
  | {
      /**
       * A file committed to a branch of a GitHub repository (the contents
       * API), previewed as a diff against what the branch has there now.
       */
      kind: 'repo-file';
      summary: string;
      /** `owner/name`. */
      repo: string;
      branch: string;
      /** The file's path in the repository: `.factory/project.yml`. */
      path: string;
      content: string;
      /** The commit's message. */
      message: string;
      /** The file the branch has at `path`, which this replaces; absent for a new one. */
      previous?: { sha: string; content: string };
    }
  | {
      kind: 'launchd';
      summary: string;
      label: string;
      /** The agent's property list, written to ~/Library/LaunchAgents/<label>.plist. */
      plist: string;
    }
  | {
      kind: 'command';
      summary: string;
      command: string;
      args: string[];
      /** Only run when `--yes` is passed; otherwise printed for the person to run. */
      requireYes?: boolean;
      /** Extra preview lines shown under the command heading (for example, launchd labels and plists). */
      detail?: string[];
    }
  | {
      /** Needs a person: printed with its link and choices, then awaited. */
      kind: 'manual';
      summary: string;
      url?: string;
      instructions: string[];
    };

/** One outcome check: what `verify` and `crewmill doctor` report. */
export interface Check {
  /** Verified values for the terminal's closing summary. */
  result?: {
    lead?: string;
    dashboard?: boolean;
    runner?: 'on' | 'dry';
    needsWork?: boolean;
  };
  name: string;
  ok: boolean;
  /** The lines that show the outcome, printed as they are. */
  lines: string[];
  /** What to do when it fails, as one line. */
  fix?: string;
  /** Doctor only. Capture the exact target and recheck its preconditions on apply. */
  repair?: {
    access: 'lead-safe' | 'owner-only';
    preview: string;
    apply: () => Promise<void>;
  };
  /** Why the check's own code could not run: printed on stderr. */
  error?: string;
}

export interface Applied {
  /** The changes made, in order: each one `plan` returned. */
  changes: Change[];
}

/** Everything a step may read the world through. */
export interface SetupContext {
  /** The installation's home, where the setup state is kept. */
  home: string;
  /** The user's home folder, for ~/Library/LaunchAgents. */
  userHome?: string;
  /** The launchd domain's user ID. */
  uid?: number;
  env: NodeJS.ProcessEnv;
  /** Non-secret answers known so far (CLI arguments, answers file, setup state). */
  answers?: Answers;
  /**
   * Set in a run that changes nothing (`crewmill doctor`, `--dry-run`,
   * `--plan --json`), which reports what is there now: a step does not wait
   * there for something to finish.
   */
  checking?: boolean;
  /** The watch repair pass skips advisory reads that cannot offer a repair. */
  automaticRepair?: boolean;
  /** Supplied only by doctor for the confirmed repair closure. */
  repairRunner?: Runner;
  /** Read-only during detect, plan and verify: a `gh` write is refused. */
  run: Runner;
  /**
   * Makes one planned change. Refuses a change the step's plan did not return,
   * one already made in this run, and any change outside apply.
   */
  perform: (change: Change) => Promise<void>;
  /** Prints a line of progress while apply waits on GitHub; absent outside apply. */
  progress?: (line: string) => void;
}

export interface SetupStep<Facts = unknown> {
  /** Kebab-case: `prerequisites`, `runtime`, `state`. */
  id: string;
  /** One line: what the step sets up and checks. */
  title: string;
  /**
   * Set on an approval step: why its changes need the owner's explicit yes
   * (they change GitHub repository settings, install or switch launchd jobs,
   * or start paid sessions), as a phrase: `changes GitHub repository settings`.
   * Run from an agent session, such a step applies only the plan the owner
   * approved, which the setup state records (`setup/approval.ts`).
   */
  approval?: string;
  /** Read-only: what is already in place, and what is missing. */
  detect(context: SetupContext): Promise<Detected<Facts>>;
  /** The questions this step still needs answered, given what it detected. */
  questions(detected: Detected<Facts>, answers: Answers): Question[];
  /** The exact changes it would make: no side effects. */
  plan(detected: Detected<Facts>, answers: Answers): Change[];
  /** Makes the planned changes through `context.perform`. */
  apply(changes: Change[], context: SetupContext): Promise<Applied>;
  /** Read-only: whether the step's outcome holds now. */
  verify(context: SetupContext): Promise<Check[]>;
}

/** The apply most steps need: make each planned change in order. */
export async function performAll(
  changes: Change[],
  context: SetupContext,
): Promise<Applied> {
  for (const change of changes) await context.perform(change);
  return { changes };
}

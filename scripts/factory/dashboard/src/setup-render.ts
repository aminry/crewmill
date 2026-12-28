/**
 * The setup page's data: every step of the project's setup plan, with Apply
 * where the owner's passkey works. The plan's strings come from the
 * repository and the Mac (names, labels, file contents, commands), so every
 * one is passed through `printable`: each character a terminal or the
 * browser's bidirectional layout would act on is written as a `\u` escape.
 * The page (`ui/setup.tsx`) shows each as text, which Preact HTML-escapes.
 */
import { printable } from '../../printable.ts';
import type { Clock } from './format.ts';
import type { ApplyOutcome, ApplyStatus } from './setup-apply.ts';
import type {
  PlanQuestion,
  PlanStep,
  SetupPlan,
  SetupStatus,
} from './setup-plan.ts';
import type {
  SetupApplyResult,
  SetupPayload,
  SetupQuestionData,
  SetupRead,
  SetupState,
  SetupStepApply,
  SetupStepData,
  SetupViewData,
} from '../ui/setup-data.ts';

export type { SetupState } from '../ui/setup-data.ts';

/** One line of plan text, as text. */
const text = (value: unknown) => printable(String(value ?? ''));

/** Several lines of text (an error, a run's output), each line as text. */
const lines = (value: string) =>
  value
    .split('\n')
    .map((line) => text(line))
    .join('\n');

/** An answer or suggestion: a string as it is, other data as JSON. */
const shown = (value: unknown) =>
  text(typeof value === 'string' ? value : JSON.stringify(value));

const iso = (ms: number) => new Date(ms).toISOString();

/** Apply as one listener shows it: the buttons only where the owner's passkey works. */
export interface ApplyView {
  status: ApplyStatus;
  /** The tailnet page, where Apply asks for the owner's passkey. */
  interactive: boolean;
}

export function setupState(
  status: SetupStatus,
  apply?: ApplyStatus,
): SetupState {
  if (apply?.running) return 'applying';
  if (status.running !== null) return 'running';
  if (!status.last) return 'unread';
  return status.last.ok ? 'ok' : 'error';
}

function question(
  item: PlanQuestion,
  answers: SetupPlan['answers'],
): SetupQuestionData {
  return {
    id: text(item.id),
    prompt: text(item.prompt),
    kind: item.kind,
    open: item.open,
    secret: item.secret === true,
    runOnly: item.remember === false,
    options: (
      item.options ??
      item.listChoices?.map((value) => ({ value, label: value })) ??
      []
    ).map((option) => ({
      value: text(option.value),
      label: text(option.label),
    })),
    answer:
      !item.open && Object.hasOwn(answers, item.id)
        ? shown(answers[item.id])
        : null,
    suggestion: item.suggestion === undefined ? null : shown(item.suggestion),
    reason: item.reason ? text(item.reason) : null,
  };
}

function applyResult(result: ApplyOutcome): SetupApplyResult {
  return {
    outcome: result.outcome,
    digest: text(result.digest),
    device: text(result.device),
    started: iso(result.started),
    output: result.output ? lines(result.output) : '',
  };
}

/** Apply for one step: the running apply, the plan Apply signs, and the latest outcome. */
function stepApply(step: PlanStep, apply: ApplyView): SetupStepApply {
  const running = apply.status.running;
  const mine = running !== null && running.step === step.id;
  const result = apply.status.results[step.id];
  return {
    running: mine
      ? {
          digest: text(running.digest),
          device: text(running.device),
          started: iso(running.started),
        }
      : null,
    offer:
      !mine && step.digest && step.changes !== null
        ? { digest: text(step.digest) }
        : null,
    result: result && !mine ? applyResult(result) : null,
  };
}

export function stepData(
  step: PlanStep,
  plan: SetupPlan,
  apply: ApplyView | undefined,
): SetupStepData {
  return {
    id: text(step.id),
    title: text(step.title),
    found: step.detected.lines.map((line) => text(line)),
    questions: step.questions.map((item) => question(item, plan.answers)),
    changes: step.changes === null ? null : step.changes.length,
    previews:
      step.previews === null
        ? null
        : step.previews.map((preview) => ({
            heading: text(preview.heading),
            detail: preview.detail.map((line) => text(line)),
          })),
    approval: step.approval
      ? {
          reason: text(step.approval.reason),
          digest:
            step.approval.digest === null ? null : text(step.approval.digest),
          required: step.approval.required,
          passkey:
            step.approval.passkey === null ? null : text(step.approval.passkey),
        }
      : null,
    apply: apply ? stepApply(step, apply) : null,
  };
}

function readOf(
  status: SetupStatus,
  apply: ApplyView | undefined,
): SetupRead | null {
  const last = status.last;
  if (!last) return null;
  if (!last.ok)
    return { ok: false, at: iso(last.at), error: lines(last.error) };
  return {
    ok: true,
    at: iso(last.at),
    caller: last.plan.caller,
    steps: last.plan.steps.map((step) => stepData(step, last.plan, apply)),
  };
}

/**
 * The page's data for one status: the plan with its age, the read going now,
 * or why the latest read failed, and Apply as this listener offers it.
 */
export function setupPayloadData(
  status: SetupStatus,
  clock: Clock,
  apply?: ApplyView,
): SetupPayload {
  const view: SetupViewData = {
    now: clock.now,
    repo: text(status.repo),
    apply: apply ? (apply.interactive ? 'tailnet' : 'local') : 'none',
    reading: status.running === null ? null : iso(status.running),
    read: readOf(status, apply),
  };
  return { state: setupState(status, apply?.status), view };
}

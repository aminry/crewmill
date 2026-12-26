/**
 * The setup page: every step of the project's setup plan, read-only. The
 * plan's strings come from the repository and the Mac (names, labels, file
 * contents, commands), so every one is shown as text: each character a
 * terminal or the browser's bidirectional layout would act on is written as a
 * `\u` escape (`printable`), and the rest is HTML-escaped (`esc`).
 */
import { DASHBOARD_NAME } from '../../project.ts';
import { printable } from '../../printable.ts';
import { ago, type Clock } from './format.ts';
import { esc, renderSwitcher, wordmark } from './render.ts';
import type { ApplyOutcome, ApplyStatus } from './setup-apply.ts';
import type {
  PlanApproval,
  PlanQuestion,
  PlanStep,
  SetupPlan,
  SetupStatus,
} from './setup-plan.ts';

/** One line of plan text, as text. */
const text = (value: unknown) => esc(printable(String(value ?? '')));

/** Several lines of text (an error), one escaped line each. */
const lines = (value: string) =>
  value
    .split('\n')
    .map((line) => text(line))
    .join('\n');

/** An answer or suggestion: a string as it is, other data as JSON. */
const shown = (value: unknown) =>
  text(typeof value === 'string' ? value : JSON.stringify(value));

const iso = (ms: number) => new Date(ms).toISOString();

/** A relative time the page's clock keeps current. */
const rel = (ms: number, now: number) =>
  `<time datetime="${iso(ms)}" data-rel="ago">${esc(ago(iso(ms), now))}</time>`;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Who the plan was read as, which decides whether approval steps need a recorded yes. */
const CALLER_WORDS: Record<SetupPlan['caller'], string> = {
  owner: 'as the owner',
  lead: 'as the lead session',
  session: 'as an agent session',
};

/** What the view holds, for the page's script. */
export type SetupState = 'unread' | 'running' | 'applying' | 'ok' | 'error';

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

function question(item: PlanQuestion, answers: SetupPlan['answers']) {
  const meta: string[] = [];
  if (item.secret)
    meta.push(
      '<p class="setup-note">A secret: answered only at a hidden prompt in the owner’s terminal, never here or in chat.</p>',
    );
  if (item.options?.length)
    meta.push(
      `<ul class="setup-options">${item.options
        .map(
          (option) =>
            `<li><span class="mono">${text(option.value)}</span> <span class="muted">${text(option.label)}</span></li>`,
        )
        .join('')}</ul>`,
    );
  if (!item.open && Object.hasOwn(answers, item.id))
    meta.push(
      `<p class="setup-answer"><span class="kicker">Answer</span> <span class="mono">${shown(answers[item.id])}</span></p>`,
    );
  if (item.suggestion !== undefined)
    meta.push(
      `<p class="setup-answer"><span class="kicker">Suggested</span> <span class="mono">${shown(item.suggestion)}</span></p>`,
    );
  if (item.reason) meta.push(`<p class="setup-why">${text(item.reason)}</p>`);
  return `<li class="setup-question${item.open ? ' open' : ''}"><div class="setup-question-head"><p class="setup-prompt">${text(item.prompt)}</p><span class="chip">${item.open ? '<span class="hl">open</span>' : 'answered'}</span></div><p class="setup-id muted"><span class="mono">${text(item.id)}</span> · ${esc(item.kind)}</p>${meta.join('')}</li>`;
}

function approvalNote(step: PlanStep, approval: PlanApproval | null) {
  if (!approval) return '';
  // The dashboard reads the plan as the owner, for whom no step is required:
  // the passkey note follows the plan's passkey reason alone.
  if (approval.digest)
    return `<p class="setup-approval">This step ${text(approval.reason)}. Plan digest <span class="mono">${text(approval.digest)}</span>${approval.passkey ? `: it ${text(approval.passkey)}, so a session never makes these changes; only the owner’s passkey or their own shell does.` : approval.required ? ': a session makes these changes only with the owner’s recorded yes to this plan.' : '.'}</p>`;
  if (step.changes === null)
    return `<p class="setup-approval">This step ${text(approval.reason)}, so once its questions are answered its changes need the owner’s yes.</p>`;
  return '';
}

/** The step's state, said once in its head. */
function stepChip(step: PlanStep) {
  if (step.changes === null)
    return '<span class="chip"><span class="hl">waiting on answers</span></span>';
  if (!step.changes.length)
    return '<span class="chip"><span class="mark done" role="img" aria-label="Done"></span>in place</span>';
  const count = plural(step.changes.length, 'change');
  return step.approval?.digest
    ? `<span class="chip">${count}, needs a yes</span>`
    : `<span class="chip">${count}</span>`;
}

function changes(step: PlanStep) {
  if (step.previews === null)
    return '<p class="empty">Waiting on the open questions above.</p>';
  if (!step.previews.length) return '<p class="empty">Nothing to change.</p>';
  return `<ol class="setup-changes">${step.previews
    .map((preview, index) =>
      preview.detail.length
        ? `<li><details data-key="${text(step.id)}:${index}"><summary>${text(preview.heading)}</summary><pre class="setup-detail">${preview.detail.map((line) => text(line)).join('\n')}</pre></details></li>`
        : `<li><p class="setup-heading">${text(preview.heading)}</p></li>`,
    )
    .join('')}</ol>`;
}

const OUTCOME: Record<
  ApplyOutcome['outcome'],
  { mark: string; label: string; words: string }
> = {
  applied: { mark: 'done', label: 'Done', words: 'Applied' },
  stale: {
    mark: 'wrong',
    label: 'Went wrong',
    words:
      'Not applied: the plan changed before it ran. Refresh and check the new preview before applying again. Asked',
  },
  refused: {
    mark: 'wrong',
    label: 'Went wrong',
    words: 'Refused by setup. Asked',
  },
  failed: { mark: 'wrong', label: 'Went wrong', words: 'Failed. Started' },
};

/** The latest apply of this step: what happened, with its output. */
function applyResult(result: ApplyOutcome, step: PlanStep, now: number) {
  const said = OUTCOME[result.outcome];
  const output = result.output
    ? `<details data-key="apply:${text(step.id)}"${result.outcome === 'applied' ? '' : ' open'}><summary>Output of crewmill setup</summary><pre class="setup-detail">${lines(result.output)}</pre></details>`
    : '';
  return `<div class="setup-result" data-outcome="${result.outcome}" role="status"><p><span class="mark ${said.mark}" role="img" aria-label="${said.label}"></span><span>${said.words} ${rel(result.started, now)} with the passkey of ${text(result.device)}, for plan <span class="mono">${text(result.digest)}</span>.</span></p>${output}</div>`;
}

/** Apply for one step: the running apply, the button, or where to find it. */
function applyBlock(step: PlanStep, apply: ApplyView | undefined, now: number) {
  if (!apply) return '';
  const running = apply.status.running;
  const parts: string[] = [];
  if (running?.step === step.id)
    parts.push(
      `<p class="setup-status" role="status"><span class="mark running" aria-hidden="true"></span><span>Applying plan <span class="mono">${text(running.digest)}</span> with the passkey of ${text(running.device)}, since ${rel(running.started, now)}.</span></p>`,
    );
  else if (step.digest && step.changes?.length)
    parts.push(
      apply.interactive
        ? `<div class="setup-apply-row"><button type="button" class="setup-apply" data-step="${text(step.id)}" data-digest="${text(step.digest)}"${running ? ' disabled' : ''}>Apply</button><p class="muted">Makes exactly the ${plural(step.changes.length, 'change')} above (plan <span class="mono">${text(step.digest)}</span>), with your passkey.</p></div><p class="setup-apply-status" role="alert" hidden></p>`
        : `<p class="setup-apply-note muted">Apply this step from the dashboard on the tailnet, with the owner’s passkey (plan <span class="mono">${text(step.digest)}</span>).</p>`,
    );
  const result = apply.status.results[step.id];
  if (result && running?.step !== step.id)
    parts.push(applyResult(result, step, now));
  return parts.join('');
}

function stepCard(
  step: PlanStep,
  index: number,
  plan: SetupPlan,
  apply: ApplyView | undefined,
  now: number,
) {
  const found = step.detected.lines.length
    ? `<ul class="setup-lines">${step.detected.lines.map((line) => `<li>${text(line)}</li>`).join('')}</ul>`
    : '<p class="empty">Nothing to report.</p>';
  const questions = step.questions.length
    ? `<h4 class="kicker">Questions</h4><ul class="setup-questions">${step.questions.map((item) => question(item, plan.answers)).join('')}</ul>`
    : '';
  return `<li class="sheet setup-step" data-key="${text(step.id)}"><header class="setup-step-head"><span class="setup-n">${index + 1}</span><div class="setup-step-title"><h3>${text(step.title)}</h3><p class="muted mono">${text(step.id)}</p></div>${stepChip(step)}</header><div class="setup-step-body"><h4 class="kicker">Found</h4>${found}${questions}<h4 class="kicker">Changes</h4>${changes(step)}${approvalNote(step, step.approval)}${applyBlock(step, apply, now)}</div></li>`;
}

function summary(plan: SetupPlan) {
  const open = plan.steps.filter((step) => step.changes === null).length;
  const pending = plan.steps.filter((step) => step.changes?.length).length;
  const parts = [plural(plan.steps.length, 'step')];
  parts.push(
    open
      ? `<span class="hl">${open} waiting on answers</span>`
      : 'no open questions',
  );
  parts.push(pending ? `${pending} with changes to make` : 'nothing to change');
  return parts.join(', ');
}

/**
 * The page's view of one status: the plan with its age, the read going now,
 * or why the latest read failed. A failed read shows no steps, not even the
 * last good plan's, so the page never passes off an old plan as the current one.
 */
export function renderSetupView(
  status: SetupStatus,
  clock: Clock,
  apply?: ApplyView,
) {
  const { now } = clock;
  // A narrow screen never breaks a flag at its hyphens; a long repository
  // name may still wrap anywhere.
  const command = `<span class="mono setup-command">crewmill setup ${text(status.repo)} <span>--plan</span> <span>--json</span></span>`;
  const reading =
    status.running === null
      ? ''
      : `<p class="setup-status" role="status"><span class="mark running" aria-hidden="true"></span><span>Reading the plan. It takes a minute or less.</span></p>`;
  const last = status.last;
  if (!last)
    return `${reading || `<p class="setup-status" role="status"><span class="mark waiting" aria-hidden="true"></span><span>The plan has not been read yet. Refresh reads it with ${command}.</span></p>`}`;
  if (!last.ok)
    return `${reading}<div class="truth setup-error" role="alert"><span class="mark wrong" role="img" aria-label="Went wrong"></span><div><p>${command} failed, as of ${rel(last.at, now)}, so no steps are shown:</p><pre class="setup-detail">${lines(last.error)}</pre></div></div>`;
  const { plan } = last;
  const age = `<p class="setup-age">Read with ${command} ${CALLER_WORDS[plan.caller]}, as of ${rel(last.at, now)}. ${summary(plan)}.</p>`;
  return `${reading}${age}<ol class="setup-steps">${plan.steps.map((step, index) => stepCard(step, index, plan, apply, now)).join('')}</ol>`;
}

const BACK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12H5M10 7l-5 5 5 5"/></svg>';

export interface SetupPageOptions {
  /** The project this page is about, when the installation has several. */
  project?: string;
  /** Every project with what waits for the owner in it, when the installation has several. */
  projects?: readonly { id: string; needs: number }[];
  /** Apply, when the dashboard can apply a step with the owner's passkey. */
  apply?: ApplyView;
}

/** What the page says it does, by what this listener can do. */
function lede(repo: string, apply: ApplyView | undefined) {
  const what = `What setup finds for ${text(repo)}, what it still asks and the exact changes it would make.`;
  if (apply?.interactive)
    return `${what} Apply makes one step’s changes with your passkey; setup checks the plan again just before, and refuses one that changed.`;
  if (apply)
    return `${what} Here it only reads the plan; Apply, with the owner’s passkey, is on the dashboard on the tailnet.`;
  return `${what} This page only reads the plan; the lead or the owner’s terminal makes the changes.`;
}

export function renderSetupPage(
  status: SetupStatus,
  clock: Clock,
  assetVersion: string,
  options: SetupPageOptions = {},
) {
  const v = esc(assetVersion);
  const query =
    options.project === undefined
      ? ''
      : `?project=${encodeURIComponent(options.project)}`;
  const switcher =
    options.projects && options.project !== undefined
      ? `<nav class="projects" id="projects" aria-label="Projects">${renderSwitcher(options.projects, options.project, '/setup')}</nav>`
      : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f6f1e7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#24211e" media="(prefers-color-scheme: dark)">
<meta name="referrer" content="no-referrer">
<title>Setup · ${esc(DASHBOARD_NAME)}</title>
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="preload" href="/fonts/display.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/inter-tight.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/dashboard.css?v=${v}">
<script type="module" src="/assets/setup.js?v=${v}"></script>
</head>
<body class="setup-page"${options.project === undefined ? '' : ` data-project="${esc(options.project)}"`}>
<header class="topbar"><a class="home" href="/${query}" aria-label="Back to the dashboard">${wordmark}</a>${switcher}<a class="alerts back" href="/${query}" aria-label="Dashboard">${BACK_ICON}<span class="label" aria-hidden="true">Dashboard</span></a></header>
<main>
<section class="block setup" aria-labelledby="setup-title">
<header class="head"><h1 class="title" id="setup-title">Setup</h1><button type="button" class="setup-refresh" id="setup-refresh">Refresh</button></header>
<p class="setup-lede muted">${lede(status.repo, options.apply)}</p>
<div id="setup-view" data-state="${setupState(status, options.apply?.status)}" aria-live="polite">${renderSetupView(status, clock, options.apply)}</div>
</section>
</main>
</body>
</html>
`;
}

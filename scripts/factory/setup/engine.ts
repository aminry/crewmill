// Runs the setup steps: `crewmill setup` (detect, questions, plan, preview,
// apply, verify for each step in order) and `crewmill doctor` (detect and
// verify only). The engine owns every effect: detect, plan and verify get a
// read-only runner, and apply makes a change only through `perform`, which
// takes nothing the step's plan did not return.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Runner } from '../runner.ts';
import {
  approvalReason,
  planDigest,
  NO_DASHBOARD_ORIGIN,
  planPasskeyReason,
  STALE_PLAN,
  type ApprovalPasskey,
  type GivenApproval,
  type OwnerApproval,
  type SetupCaller,
} from './approval.ts';
import {
  changeKey,
  makeChange,
  previewChange,
  readOnlyRunner,
  type MakeDeps,
} from './changes.ts';
import { checkoutRepo, resolveProductCheckout } from './product-checkout.ts';
import { realHomeGuard } from './home-guard.ts';
import type { SetupPasskeyProof } from './passkey-approval.ts';
import { canonicalJson, type OwnerKey } from '../passkey.ts';
import { validRepo } from './github-read.ts';
import type { SetupState } from './state-file.ts';
import { printable } from '../printable.ts';
import {
  isAnswerValue,
  QUESTION_ID,
  type AnswerValue,
  type Answers,
  type Change,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from './step.ts';

export interface SetupIo {
  detecting?: <T>(detect: () => Promise<T>) => Promise<T>;
  showDetails?: (message?: string) => Promise<boolean>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Whether a person is there to answer questions and confirm changes. */
  interactive: boolean;
  /** Reads one answer as typed (hidden for a secret); '' takes the suggestion. */
  ask: (question: Question) => Promise<string>;
  confirm: (question: string) => Promise<boolean>;
  /** Shows a manual change and resolves once the person says it is done. */
  waitForPerson: MakeDeps['waitForPerson'];
  now: () => Date;
}

export interface EngineDeps {
  steps: readonly SetupStep[];
  inbox?: boolean;
  /** The installation home: where setup-state.json is kept. */
  home: string;
  /** The user's home folder, for launchd agents. */
  userHome: string;
  uid: number;
  env: NodeJS.ProcessEnv;
  /** The real runner; steps only ever see it read-only. */
  run: Runner;
  io: SetupIo;
  /** Who runs setup, which decides whether an approval step needs a recorded owner yes. */
  caller: SetupCaller;
  /** Makes one change; tests record instead. */
  make?: (change: Change, deps: MakeDeps) => Promise<void>;
  /**
   * The owner keys on factory origin/main and the dashboard origin they sign
   * on, read only to check a passkey yes (`--owner-passkey`); throws why they
   * cannot be read.
   */
  ownerPasskeys?: () => Promise<OwnerPasskeys>;
  /**
   * The dashboard's setup page for this repository (`setupPageUrl`), or why
   * there is none to link (no tailnet origin, or a dashboard that does not
   * serve this repository): read only for a passkey-only step.
   */
  setupPage?: (repo: string | undefined) => Promise<SetupPageLink>;
}

/** The setup page's address, or why the dashboard has none for this repository. */
export type SetupPageLink = { url: string } | { problem: string };

/** What a passkey yes is checked against. */
export interface OwnerPasskeys {
  keys: readonly OwnerKey[];
  /** The dashboard's configured tailnet HTTPS origin. */
  origin: string;
}

export interface SetupOptions {
  dryRun: boolean;
  yes: boolean;
  /** Run this one step. */
  only?: string;
  /** Print every step's detection, questions and changes as JSON; change nothing. */
  planJson: boolean;
  /** From the answers file and the command line. */
  answers: Answers;
  /** Where `answers` came from, to name it when one is missing. */
  answersFile?: string;
  /** Owner approvals the lead records in this run (`--approve <step>=<digest>`). */
  approvals?: readonly GivenApproval[];
  /** The owner's words for those approvals (`--owner-words`). */
  ownerWords?: string;
  /**
   * The owner's passkey yes to the one `--approve` step's plan, from the
   * dashboard (`--owner-passkey`), in place of words; the run checks it and
   * records it whoever started the run.
   */
  ownerPasskey?: SetupPasskeyProof;
  /** A single dashboard step. Validate its draft before exposing it to detection. */
  draft?: Answers;
}

export { STALE_PLAN } from './approval.ts';

/** A run that stops: its message is printed and it exits with `code`. */
export class SetupStop extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

const indent = (lines: readonly string[], by = '  ') =>
  lines.map((line) => by + line);

function readContext(
  deps: EngineDeps,
  phase: string,
  answers?: Answers,
  checking = false,
): SetupContext {
  return {
    home: deps.home,
    userHome: deps.userHome,
    uid: deps.uid,
    env: deps.env,
    ...(answers ? { answers } : {}),
    ...(checking ? { checking } : {}),
    run: readOnlyRunner(deps.run, phase),
    perform: async (change) => {
      throw new Error(
        `setup: ${phase} changes nothing: refused the ${change.kind} change "${change.summary}"`,
      );
    },
  };
}

/** Why an answer is refused for a question, or undefined. */
export function refusal(
  question: Question,
  value: AnswerValue,
): string | undefined {
  switch (question.kind) {
    case 'choice': {
      const values = (question.options ?? []).map((option) => option.value);
      if (typeof value !== 'string' || !values.includes(value))
        return `the answer is one of ${values.join(', ')}`;
      break;
    }
    case 'text':
      if (typeof value !== 'string' || value.trim() === '')
        return 'the answer is a line of text';
      break;
    case 'boolean':
      if (typeof value !== 'boolean') return 'the answer is true or false';
      break;
    case 'list':
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === 'string' && item.trim() !== '')
      )
        return 'the answer is a list of names';
      break;
  }
  return question.validate?.(value);
}

/** An answer as a person typed it, in the question's kind; undefined when it reads as nothing. */
export function parseTyped(
  question: Question,
  typed: string,
): AnswerValue | undefined {
  const text = typed.trim();
  if (text === '') return question.suggestion;
  switch (question.kind) {
    case 'choice': {
      const options = question.options ?? [];
      const index = /^\d+$/.test(text) ? Number(text) - 1 : -1;
      return options[index]?.value ?? text;
    }
    case 'boolean':
      if (/^y(es)?$/i.test(text)) return true;
      if (/^no?$/i.test(text)) return false;
      return text;
    case 'list':
      return text
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    case 'text':
      return question.secret ? typed : text;
  }
}

const shown = (value: AnswerValue | undefined) =>
  value === undefined ? '' : JSON.stringify(value);

interface Settled {
  questions: Question[];
  open: Question[];
  /** How many questions a person answered while settling. */
  asked: number;
}

/**
 * Answer what a step asks: from the answers file and the command line first,
 * then the setup state, then a person. Each answer is saved to the state as it
 * is given (a secret's never), so a run stopped half way asks it no more.
 */
class Answering {
  readonly answers: Record<string, AnswerValue>;
  /** Kept in memory only, for this run. */
  readonly secrets: Record<string, AnswerValue> = {};
  readonly secretIds = new Set<string>();
  /** Approvals (`remember: false`) a person answered in this run. */
  private readonly givenNow = new Set<string>();

  private readonly deps: EngineDeps;
  private readonly options: SetupOptions;
  private readonly state: SetupState;
  /** Writes the setup state, except in a run that changes nothing. */
  readonly save: () => void;

  constructor(
    deps: EngineDeps,
    options: SetupOptions,
    state: SetupState,
    save: () => void,
  ) {
    this.deps = deps;
    this.options = options;
    this.state = state;
    this.save = save;
    this.answers = {
      ...(state.installationJobs !== undefined
        ? { jobs: state.installationJobs }
        : {}),
      ...state.answers,
      ...options.answers,
    };
  }

  all(): Answers {
    return { ...this.answers, ...this.secrets };
  }

  private fromCommandLine(id: string) {
    return (
      Object.hasOwn(this.options.answers, id) ||
      (this.options.draft !== undefined &&
        Object.hasOwn(this.options.draft, id))
    );
  }

  async withDraft(
    step: SetupStep,
    detected: Detected,
    draft: Answers,
    detect: () => Promise<Detected>,
  ) {
    const pending = new Set(Object.keys(draft));
    // A choice can reveal further questions. Never give an unknown or
    // secret field to a probe, even for the first detection.
    while (pending.size) {
      const before = pending.size;
      // Validators close over the answers used to build each question.
      // Rebuild the list after every edit, including edits that hide a field.
      for (;;) {
        const q = step
          .questions(detected, this.all())
          .find(
            (question) =>
              pending.has(question.id) &&
              question.id !== 'repo' &&
              !question.secret,
          );
        if (!q) break;
        const value = draft[q.id]!;
        const problem = refusal(q, value);
        if (problem)
          throw new SetupStop(
            `setup: question ${q.id}: invalid answer`,
            this.options.ownerPasskey ? STALE_PLAN : 2,
          );
        this.answers[q.id] = value;
        pending.delete(q.id);
      }
      if (pending.size === before)
        throw new SetupStop(
          'setup: unknown or secret question for this step',
          this.options.ownerPasskey ? STALE_PLAN : 2,
        );
      detected = await detect();
    }
    return detected;
  }

  async settle(
    step: SetupStep,
    detected: Detected,
    ask: boolean,
  ): Promise<Settled> {
    const asked = new Set<string>();
    for (let round = 0; round < 64; round++) {
      const questions = step.questions(detected, this.all());
      const open: Question[] = [];
      for (const question of questions) {
        if (question.secret) {
          this.secretIds.add(question.id);
          if (this.fromCommandLine(question.id))
            throw new SetupStop(
              `setup: question ${question.id} (${step.id}) is a secret, which is never read from an answers file; leave it out and answer it at the prompt`,
              2,
            );
          if (Object.hasOwn(this.answers, question.id)) {
            // A state written before the question was marked secret.
            delete this.answers[question.id];
            delete this.state.answers[question.id];
            this.save();
          }
        }
        if (
          question.remember === false &&
          !this.fromCommandLine(question.id) &&
          !this.givenNow.has(question.id) &&
          Object.hasOwn(this.answers, question.id)
        ) {
          // An approval is never carried from an earlier run's state.
          delete this.answers[question.id];
          if (Object.hasOwn(this.state.answers, question.id)) {
            delete this.state.answers[question.id];
            this.save();
          }
        }
        const store = question.secret ? this.secrets : this.answers;
        if (Object.hasOwn(store, question.id)) {
          const problem = refusal(question, store[question.id]!);
          if (!problem) continue;
          if (this.fromCommandLine(question.id))
            throw new SetupStop(
              `setup: question ${question.id} (${step.id}): ${problem}, not ${shown(store[question.id])}`,
              2,
            );
          // A kept answer the step no longer takes is asked again.
          delete store[question.id];
          delete this.state.answers[question.id];
        }
        open.push(question);
      }
      if (open.length === 0 || !ask)
        return { questions, open, asked: asked.size };
      const question = open[0]!;
      if (!this.deps.io.interactive) {
        const where = this.options.answersFile
          ? ` in ${this.options.answersFile}`
          : '';
        throw new SetupStop(
          question.secret
            ? `setup: question ${question.id} (${step.id}) is a secret and needs a person at the prompt: ${question.prompt}`
            : `setup: question ${question.id} (${step.id}) has no answer${where}: ${question.prompt}`,
          2,
        );
      }
      if (asked.has(question.id))
        throw new Error(
          `setup: step ${step.id} asks ${question.id} again after it was answered`,
        );
      asked.add(question.id);
      const value = await this.askUntilValid(step, question);
      if (question.secret) this.secrets[question.id] = value;
      else if (question.remember === false) {
        this.answers[question.id] = value;
        this.givenNow.add(question.id);
      } else {
        this.answers[question.id] = value;
        this.state.answers[question.id] = value;
        if (question.id === 'jobs') delete this.state.installationJobs;
        this.save();
      }
    }
    throw new Error(`setup: step ${step.id}'s questions do not settle`);
  }

  private async askUntilValid(step: SetupStep, question: Question) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const value = parseTyped(question, await this.deps.io.ask(question));
      const problem =
        value === undefined ? 'an answer is needed' : refusal(question, value);
      if (!problem) return value!;
      this.deps.io.err(`  ${problem}`);
    }
    throw new SetupStop(
      `setup: question ${question.id} (${step.id}) got no answer it takes`,
      2,
    );
  }
}

function detectionLines(detected: Detected) {
  return detected.lines.length ? detected.lines : ['(nothing to report)'];
}

async function showDetection(io: SetupIo, step: string, detected: Detected) {
  const detectedLines = detectionLines(detected);
  if (!io.showDetails) {
    io.out('  detected:');
    for (const line of indent(detectedLines, '    ')) io.out(line);
    return;
  }
  const lines: string[] = [];
  for (const line of detectedLines) {
    if (/^\s*warning:/i.test(line)) io.out('  ' + line);
    else lines.push(line);
  }
  const command =
    step === 'first-work'
      ? lines.find((line) => line.trimStart().startsWith('gh issue create '))
      : undefined;
  const visible = command ? [...lines.slice(0, 2), command] : lines.slice(0, 2);
  const rest = lines.filter((line) => !visible.includes(line));

  for (const line of visible) io.out('  ✓ ' + line.trimStart());

  if (
    rest.length &&
    (await io.showDetails(
      command ? 'Show the issue template?' : 'Show all detection details?',
    ))
  )
    for (const line of indent(rest, '    ')) io.out(line);
}

async function finishSetup(
  deps: EngineDeps,
  result: NonNullable<Check['result']>,
  repo?: string,
) {
  const { commandNames, installationName } = await import('../installation.ts');
  const { cli, task } = commandNames(installationName(deps.env));
  const { out } = deps.io;
  out('Setup complete');
  out('  Lead: ' + (result.lead ?? 'none seated'));
  if (result.dashboard) {
    try {
      const { loadConfig, ownerDashboardUrl } =
        await import('../dashboard/src/config.ts');
      const { port } = loadConfig(deps.env, deps.userHome);
      const url = ownerDashboardUrl(
        { ...deps.env, FACTORY_INSTALLATION_HOME: deps.home },
        deps.userHome,
        repo,
      );
      if (url) out('  Dashboard: ' + url);
      else out(`  Dashboard: http://127.0.0.1:${port}/`);
    } catch {
      out(`  Dashboard: check the address with ${cli} installations`);
    }
  } else out('  Dashboard: not installed');
  out(`  Commands: ${cli}, ${task}`);
  out('  Task runner: ' + result.runner);
  if (result.runner === 'dry')
    out(`  Next: run ${cli} setup --only verify to enable paid sessions.`);
  else if (result.needsWork)
    out('  Next: file the first task with the gh issue create command above.');
  else out(`  Next: run ${cli} status to follow the work.`);
}

function previewLines(changes: readonly Change[], userHome: string) {
  if (changes.length === 0) return ['changes: none'];
  return [
    `changes: ${changes.length}`,
    ...changes.flatMap((change, index) => {
      const { heading, detail } = previewChange(change, userHome);
      return [`  ${index + 1}. ${heading}`, ...indent(detail, '     ')];
    }),
  ];
}

function questionLines(open: readonly Question[]) {
  return open.map(
    (question) =>
      `question ${question.id}: ${question.prompt}` +
      (question.options
        ? ` [${question.options.map((option) => option.value).join(', ')}]`
        : '') +
      (question.suggestion !== undefined && !question.secret
        ? ` (suggested: ${shown(question.suggestion)}${question.reason ? `, ${question.reason}` : ''})`
        : ''),
  );
}

/** Each check's lines and a failure's fix on stdout; an error running one on stderr. */
function reportChecks(io: SetupIo, checks: readonly Check[], by: string) {
  for (const check of checks) {
    for (const line of check.lines) io.out(by + line);
    if (check.error) io.err(check.error);
    if (!check.ok)
      io.out(`${by}FAILED ${check.name}${check.fix ? `: ${check.fix}` : ''}`);
  }
}

/** A phase that threw, as the failed check it stands for. */
const thrown = (name: string, error: unknown): Check => ({
  name,
  ok: false,
  lines: [],
  error: `${name}: ${(error as Error).message}`,
});

function selectSteps(steps: readonly SetupStep[], only: string | undefined) {
  if (only === undefined) return steps;
  const step = steps.find((one) => one.id === only);
  if (!step)
    throw new SetupStop(
      `setup: no step ${only.slice(0, 40)}; the steps are ${steps.map((one) => one.id).join(', ')}`,
      2,
    );
  return [step];
}

/**
 * Make a step's planned changes. `perform` takes each planned change once, in
 * any order, and refuses anything else; the step must make every one.
 */
async function applyPlanned(
  deps: EngineDeps,
  step: SetupStep,
  planned: readonly Change[],
  answers?: Answers,
) {
  const left = new Map<string, number>();
  for (const change of planned) {
    const key = changeKey(change);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  const made: Change[] = [];
  const make = deps.make ?? makeChange;
  const context: SetupContext = {
    ...readContext(deps, `${step.id} apply`, answers),
    progress: (line) => deps.io.out(`    ${line}`),
    perform: async (change) => {
      const key = changeKey(change);
      const count = left.get(key) ?? 0;
      if (count === 0)
        throw new Error(
          `setup: step ${step.id} tried a change it did not plan: ${previewChange(change, deps.userHome).heading}`,
        );
      left.set(key, count - 1);
      // Made from the planned record, not the one passed back.
      await make(JSON.parse(key) as Change, {
        run: deps.run,
        userHome: deps.userHome,
        uid: deps.uid,
        env: deps.env,
        waitForPerson: deps.io.waitForPerson,
      });
      made.push(change);
    },
  };
  await step.apply(structuredClone([...planned]), context);
  if (made.length !== planned.length)
    throw new Error(
      `setup: step ${step.id} made ${made.length} of its ${planned.length} planned changes`,
    );
}

/** The version of the `--plan --json` output (`setup/plan.schema.json`). */
export const PLAN_JSON_VERSION = 1;

/** A step's approval as the plan reports it: null for a step that needs none. */
interface PlanApproval {
  reason: string;
  /** The plan's digest, or null while questions are open or nothing is to change. */
  digest: string | null;
  /** Whether this caller makes the changes only with the owner's recorded yes. */
  required: boolean;
  /**
   * Why only the owner's passkey yes (or their own shell) makes these
   * changes: a ruleset, a branch protection or a secret. Null when the
   * owner's recorded words may.
   */
  passkey: string | null;
}

function planApproval(
  step: SetupStep,
  changes: Change[] | null,
  caller: SetupCaller,
): PlanApproval | null {
  const passkey = planPasskeyReason(changes) ?? null;
  // A ruleset or a secret needs the owner's yes even from a step that
  // declares no approval.
  const reason =
    approvalReason(step, changes) ??
    (passkey === null ? undefined : 'changes GitHub repository settings');
  if (reason === undefined) return null;
  const digest = changes?.length ? planDigest(changes) : null;
  return {
    reason,
    digest,
    required: digest !== null && caller.kind !== 'owner',
    passkey,
  };
}

/** Where the owner applies a passkey-only step, as a phrase. */
async function setupPage(deps: EngineDeps, answers: Answers) {
  let link: SetupPageLink;
  try {
    link = (await deps.setupPage?.(
      typeof answers.repo === 'string' ? answers.repo : undefined,
    )) ?? { problem: NO_DASHBOARD_ORIGIN };
  } catch (error) {
    link = {
      problem: `the dashboard settings cannot be read: ${(error as Error).message}`,
    };
  }
  return 'url' in link
    ? `the dashboard's setup page, ${link.url}`
    : `the dashboard's setup page (${link.problem})`;
}

/**
 * Refuses a passkey-only plan from a session: the owner's words never apply
 * it, only the owner's passkey yes (recorded before this is reached) or their
 * own shell.
 */
function refusePasskeyOnly(
  deps: EngineDeps,
  options: SetupOptions,
  step: SetupStep,
  approval: PlanApproval,
  page: string,
) {
  if (deps.caller.kind === 'owner' || !approval.passkey) return;
  throw new SetupStop(
    `setup: step ${step.id} ${approval.passkey}, so from a session the owner's words do not make its changes: the owner applies them with their passkey on ${page}, or runs crewmill setup in their own shell${options.approvals?.some((given) => given.step === step.id) ? `; the --approve of ${step.id} was not recorded` : ''}`,
    2,
  );
}

function approvalLines(
  stepId: string,
  approval: PlanApproval | null,
  page: string,
) {
  if (!approval?.digest) return [];
  const from = !approval.required
    ? []
    : approval.passkey
      ? [
          `  it ${approval.passkey}, so from a session only the owner makes these changes, with their passkey on ${page}`,
        ]
      : [
          `  from a session it makes them only with the owner's yes to this preview: --approve ${stepId}=${approval.digest} --owner-words "<the owner's words>"`,
        ];
  return [
    `approval: this step ${approval.reason}; plan digest ${approval.digest}`,
    ...from,
  ];
}

function planJson(
  step: SetupStep,
  detected: Detected,
  settled: Settled,
  changes: Change[] | null,
  userHome: string,
  approval: PlanApproval | null,
) {
  return {
    id: step.id,
    title: step.title,
    detected,
    questions: settled.questions.map((question) => ({
      id: question.id,
      prompt: question.prompt,
      kind: question.kind,
      ...(question.options ? { options: question.options } : {}),
      ...(question.listChoices ? { listChoices: question.listChoices } : {}),
      ...(question.suggestion !== undefined && !question.secret
        ? { suggestion: question.suggestion }
        : {}),
      ...(question.reason ? { reason: question.reason } : {}),
      ...(question.secret ? { secret: true } : {}),
      ...(question.remember === false ? { remember: false } : {}),
      open: settled.open.includes(question),
    })),
    changes,
    previews: changes?.map((change) => previewChange(change, userHome)) ?? null,
    digest: changes?.length ? planDigest(changes) : null,
    approval,
  };
}

/**
 * The owner yes that lets this caller make an approval step's planned changes:
 * none for the owner's own shell; for the lead, the `--approve` of exactly this
 * plan, recorded in the setup state with its time and the owner's words before
 * any change is made; a refusal for any other session, and from any session
 * for a passkey-only plan, which only the owner's passkey yes applies (that
 * yes is recorded before this is reached, `recordPasskeyApproval`).
 */
function authorizeApproval(
  deps: EngineDeps,
  options: SetupOptions,
  state: SetupState,
  step: SetupStep,
  approval: PlanApproval,
  page: string,
  used: Set<string>,
  save: () => void,
): OwnerApproval | undefined {
  const { caller } = deps;
  const digest = approval.digest!;
  if (caller.kind === 'owner') return undefined;
  refusePasskeyOnly(deps, options, step, approval, page);
  if (caller.kind === 'session')
    throw new SetupStop(
      `setup: step ${step.id} ${approval.reason}, so only the owner's shell or the project's lead session makes its changes`,
      2,
    );
  const offered = options.approvals?.find((given) => given.step === step.id);
  if (!offered)
    throw new SetupStop(
      `setup: step ${step.id} ${approval.reason}, so from a session it needs the owner's yes: show the owner the preview above, then run again with --approve ${step.id}=${digest} --owner-words "<the owner's words>"`,
      2,
    );
  if (offered.digest !== digest)
    throw new SetupStop(
      `setup: step ${step.id} now plans ${digest}, not the ${offered.digest} the owner approved: show the owner the preview above and record their yes to it`,
      STALE_PLAN,
    );
  const record: OwnerApproval = {
    step: step.id,
    digest,
    words: options.ownerWords!,
    at: deps.io.now().toISOString(),
    by: caller.session,
  };
  state.approvals.push(record);
  used.add(step.id);
  save();
  return record;
}

/** Refuses approvals this run cannot record, before any step runs. */
function checkGivenApprovals(
  deps: EngineDeps,
  options: SetupOptions,
  steps: readonly SetupStep[],
) {
  const given = options.approvals ?? [];
  if (options.ownerPasskey) {
    // The passkey is the owner's own yes, so any caller may carry it; it
    // signs one step's plan, which is the one step this run runs.
    if (options.ownerWords !== undefined)
      throw new SetupStop(
        'setup: --owner-passkey and --owner-words are two answers to one question: give one',
        2,
      );
    const step = given.length === 1 ? given[0]!.step : undefined;
    if (!step || steps.length !== 1 || steps[0]!.id !== step)
      throw new SetupStop(
        'setup: --owner-passkey approves one step: give one --approve <step>=<digest> and --only <step>',
        2,
      );
    if (typeof options.answers.repo !== 'string')
      throw new SetupStop(
        'setup: --owner-passkey needs the project it signed: give its owner/repo',
        2,
      );
    return;
  }
  if (!given.length) return;
  if (deps.caller.kind === 'owner')
    throw new SetupStop(
      "setup: a run from the owner's shell needs no recorded approval: drop --approve and --owner-words",
      2,
    );
  if (deps.caller.kind === 'session')
    throw new SetupStop(
      "setup: only the project's lead session records the owner's approval",
      2,
    );
  if (options.ownerWords === undefined)
    throw new SetupStop('setup: --approve needs --owner-words', 2);
  for (const approval of given)
    if (!steps.some((step) => step.id === approval.step))
      throw new SetupStop(
        `setup: --approve names ${approval.step}, which this run does not run; the steps are ${steps.map((step) => step.id).join(', ')}`,
        2,
      );
}

/** A passkey yes the run checked: the step and plan it signed, and its record. */
interface CheckedPasskey {
  step: string;
  digest: string;
  record: ApprovalPasskey;
}

/**
 * Checks the owner's passkey yes before any step runs: made on the
 * dashboard's origin with a key registered on factory origin/main, over this
 * project, step and digest, not expired, and not used before. Whether the
 * digest is still the step's plan is checked when the step plans.
 */
async function checkOwnerPasskey(
  deps: EngineDeps,
  options: SetupOptions,
  state: SetupState,
): Promise<CheckedPasskey> {
  const proof = options.ownerPasskey!;
  const { step, digest } = options.approvals![0]!;
  const repository = String(options.answers.repo);
  if (state.approvals.some((one) => one.passkey?.nonce === proof.nonce))
    throw new SetupStop(
      'setup: this passkey yes was used already: ask the owner on the setup page again',
      2,
    );
  if (!deps.ownerPasskeys)
    throw new SetupStop('setup: this run cannot read the owner passkeys', 1);
  let owner: OwnerPasskeys;
  try {
    owner = await deps.ownerPasskeys();
  } catch (error) {
    throw new SetupStop(
      `setup: the owner passkey cannot be checked: ${(error as Error).message}`,
      1,
    );
  }
  const { approvalPasskey, checkSetupPasskey } =
    await import('./passkey-approval.ts');
  const checked = checkSetupPasskey({
    proof,
    repository,
    step,
    digest,
    keys: owner.keys,
    origin: owner.origin,
    now: deps.io.now(),
  });
  if (!checked.ok)
    throw new SetupStop(
      `setup: the owner passkey is refused: ${checked.reason}`,
      2,
    );
  return {
    step,
    digest,
    record: approvalPasskey(proof, checked.key, repository),
  };
}

/**
 * Holds the passkey's step to the plan the owner signed, before the run asks
 * to make it: true for that step, false for another.
 */
function holdsSignedPlan(
  step: SetupStep,
  changes: readonly Change[],
  passkey: CheckedPasskey,
  draftDigest?: string,
): boolean {
  if (step.id !== passkey.step) return false;
  const digest = draftDigest ?? (changes.length ? planDigest(changes) : null);
  if (digest !== passkey.digest)
    throw new SetupStop(
      `setup: step ${step.id} now plans ${digest ?? 'no changes'}, not the ${passkey.digest} the owner approved: reload the setup page and approve the new preview`,
      STALE_PLAN,
    );
  return true;
}

/**
 * Records the passkey yes in the setup state once the run goes ahead, just
 * before the changes: a run that stops first leaves the yes unused.
 */
function recordPasskeyApproval(
  deps: EngineDeps,
  state: SetupState,
  passkey: CheckedPasskey,
  answering: Answering,
): OwnerApproval {
  const record: OwnerApproval = {
    step: passkey.step,
    digest: passkey.digest,
    passkey: passkey.record,
    at: deps.io.now().toISOString(),
    by: `owner:${passkey.record.device}`,
  };
  state.approvals.push(record);
  answering.save();
  return record;
}

/**
 * Previews print every field of a change, so a change may never carry a
 * secret's value: a step stores one through the keychain, not a record.
 */
function refuseSecrets(
  step: SetupStep,
  changes: readonly Change[],
  answering: Answering,
) {
  // Every string of every change, keys too, and the escaped JSON a preview
  // of a body prints: a secret with a quote or a backslash is found in both.
  const texts: string[] = [JSON.stringify(changes)];
  const walk = (value: unknown) => {
    if (typeof value === 'string') texts.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object')
      for (const [key, item] of Object.entries(value)) {
        texts.push(key);
        walk(item);
      }
  };
  walk(changes);
  const leaked = Object.entries(answering.secrets).filter(([, value]) => {
    if (typeof value !== 'string' || value.length < 4) return false;
    const escaped = JSON.stringify(value).slice(1, -1);
    return texts.some((text) => text.includes(value) || text.includes(escaped));
  });
  if (leaked.length)
    throw new SetupStop(
      `setup: step ${step.id} planned a change that holds the secret answer to ${leaked.map(([id]) => id).join(', ')}; nothing was changed`,
      1,
    );
}

/** `crewmill setup`: the exit status. */
export async function runSetup(
  given: EngineDeps,
  options: SetupOptions,
): Promise<number> {
  const deps = printing(given);
  const { io } = deps;
  try {
    if (options.dryRun || options.planJson)
      return await setupRun(deps, options);
    // One run at a time per installation, or two would each overwrite the
    // other's answers in the setup state.
    const { LockBusyError, withAsyncLock } = await import('../lock.ts');
    (await realHomeGuard(deps.env))(deps.home);
    mkdirSync(deps.home, { recursive: true, mode: 0o700 });
    try {
      return await withAsyncLock(
        join(deps.home, SETUP_LOCK),
        () => setupRun(deps, options),
        { timeoutMs: 1_000 },
      );
    } catch (error) {
      if (error instanceof LockBusyError)
        throw new SetupStop(
          `setup: another crewmill setup is running on this installation (${join(deps.home, SETUP_LOCK)})`,
          1,
        );
      throw error;
    }
  } catch (error) {
    if (error instanceof SetupStop) {
      io.err(error.message);
      return error.code;
    }
    io.err((error as Error).message);
    return 1;
  }
}

/**
 * The engine's output, made printable. Detections, previews and checks hold
 * text from GitHub and the repository (file names, file contents, labels),
 * so a collaborator could otherwise put escape sequences in a preview that
 * hide or rewrite the lines a person confirms.
 */
/** A value with each of its strings printable, for display only. */
function shownValue(value: AnswerValue): AnswerValue {
  if (typeof value === 'string') return printable(value);
  if (Array.isArray(value)) return value.map(shownValue);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        printable(key),
        shownValue(item),
      ]),
    );
  return value;
}

/** A question as a person is shown it: every text it prints, printable. */
function shownQuestion(question: Question): Question {
  return {
    ...question,
    prompt: printable(question.prompt),
    ...(question.listChoices
      ? { listChoices: question.listChoices.map((value) => printable(value)) }
      : {}),
    ...(question.reason !== undefined
      ? { reason: printable(question.reason) }
      : {}),
    ...(question.options
      ? {
          options: question.options.map((option) => ({
            value: printable(option.value),
            label: printable(option.label),
          })),
        }
      : {}),
    ...(question.suggestion !== undefined
      ? { suggestion: shownValue(question.suggestion) }
      : {}),
  };
}

function printing(deps: EngineDeps): EngineDeps {
  const { io } = deps;
  const { showDetails } = io;
  return {
    ...deps,
    io: {
      ...io,
      out: (line) => io.out(printable(line)),
      err: (line) => io.err(printable(line)),
      // The person sees a printable copy; the engine parses what they type
      // against its own question, so the value taken is unchanged.
      ask: (question) => io.ask(shownQuestion(question)),
      ...(showDetails
        ? {
            showDetails: (message?: string) =>
              showDetails(
                message === undefined ? undefined : printable(message),
              ),
          }
        : {}),
      confirm: (text) => io.confirm(printable(text)),
      waitForPerson: (change) =>
        io.waitForPerson({
          ...change,
          summary: printable(change.summary),
          ...(change.url !== undefined ? { url: printable(change.url) } : {}),
          instructions: change.instructions.map(printable),
        }),
    },
  };
}

/** Held by a setup run that may change something. */
export const SETUP_LOCK = 'setup.lock';

/** Scope the whole resume snapshot before any step sees its first answers. */
function resumeScope(
  deps: EngineDeps,
  stored: Answers,
  pendingCheckout: string | undefined,
  requested?: AnswerValue,
) {
  if (requested !== undefined && !validRepo(requested))
    throw new SetupStop('setup: repo must be a GitHub owner/repository', 2);
  const checkout = resolveProductCheckout(deps);
  const installed = checkout && existsSync(checkout);
  // An unreadable checkout cannot vouch for a previously stored repository.
  // Before cloning, resume only at the same selected product path.
  const pending = installed ? undefined : (checkout ?? undefined);
  const repo =
    requested ?? (installed ? checkoutRepo(checkout).repo : undefined);
  const resume =
    repo === undefined
      ? pending === pendingCheckout
      : validRepo(repo) &&
        validRepo(stored.repo) &&
        repo.toLowerCase() === stored.repo.toLowerCase();
  if (!resume && stored.repo === undefined && Object.keys(stored).length)
    deps.io.err(
      'Saved setup answers were set aside because they name no repository. Run crewmill setup again for the selected repository.',
    );
  return { repo, resume, pending };
}

async function setupRun(
  deps: EngineDeps,
  options: SetupOptions,
): Promise<number> {
  const { io } = deps;
  const { loadSetupState, saveSetupState, setupStatePath } =
    await import('./state-file.ts');
  const steps = selectSteps(deps.steps, options.only);
  checkGivenApprovals(deps, options, steps);
  const draft = options.draft;
  if (
    draft &&
    (steps.length !== 1 ||
      !options.only ||
      !validRepo(options.answers.repo) ||
      (!options.planJson &&
        (!options.ownerPasskey || !options.yes || options.dryRun)))
  )
    throw new SetupStop(
      'setup: a dashboard draft needs a repository and one preview or signed apply',
      2,
    );
  const checkout = draft ? resolveProductCheckout(deps) : undefined;
  if (
    checkout &&
    existsSync(checkout) &&
    checkoutRepo(checkout).repo?.toLowerCase() !==
      String(options.answers.repo).toLowerCase()
  )
    throw new SetupStop(
      'setup: the checkout does not match the selected repository',
      STALE_PLAN,
    );
  const state = loadSetupState(deps.home);
  // Keep the original snapshot as well as the effective answers, since a
  // typed value can mask a concurrent change to the same saved field.
  const prior = draft ? canonicalJson(state) : undefined;
  const scope = resumeScope(
    deps,
    state.answers,
    state.pendingCheckout,
    options.answers.repo,
  );
  if (!scope.resume) {
    // Older states kept the installation's optional jobs in the snapshot.
    if (state.answers.jobs !== undefined)
      state.installationJobs = state.answers.jobs;
    state.answers = {};
    state.completed = [];
  }
  if (scope.pending) state.pendingCheckout = scope.pending;
  else delete state.pendingCheckout;
  const passkey = options.ownerPasskey
    ? await checkOwnerPasskey(deps, options, state)
    : undefined;
  const changesNothing = options.dryRun || options.planJson;
  const guard = await realHomeGuard(deps.env);
  // A stale signed run must not even persist cleanup of old answers.
  let maySave = !draft;
  const answering: Answering = new Answering(deps, options, state, () => {
    if (!maySave) return;
    if (validRepo(scope.repo) && !answering.secretIds.has('repo'))
      state.answers.repo = scope.repo;
    if (!changesNothing)
      saveSetupState(deps.home, state, answering.secretIds, io.now(), guard);
  });
  const resumed = state.completed.length || Object.keys(state.answers).length;
  if (!options.planJson) {
    if (options.dryRun)
      io.out('setup --dry-run: previews only, nothing is changed');
    if (resumed)
      io.out(
        `setup: resuming from ${setupStatePath(deps.home)} (${Object.keys(state.answers).length} answers kept${state.completed.length ? `, completed: ${state.completed.join(', ')}` : ''})`,
      );
  }
  const plans: ReturnType<typeof planJson>[] = [];
  /** The steps whose `--approve` this run used. */
  const usedApprovals = new Set<string>();
  const result: NonNullable<Check['result']> = {};
  for (const [index, step] of steps.entries()) {
    if (!options.planJson)
      io.out(
        `[${index + 1}/${steps.length}] ${step.id}` +
          (io.showDetails ? '' : ': ' + step.title),
      );
    const detect = () =>
      step.detect(
        readContext(
          deps,
          `${step.id} detect`,
          publicAnswers(answering),
          changesNothing || !!draft,
        ),
      );
    let detected = io.detecting ? await io.detecting(detect) : await detect();
    if (draft)
      detected = await answering.withDraft(step, detected, draft, detect);
    let settled = await answering.settle(
      step,
      detected,
      !changesNothing && !draft,
    );
    // A step detects with the answers it has (a path, a repository), so once
    // a person answers one of its questions it detects again before it plans.
    for (let round = 0; settled.asked > 0; round++) {
      if (round === 8)
        throw new Error(`setup: step ${step.id}'s questions do not settle`);
      detected = await detect();
      settled = await answering.settle(step, detected, !changesNothing);
    }
    const changes = settled.open.length
      ? null
      : step.plan(detected, answering.all());
    if (changes) refuseSecrets(step, changes, answering);
    const approval = planApproval(step, changes, deps.caller);
    let draftDigest: string | undefined;
    if (options.planJson || draft) {
      const preview = planJson(
        step,
        detected,
        settled,
        changes,
        deps.userHome,
        approval,
      );
      if (draft) {
        if (
          Object.keys(draft).some(
            (id) => !settled.questions.some((q) => q.id === id && !q.secret),
          )
        )
          throw new SetupStop(
            'setup: the questions changed, refresh the step',
            STALE_PLAN,
          );
        if (changes) {
          // Include inherited answers too: a concurrent edit can change what
          // is saved even when the list of changes is identical.
          draftDigest = createHash('sha256')
            .update(
              canonicalJson({
                purpose: 'setup-answers-v1',
                home: deps.home,
                checkout,
                prior,
                draft,
                answers: publicAnswers(answering),
                // The detection facts may contain probe-specific timestamps.
                // Sign the visible lines and the complete planned effects.
                preview: { ...preview, detected: { lines: detected.lines } },
              }),
            )
            .digest('hex')
            .slice(0, 16);
          preview.digest = draftDigest;
          if (approval) approval.digest = draftDigest;
        } else if (passkey)
          throw new SetupStop(
            'setup: refresh unanswered questions',
            STALE_PLAN,
          );
      }
      if (options.planJson) {
        plans.push(preview);
        continue;
      }
    }
    await showDetection(io, step.id, detected);
    if (!changes) {
      for (const line of indent(questionLines(settled.open))) io.out(line);
      io.out('  changes: waiting on the answers above');
      continue;
    }
    if (io.showDetails && changes.length) {
      for (const change of changes) io.out('  - ' + change.summary);
      if (await io.showDetails())
        for (const line of indent(previewLines(changes, deps.userHome)))
          io.out(line);
    } else if (!io.showDetails)
      for (const line of indent(previewLines(changes, deps.userHome)))
        io.out(line);
    const page =
      approval?.passkey && approval.required
        ? await setupPage(deps, publicAnswers(answering))
        : '';
    if (io.showDetails && approval?.digest) {
      io.out('  This step ' + approval.reason);
      if (approval.required) {
        if (approval.passkey)
          io.out(
            `  Only the owner can approve this with a passkey on ${page}.`,
          );
        else
          io.out(
            '  From a session, use --plan --json for the digest to approve.',
          );
      }
    } else
      for (const line of indent(approvalLines(step.id, approval, page)))
        io.out(line);
    const request =
      deps.inbox && approval?.digest && !options.dryRun
        ? {
            kind: 'setup' as const,
            key: step.id,
            digest: approval.digest,
            question: 'Apply ' + step.title + '?',
            blocks: [step.id],
            preview: [
              approval.reason,
              ...changes.map((change) => printable(change.summary)),
            ],
            command: 'crewmill setup --only ' + step.id,
          }
        : null;
    if (request && deps.caller.kind === 'lead' && approval?.required)
      await publish(deps, request, false);
    if (options.dryRun) continue;
    const signed = passkey
      ? holdsSignedPlan(step, changes, passkey, draftDigest)
      : false;
    if (signed) usedApprovals.add(step.id);
    let answerApproval: OwnerApproval | undefined;
    if (draft && signed && passkey) {
      maySave = true;
      if (!changes.length)
        answerApproval = recordPasskeyApproval(deps, state, passkey, answering);
    }
    if (changes.length > 0) {
      // Before asking for --yes or a confirmation, which would not help.
      if (!signed && approval)
        refusePasskeyOnly(deps, options, step, approval, page);
      if (!options.yes) {
        if (
          changes.some(
            (change) => change.kind === 'command' && change.requireYes,
          )
        )
          throw new SetupStop(
            `setup: step ${step.id} has install commands that run only with --yes: run them yourself or run again with --yes`,
            2,
          );
        if (!io.interactive)
          throw new SetupStop(
            options.answersFile
              ? `setup: step ${step.id} has changes to make: a run from an answers file makes them only with --yes`
              : `setup: step ${step.id} has changes to make: run again with --yes to make them, or in a terminal to confirm`,
            2,
          );
        if (
          !(await io.confirm(
            `Make ${changes.length === 1 ? 'this change' : 'these ' + changes.length + ' changes'}?`,
          ))
        )
          throw new SetupStop(`setup: stopped before ${step.id}'s changes`, 1);
      }
      const approved =
        signed && passkey
          ? recordPasskeyApproval(deps, state, passkey, answering)
          : approval
            ? authorizeApproval(
                deps,
                options,
                state,
                step,
                approval,
                page,
                usedApprovals,
                answering.save,
              )
            : undefined;
      try {
        await applyPlanned(deps, step, changes, publicAnswers(answering));
      } finally {
        // Used once, even when only some of its changes were made: what is
        // left is a new plan, for the owner to see again.
        if (approved) {
          approved.appliedAt = io.now().toISOString();
          answering.save();
        }
      }
      // The outcome holds once the step, detecting afresh, plans nothing more.
      const after = await step.detect(
        readContext(deps, `${step.id} detect`, publicAnswers(answering)),
      );
      const more = step.plan(after, answering.all());
      if (more.length)
        throw new SetupStop(
          `setup: step ${step.id} still plans ${more.length} changes after making them: ${more.map((change) => change.summary).join('; ')}`,
          1,
        );
    }
    const checks = await step.verify(
      readContext(deps, `${step.id} verify`, publicAnswers(answering)),
    );
    const failed = checks.filter((check) => !check.ok);
    // A successful event replay can reopen decisions after passkey compromise.
    // A remote session can still be running while its stop is pending.
    // Keep the whole notice, including subjects and other continuation lines.
    const reported =
      !io.showDetails || failed.length
        ? checks
        : checks.filter(
            (check) =>
              check.name === 'event log' ||
              check.name === 'remote sessions' ||
              check.error ||
              check.lines.some((line) => /warning:/i.test(line)),
          );
    reportChecks(io, reported, '  ');
    for (const check of checks) Object.assign(result, check.result);
    if (failed.length)
      throw new SetupStop(
        `setup: stopped at ${step.id}: ${failed.map((check) => check.name).join(', ')} failed; fix it and run crewmill setup again`,
        1,
      );
    if (request && changes.length) await publish(deps, request, true);
    io.out(io.showDetails ? '  ✓ Verified' : `  ${step.id}: done`);
    // An answers file can override a remembered list, including with [].
    // Commit that choice only when the jobs step has verified it.
    if (
      step.id === 'jobs' &&
      options.answers.jobs !== undefined &&
      !answering.secretIds.has('jobs')
    ) {
      state.answers.jobs = options.answers.jobs;
      delete state.installationJobs;
    }
    if (answerApproval) answerApproval.appliedAt = io.now().toISOString();
    if (draft) {
      for (const q of settled.questions) {
        if (q.remember === false) delete state.answers[q.id];
        if (q.remember !== false && !q.secret && Object.hasOwn(draft, q.id)) {
          state.answers[q.id] = draft[q.id]!;
          if (q.id === 'jobs') delete state.installationJobs;
        }
      }
    }
    if (!state.completed.includes(step.id)) state.completed.push(step.id);
    answering.save();
  }
  if (options.planJson) {
    // One line at a time, as every other output: JSON escapes the C0
    // controls itself, and `printing` writes the rest as `\u` escapes,
    // which are JSON too.
    for (const line of JSON.stringify(
      {
        version: PLAN_JSON_VERSION,
        caller: deps.caller.kind,
        steps: plans,
        answers: publicAnswers(answering),
      },
      null,
      2,
    ).split('\n'))
      io.out(line);
    return 0;
  }
  if (options.dryRun) return 0;
  for (const given of options.approvals ?? [])
    if (!usedApprovals.has(given.step))
      io.err(
        `setup: the approval of ${given.step} plan ${given.digest} was not used: no change of this run needed it`,
      );
  if (io.showDetails && !options.only && result.runner) {
    if (publicAnswers(answering).firstWork === 'goal') result.needsWork = false;
    const repo = publicAnswers(answering).repo;
    await finishSetup(
      deps,
      result,
      typeof repo === 'string' ? repo : undefined,
    );
  } else io.out('setup: every step is done');
  return 0;
}

/** The answers given so far, without any secret's. */
function publicAnswers(answering: Answering) {
  return Object.fromEntries(
    Object.entries(answering.answers).filter(
      ([id]) => !answering.secretIds.has(id),
    ),
  );
}

async function publish(
  deps: EngineDeps,
  request: Parameters<typeof import('../inbox.ts').publishOwnerItem>[1],
  complete: boolean,
) {
  try {
    const { MAX_TEXT, secretIn } = await import('../schema.ts');
    const { factoryPaths } = await import('../log.ts');
    const { publishOwnerItem } = await import('../inbox.ts');
    publishOwnerItem(
      factoryPaths({
        ...deps.env,
        FACTORY_HOME: deps.env.FACTORY_HOME || deps.home,
      }),
      {
        ...request,
        preview: request.preview.map((line) =>
          secretIn(line) ? '[redacted]' : line.slice(0, MAX_TEXT),
        ),
      },
      complete,
    );
  } catch {
    deps.io.err('Warning: could not update the owner inbox for ' + request.key);
  }
}

/** Read non-secret stored answers for `crewmill doctor` without importing log.ts. */
function readDoctorAnswers(
  deps: EngineDeps,
  checkingOnly = false,
): Answers | undefined {
  const { home } = deps;
  if (!home) return undefined;
  try {
    const raw = JSON.parse(
      readFileSync(join(home, 'setup-state.json'), 'utf8'),
    ) as {
      version?: unknown;
      answers?: unknown;
      pendingCheckout?: unknown;
      installationJobs?: unknown;
    } | null;
    if (
      raw &&
      typeof raw === 'object' &&
      raw.version === 1 &&
      raw.answers &&
      typeof raw.answers === 'object' &&
      !Array.isArray(raw.answers) &&
      isAnswerValue(raw.answers) &&
      Object.keys(raw.answers).every((id) => QUESTION_ID.test(id))
    ) {
      // Scope only the stored snapshot. Adding installation jobs to it would
      // make an empty snapshot look like unscoped repository answers.
      const stored = raw.answers as Record<string, AnswerValue>;
      const answers = { ...stored };
      if (answers.jobs === undefined && isAnswerValue(raw.installationJobs))
        answers.jobs = raw.installationJobs;
      // Jobs are installation-wide. A shared queue or variable answer needs
      // a repository match before it can describe a different project home.
      const shared =
        answers.jobs === undefined ? undefined : { jobs: answers.jobs };
      const projectHome = deps.env.FACTORY_HOME;
      const routed = projectHome && resolve(projectHome) !== resolve(home);
      // A single project's read-only doctor can still diagnose the queue
      // selected before setup recorded repository names.
      if (
        checkingOnly &&
        !routed &&
        answers.repo === undefined &&
        raw.pendingCheckout === undefined
      )
        return answers;

      const scope = resumeScope(
        deps,
        stored,
        typeof raw.pendingCheckout === 'string'
          ? raw.pendingCheckout
          : undefined,
      );
      const beforeClone = scope.repo === undefined;
      if (
        routed &&
        (answers.repo === undefined ||
          (beforeClone && deps.env.FACTORY_INSTALLATION_HOME))
      )
        return shared;
      // Old onboarding snapshots had no product path. Read-only doctor
      // can still check their explicit repository until the clone exists.
      if (
        checkingOnly &&
        beforeClone &&
        raw.pendingCheckout === undefined &&
        validRepo(answers.repo)
      )
        return answers;
      if (!scope.resume) return shared;
      // Let the selected checkout supply its own spelling and provenance.
      if (scope.repo) delete answers.repo;
      return answers;
    }
  } catch {
    // Missing or unreadable setup state: doctor continues without stored answers.
  }
  return undefined;
}

/** A repair a doctor run found, with the gate that opens its writes. */
interface OfferedRepair {
  step: string;
  check: string;
  repair: NonNullable<Check['repair']>;
  gate: { active: boolean };
}

/**
 * A step's verify as doctor runs it: read-only, with a writer that works only
 * while `gate` is open for one approved repair.
 */
async function verifyForRepair(
  deps: EngineDeps,
  step: SetupStep,
  storedAnswers: Answers | undefined,
  gate: { active: boolean },
  automaticRepair = false,
): Promise<Check[]> {
  try {
    return await step.verify({
      ...readContext(deps, `${step.id} verify`, storedAnswers, true),
      automaticRepair,
      repairRunner: (command, args, options) => {
        if (!gate.active)
          throw new Error('doctor writes require a confirmed repair');
        return deps.run(command, args, {
          ...options,
          env: {
            ...deps.env,
            ...options?.env,
            FACTORY_HOME: deps.env.FACTORY_HOME || deps.home,
          },
        });
      },
    });
  } catch (error) {
    return [thrown(`${step.id} verify`, error)];
  }
}

/**
 * Apply one repair with its writes open, then record it in the event log
 * under `caller`. Throws why the repair or its record failed; a repair that
 * throws is not recorded.
 */
async function applyRepair(
  deps: EngineDeps,
  { step, check, repair, gate }: OfferedRepair,
  caller: string,
) {
  const { eventProblem, stamp } = await import('../schema.ts');
  const { appendLines, factoryPaths } = await import('../log.ts');
  const paths = factoryPaths({
    ...deps.env,
    FACTORY_HOME: deps.env.FACTORY_HOME || deps.home,
  });
  const event = {
    v: 1,
    ts: stamp(deps.io.now()),
    by: 'collector:doctor',
    op: 'note',
    subject: 'ref:doctor',
    note: 'Applied doctor repair',
    fields: { step, check, access: repair.access, caller },
  };
  const problem = eventProblem(event);
  if (problem) throw new Error(problem);
  gate.active = true;
  try {
    await repair.apply();
  } finally {
    gate.active = false;
  }
  try {
    appendLines(paths, [JSON.stringify(event)]);
  } catch (error) {
    // Not the repair's own lock: the change is made, so this is a failure.
    throw new Error(
      `the repair was applied, but its event log record failed: ${String(error)}`,
      { cause: error },
    );
  }
}

/** `crewmill doctor`: collect findings before offering any repairs. */
export async function runDoctorSteps(
  given: EngineDeps,
  { fix = false, dryRun = false } = {},
): Promise<number> {
  const repairs: OfferedRepair[] = [];
  const deps = printing(given);
  const { io } = deps;
  const storedAnswers = readDoctorAnswers(deps, !fix);
  const failed: string[] = [];
  for (const step of deps.steps) {
    const gate = { active: false };
    io.out(`${step.id}: ${step.title}`);
    // Detect and verify each run even when the other throws, so one broken
    // read hides no other finding.
    let runtimeFacts: unknown;
    const checks: Check[] = [];
    try {
      const detected = await step.detect(
        readContext(deps, `${step.id} detect`, storedAnswers, true),
      );
      if (step.id === 'runtime') runtimeFacts = detected.facts;
      io.out('  detected:');
      for (const line of indent(detectionLines(detected), '    ')) io.out(line);
    } catch (error) {
      checks.push(thrown(`${step.id} detect`, error));
    }
    if (
      fix &&
      !dryRun &&
      deps.caller.kind !== 'session' &&
      deps.inbox &&
      deps.home &&
      step.id === 'runtime'
    ) {
      const facts = runtimeFacts as import('./steps/runtime.ts').RuntimeFacts;
      for (const cli of facts?.clis ?? []) {
        if (
          cli.installed &&
          !cli.loggedIn &&
          !cli.detail.startsWith('not logged in')
        )
          continue;
        await publish(
          deps,
          {
            kind: 'signin',
            key: cli.cli,
            question: 'Sign in to ' + cli.cli + '?',
            preview: [cli.detail],
            blocks: [cli.cli],
            command:
              (cli.detail.match(/`([^`]+)`/)?.[1] ?? cli.cli) +
              ' && crewmill doctor --fix',
          },
          !cli.installed || cli.loggedIn,
        );
      }
    }
    checks.push(...(await verifyForRepair(deps, step, storedAnswers, gate)));
    io.out('  verify:');
    reportChecks(io, checks, '    ');
    if (fix || dryRun) {
      for (const check of checks) {
        if (check.ok || !check.repair) continue;
        const repair = check.repair;
        io.out(
          `    repair [${repair.access}] ${check.name}: ${repair.preview}`,
        );
        repairs.push({ step: step.id, check: check.name, repair, gate });
      }
    }
    const bad = checks.filter((check) => !check.ok).map((check) => check.name);
    io.out(`  ${step.id}: ${bad.length ? `FAILED (${bad.join(', ')})` : 'ok'}`);
    if (bad.length) failed.push(step.id);
  }
  io.out(
    failed.length
      ? `doctor: FAILED in ${failed.join(', ')}`
      : `doctor: ok (${deps.steps.length} ${deps.steps.length === 1 ? 'step' : 'steps'})`,
  );
  if (!fix || dryRun || !repairs.length) return failed.length ? 1 : 0;
  if (!io.interactive || !deps.home) {
    io.err('doctor: repair requires a terminal and installation home');
    return 1;
  }
  const { LockBusyError, withAsyncLock } = await import('../lock.ts');
  try {
    (await realHomeGuard(deps.env))(deps.home);
    return await withAsyncLock(join(deps.home, SETUP_LOCK), applyRepairs, {
      timeoutMs: 1_000,
    });
  } catch (error) {
    io.err(
      error instanceof LockBusyError
        ? 'doctor: another setup or repair is running'
        : String(error),
    );
    return 1;
  }

  async function applyRepairs() {
    let applied = false;
    let errorSeen = false;
    for (const { step, check, repair, gate } of repairs) {
      const allowed =
        (deps.caller.kind === 'owner' && repair.access === 'owner-only') ||
        (repair.access === 'lead-safe' &&
          (deps.caller.kind === 'lead' || deps.caller.kind === 'owner'));
      if (!allowed) {
        io.err(
          `${check}: ${repair.access} repair refused for ${deps.caller.kind}`,
        );
        errorSeen = true;
        continue;
      }
      try {
        if (!(await io.confirm(`Apply ${step}/${check}: ${repair.preview}?`)))
          continue;
      } catch (error) {
        io.err(`${check}: confirmation failed: ${String(error)}`);
        errorSeen = true;
        break;
      }
      try {
        await applyRepair(
          deps,
          { step, check, repair, gate },
          deps.caller.kind,
        );
        applied = true;
        io.out(`${check}: repaired`);
      } catch (error) {
        io.err(`${check}: repair or event logging failed: ${String(error)}`);
        errorSeen = true;
      }
    }
    const result = applied ? await runDoctorSteps(given) : 1;
    return errorSeen ? 1 : result;
  }
}

/** What the watch job's pass did with one lead-safe repair. */
export interface AutoRepair {
  step: string;
  check: string;
  preview: string;
  /**
   * `would`: a dry pass found it; `applied` and `failed`: a pass that was on;
   * `deferred`: a lock the repair takes (another job's) was held, so it did
   * not run and is not a failure.
   */
  outcome: 'would' | 'applied' | 'failed' | 'deferred';
  error?: string;
}

export interface AutoRepairReport {
  repairs: AutoRepair[];
  /** Checks whose own code could not run, as `step/check: error`. */
  unchecked: string[];
  /** Owner-only repairs found: never run by the pass, left for the owner. */
  ownerOnly: AutoRepair[];
  /** Another setup or repair held the setup lock, so nothing was applied. */
  busy?: true;
}

/**
 * The watch job's repair pass (`crewmill doctor --auto`, auto-repairs.ts):
 * verify each step as `crewmill doctor` does, then, with `on`, apply every
 * lead-safe repair through the same writer gate and event record as an
 * approved `crewmill doctor --fix`, recorded with caller `watch` (or `lead`
 * when the seated lead runs it). A dry pass
 * only reports what it would repair. No person confirms, so an owner-only
 * repair is never applied, and a session other than the seated lead is
 * refused before any check runs.
 */
export async function runAutoRepairs(
  deps: EngineDeps,
  mode: 'dry' | 'on',
): Promise<AutoRepairReport> {
  if (deps.caller.kind === 'session')
    throw new Error(
      'doctor: the automatic repair pass is for the watch job or the lead',
    );
  const storedAnswers = readDoctorAnswers(deps);
  const offered: OfferedRepair[] = [];
  const report: AutoRepairReport = {
    repairs: [],
    unchecked: [],
    ownerOnly: [],
  };
  const entry = (
    item: OfferedRepair,
    outcome: AutoRepair['outcome'],
    error?: unknown,
  ): AutoRepair => ({
    step: item.step,
    check: item.check,
    preview: item.repair.preview,
    outcome,
    ...(error === undefined ? {} : { error: String(error) }),
  });
  for (const step of deps.steps) {
    const gate = { active: false };
    for (const check of await verifyForRepair(
      deps,
      step,
      storedAnswers,
      gate,
      true,
    )) {
      if (check.error)
        report.unchecked.push(`${step.id}/${check.name}: ${check.error}`);
      if (check.ok || !check.repair) continue;
      const item = {
        step: step.id,
        check: check.name,
        repair: check.repair,
        gate,
      };
      if (check.repair.access === 'lead-safe') offered.push(item);
      else report.ownerOnly.push(entry(item, 'would'));
    }
  }
  if (mode === 'dry' || !offered.length) {
    report.repairs = offered.map((item) => entry(item, 'would'));
    return report;
  }
  if (!deps.home)
    throw new Error('doctor: repair requires an installation home');
  const { LockBusyError, withAsyncLock } = await import('../lock.ts');
  (await realHomeGuard(deps.env))(deps.home);
  try {
    await withAsyncLock(
      join(deps.home, SETUP_LOCK),
      async () => {
        for (const item of offered) {
          try {
            await applyRepair(
              deps,
              item,
              deps.caller.kind === 'lead' ? 'lead' : 'watch',
            );
            report.repairs.push(entry(item, 'applied'));
          } catch (error) {
            report.repairs.push(
              entry(
                item,
                error instanceof LockBusyError ? 'deferred' : 'failed',
                error,
              ),
            );
          }
        }
      },
      { timeoutMs: 1_000 },
    );
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    report.busy = true;
  }
  return report;
}

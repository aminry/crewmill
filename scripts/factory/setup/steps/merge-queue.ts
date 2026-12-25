// The `merge-queue` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 8, "Choosing an engine" and "Setting an engine up"). It reads
// the engine the project file names and whether its queue is on, the last 14
// days of landings and their CI minutes, and whether GitHub's merge queue is
// available to the repository; it asks for the engine with a suggestion and
// its reason, and sets the engine up:
//
// - `none`: nothing to set up; verify checks the ruleset (the required
//   checks, the merge method alone and no merge queue rule).
// - `github`: a pull request that adds `merge_group` to every workflow whose
//   check a landing needs and names the engine in the project file; once it
//   has landed, the merge queue rule in the default branch ruleset, then a
//   test pull request that lands a file nothing reads through the queue,
//   which the merge job recognizes and leaves there (merge-queue/setup-test.ts).
// - `mergify`: the app's installation as a manual change, a pull request with
//   a starter `.mergify.yml` and the engine in the project file, and, once it
//   has landed and Mergify has reported its checks on a pull request, the
//   queue variable.
//
// Switching away from a queue that is on freezes the factory's admission
// (unless something else already froze it, which stays), waits for the queue
// to empty, turns the queue off and unfreezes, all inside one apply; the
// merge job then lands directly until the new engine is set up.
// Every change goes through a pull request or the API as a previewed record,
// and a run plans nothing once the step's outcome is in place.
import { fileURLToPath } from 'node:url';
import { DEFAULT_GITHUB_QUEUE_PREFIX } from '../../project-defaults.ts';
import type { LandingQueue } from '../../project-types.ts';
import { createGitHubEngine } from '../../merge-queue/github.ts';
import { checkProjectText, PROJECT_FILE_PATH } from '../github-read.ts';
import type {
  Answers,
  Change,
  Check,
  Detected,
  Question,
  SetupContext,
  SetupStep,
} from '../step.ts';
import {
  ACTIVITY_DAYS,
  count,
  mergeQueueRule,
  starterMergifyConfig,
  TEST_MARKER_PATH,
  testMarker,
  type EngineKind,
} from './merge-queue-edits.ts';

import {
  checksOutcome,
  DAY_MS,
  engineBranch,
  inspectMergeQueue,
  isEngine,
  MERGIFY_APP_URL,
  MERGIFY_CONFIG_PATHS,
  queueSettings,
  readCheckRuns,
  readClosedPulls,
  readOpenPulls,
  readQueueSize,
  testBranch,
  ENGINE_PULL_TITLE,
  TEST_PULL_TITLE,
  type MergeQueueFacts,
  type MergeQueueStepOptions,
} from './merge-queue-read.ts';

const ENGINE_LABELS: Record<EngineKind, string> = {
  none: 'no merge queue: the merge job merges each head itself once it contains the base',
  github: "GitHub's merge queue: no outside app or account",
  mergify: 'Mergify: an outside app, with batching, priorities and partitions',
};

/** The script that admits the test pull request (merge-queue-admit.ts). */
export const ADMIT_SCRIPT = fileURLToPath(
  new URL('./merge-queue-admit.ts', import.meta.url),
);

/** An engine's queue, as a sentence names it. */
const queueName = (engine: EngineKind) =>
  engine === 'github' ? "GitHub's merge queue" : "Mergify's queue";

const engineName = (engine: EngineKind) =>
  engine === 'none'
    ? 'no queue'
    : engine === 'github'
      ? "GitHub's merge queue"
      : 'Mergify';

/** The engines a repository is offered: never GitHub's queue where it is not available. */
export function offeredEngines(facts: MergeQueueFacts): EngineKind[] {
  return facts.github.state === 'no'
    ? ['none', 'mergify']
    : ['none', 'github', 'mergify'];
}

function questionsFor(facts: MergeQueueFacts): Question[] {
  if (facts.error) return [];
  const offered = offeredEngines(facts);
  return [
    {
      id: 'mergeQueue',
      prompt: 'How do approved pull requests land?',
      kind: 'choice',
      options: offered.map((value) => ({
        value,
        label:
          value === 'github' && facts.github.state === 'unknown'
            ? `${ENGINE_LABELS.github} (if the organization's plan has it)`
            : ENGINE_LABELS[value],
      })),
      suggestion: offered.includes(facts.suggestion.engine)
        ? facts.suggestion.engine
        : 'none',
      reason: facts.suggestion.reason,
    },
  ];
}

function detectionLines(facts: MergeQueueFacts): string[] {
  if (!facts.repository || !facts.project || !facts.queue)
    return [`merge queue: ${facts.error}`];
  const lines: string[] = [];
  const { queue } = facts;
  lines.push(
    `engine in use: ${queue.engine.engine}${queue.explicit ? '' : ' (from a deprecated mergeQueue block)'}, ${queue.mode === 'unreadable' ? `queue unreadable (${queue.modeError})` : `queue ${queue.mode}`}${queue.freeze?.on ? ', frozen' : ''}${queue.mode === 'on' ? `, ${queue.queued === null ? `queue size unreadable (${queue.queueError})` : `${queue.queued} queued`}` : ''}`,
  );
  lines.push(
    facts.activity
      ? `last ${ACTIVITY_DAYS} days: ${count(facts.activity.landings, 'landing')}, ${facts.activity.medianMinutes === null ? 'no CI read on their heads' : `median ${Math.round(facts.activity.medianMinutes * 10) / 10} minutes of CI over ${count(facts.activity.sampled, 'head')}`}`
      : `last ${ACTIVITY_DAYS} days: unreadable (${facts.activityError})`,
  );
  lines.push(
    `GitHub's merge queue: ${facts.github.state === 'yes' ? 'available' : facts.github.state === 'no' ? 'not available' : 'availability unknown'} (${facts.github.reason})`,
  );
  lines.push(
    `suggested: ${facts.suggestion.engine} (${facts.suggestion.reason})`,
  );
  if (facts.rules.error) lines.push(`rules: ${facts.rules.error}`);
  else
    lines.push(
      `rules on ${facts.repository.defaultBranch}: ${facts.rules.mergeQueue ? 'merge queue rule' : 'no merge queue rule'}, merge methods ${facts.rules.mergeMethods.join(', ') || 'any'}, required checks ${facts.rules.requiredChecks.join(', ') || 'none'}`,
    );
  if (facts.workflows.external.length)
    lines.push(
      `checks not from GitHub Actions: ${facts.workflows.external.join(', ')} (GitHub's merge queue needs them to report on its merge groups too)`,
    );
  if (facts.enginePull)
    lines.push(
      `merge queue pull request: #${facts.enginePull.number} open (${facts.enginePull.url})`,
    );
  if (facts.testPull)
    lines.push(
      `test pull request: #${facts.testPull.number} ${facts.testPull.status === 'absent' ? 'not in the queue' : facts.testPull.status}, checks ${facts.testPull.checks} (${facts.testPull.url})`,
    );
  if (facts.proof) lines.push(`GitHub's queue landed #${facts.proof.number}`);
  return lines;
}

/** What apply waits for before a change, by the change's place in the plan. */
type Wait =
  | {
      kind: 'drain';
      repo: string;
      base: string;
      queue: LandingQueue;
      timeoutMs: number;
    }
  | {
      kind: 'checks';
      repo: string;
      base: string;
      branch: string;
      checks: string[];
      timeoutMs: number;
    }
  | {
      kind: 'landed';
      repo: string;
      base: string;
      branch: string;
      timeoutMs: number;
    };

interface Script {
  /** Waits by the index of the change they come before (the plan's length: after the last). */
  waits: Map<number, Wait>;
  /** A freeze this plan sets (`after`) and the change that lifts it (`undo`), made even when a wait gives up. */
  release: { after: number; undo: number }[];
}

function variableChange(
  repo: string,
  name: string,
  exists: boolean,
  value: string,
  summary: string,
): Change {
  return exists
    ? {
        kind: 'github',
        summary,
        method: 'PATCH',
        path: `repos/${repo}/actions/variables/${name}`,
        body: { name, value },
      }
    : {
        kind: 'github',
        summary,
        method: 'POST',
        path: `repos/${repo}/actions/variables`,
        body: { name, value },
      };
}

const deleteVariable = (
  repo: string,
  name: string,
  summary: string,
): Change => ({
  kind: 'github',
  summary,
  method: 'DELETE',
  path: `repos/${repo}/actions/variables/${name}`,
});

export interface EngineFile {
  path: string;
  content: string;
  message: string;
  summary: string;
  /** The file on the base, which a new branch starts with; null for a new file. */
  base: { sha: string; content: string } | null;
}

/** The files the chosen engine needs on the base, as the engine pull request writes them. */
export function engineFiles(
  facts: MergeQueueFacts,
  engine: EngineKind,
): { files: EngineFile[]; error: string | null } {
  const project = facts.project!;
  const { repo, defaultBranch: base } = facts.repository!;
  const files: EngineFile[] = [];
  if (facts.queue!.engine.engine !== engine) {
    const edit = project.edits[engine];
    if ('error' in edit)
      return { files: [], error: `${PROJECT_FILE_PATH}: ${edit.error}` };
    const checked = checkProjectText(edit.text, repo, base, 'ignore');
    if (checked.error !== null)
      return {
        files: [],
        error: `${PROJECT_FILE_PATH} with landing.queue ${engine} does not load: ${checked.error}`,
      };
    files.push({
      path: PROJECT_FILE_PATH,
      content: edit.text,
      message: `Land pull requests with ${engineName(engine)}`,
      summary: `name the ${engine} engine in landing.queue`,
      base: { sha: project.sha, content: project.text },
    });
  }
  if (engine === 'github') {
    if (facts.workflows.error)
      return { files: [], error: facts.workflows.error };
    if (!facts.workflows.list.length)
      return {
        files: [],
        error:
          'no workflow reports the checks a landing needs, so none would run on the merge queue',
      };
    for (const workflow of facts.workflows.list) {
      if (workflow.hasMergeGroup) continue;
      if (!workflow.edited)
        return {
          files: [],
          error: `${workflow.path}: ${workflow.error ?? 'cannot be edited'}; add merge_group to its on: by hand`,
        };
      files.push({
        path: workflow.path,
        content: workflow.edited.text,
        message: `Run ${workflow.path.replace(/^.*\//, '')} on the merge queue`,
        summary: `add the merge_group trigger to ${workflow.path}`,
        base: { sha: workflow.edited.sha, content: workflow.edited.before },
      });
    }
  }
  if (engine === 'mergify' && !facts.mergify.config) {
    const settings = mergifySettings(facts);
    files.push({
      path: MERGIFY_CONFIG_PATHS[0],
      content: starterMergifyConfig({
        base,
        checks: project.queueChecks,
        holdLabel: project.holdLabel,
        mergeMethod: project.mergeMethod,
        timeoutMinutes: facts.checkTimeoutMinutes,
        variable: settings.variable,
        value: settings.value,
      }),
      message: "Add Mergify's queue rules",
      summary: "Mergify's queue rules for the factory",
      base: null,
    });
  }
  return { files, error: null };
}

const mergifySettings = (facts: MergeQueueFacts) =>
  queueSettings(facts, 'mergify') as Extract<
    LandingQueue,
    { engine: 'mergify' }
  >;

/** Why switching away from the engine in use cannot start now, or null. */
export function switchBlocked(
  facts: MergeQueueFacts,
  engine: EngineKind,
): string | null {
  const queue = facts.queue!;
  const current = queue.engine.engine;
  if (engine === current || current === 'none' || queue.mode === 'off')
    return null;
  if (queue.mode === 'unreadable')
    return `whether ${engineName(current)} is on is unreadable (${queue.modeError})`;
  if (queue.queued === null)
    return `${queueName(current)} is unreadable (${queue.queueError})`;
  if (!queue.freeze && queue.queued > 0)
    return `${queue.queued} pull requests are in ${queueName(current)}, and with no freezeVariable in landing.queue the factory cannot stop admitting while it empties: wait for it to empty`;
  if (current === 'github' && !facts.rules.withoutQueue)
    return `the merge queue rule is in a ruleset ${facts.repository!.repo} does not own (${facts.rules.mergeQueue?.rulesetId ?? 'unknown'}): take it out there`;
  return null;
}

function enginePullBody(
  engine: EngineKind,
  facts: MergeQueueFacts,
  paths: string[],
) {
  const lines = [
    `This pull request sets this repository up to land pull requests with ${engineName(engine)}.`,
    '`crewmill setup` wrote it from what it read, and its merge queue step does the rest once this lands.',
    '',
    '## What it changes',
    '',
    ...paths.map((path) => `- \`${path}\``),
    '',
    '## Next',
    '',
  ];
  if (engine === 'github')
    lines.push(
      'Merge this pull request, then run `crewmill setup` again: it adds the merge queue rule to the default branch ruleset and tests the queue with a pull request that lands a file nothing reads.',
      'A job that runs only on some events (`if: github.event_name == ...`) must also run on `merge_group`, or its check never reports on the queue.',
    );
  else if (engine === 'mergify')
    lines.push(
      'Mergify reports its Summary check here once its app is installed on this repository.',
      `Merge this pull request, then run \`crewmill setup\` again: it sets the repository variable \`${facts.mergify.variable}\` that switches the queue on.`,
    );
  else
    lines.push(
      'Merge this pull request: the merge job then lands each approved head itself.',
    );
  lines.push('');
  return lines.join('\n');
}

export function createMergeQueueStep(
  options: MergeQueueStepOptions = {},
): SetupStep<MergeQueueFacts> {
  const scripts = new Map<string, Script>();
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const pollMs = options.pollMs ?? 60_000;

  function planFor(facts: MergeQueueFacts, answers: Answers): Change[] {
    const chosen = answers.mergeQueue;
    if (facts.error || !facts.repository || !facts.project || !facts.queue)
      return [];
    if (!isEngine(chosen) || !offeredEngines(facts).includes(chosen)) return [];
    if (facts.pullsError || facts.rules.error) return [];
    if (switchBlocked(facts, chosen)) return [];
    const { repo, defaultBranch: base } = facts.repository;
    const head = facts.repository.head!;
    const queue = facts.queue;
    const timeoutMs = facts.checkTimeoutMinutes * 2 * 60_000;
    const changes: Change[] = [];
    const script: Script = { waits: new Map(), release: [] };
    const record = () => {
      if (changes.length) scripts.set(JSON.stringify(changes), script);
      return changes;
    };
    /**
     * Freezes admission with a variable, and lifts it at the end (or when a
     * wait gives up). A freeze already on is somebody else's, the owner's
     * during an incident say: it is neither set nor lifted.
     */
    const freezing = (
      freeze: { variable: string; exists: boolean; on: boolean },
      why: string,
    ) => {
      if (freeze.on) return () => {};
      const set = changes.length;
      changes.push(
        variableChange(
          repo,
          freeze.variable,
          freeze.exists,
          'on',
          `freeze the factory's admission ${why} (${freeze.variable}=on)`,
        ),
      );
      return () => {
        script.release.push({ after: set, undo: changes.length });
        changes.push(
          deleteVariable(
            repo,
            freeze.variable,
            `unfreeze the factory's admission (${freeze.variable})`,
          ),
        );
      };
    };

    // Switching away from a queue that is on: freeze, drain, turn it off, unfreeze.
    const current = queue.engine.engine;
    if (chosen !== current && current !== 'none' && queue.mode === 'on') {
      const unfreeze = queue.freeze
        ? freezing(queue.freeze, `while ${queueName(current)} empties`)
        : null;
      script.waits.set(changes.length, {
        kind: 'drain',
        repo,
        base,
        queue: queue.engine,
        timeoutMs,
      });
      if (current === 'github') {
        const holder = facts.rules.withoutQueue!;
        changes.push({
          kind: 'github',
          summary: `turn GitHub's merge queue off: take the merge queue rule out of ruleset ${holder.name}`,
          method: 'PUT',
          path: `repos/${repo}/rulesets/${holder.id}`,
          body: holder.body,
        });
      } else
        changes.push(
          deleteVariable(
            repo,
            facts.mergify.variable,
            `turn Mergify off: delete the variable ${facts.mergify.variable}`,
          ),
        );
      unfreeze?.();
    }

    // The engine pull request: the project file names the engine, with its files.
    const needed = engineFiles(facts, chosen);
    if (needed.error) return record();
    if (needed.files.length) {
      if (facts.enginePull) return record();
      const branch = engineBranch(head);
      if (facts.engineBranchFiles === null)
        changes.push({
          kind: 'github',
          summary: `create branch ${branch} at ${base}'s head`,
          method: 'POST',
          path: `repos/${repo}/git/refs`,
          body: { ref: `refs/heads/${branch}`, sha: head },
        });
      for (const file of needed.files) {
        // The branch starts at the base's head, so it has the base's file until a run commits one.
        const previous =
          facts.engineBranchFiles === null
            ? file.base
            : (facts.engineBranchFiles[file.path] ?? null);
        if (previous?.content === file.content) continue;
        changes.push({
          kind: 'repo-file',
          summary: file.summary,
          repo,
          branch,
          path: file.path,
          content: file.content,
          message: file.message,
          ...(previous ? { previous } : {}),
        });
      }
      if (chosen === 'mergify' && !facts.mergify.seen)
        changes.push({
          kind: 'manual',
          summary: `install the Mergify app on ${repo}`,
          url: MERGIFY_APP_URL,
          instructions: [
            `Choose the account ${repo.split('/')[0]}, then "Only select repositories" and pick ${repo}.`,
            'Mergify then reports its Summary check on the pull request this step opens next.',
          ],
        });
      changes.push({
        kind: 'github',
        summary: `open the merge queue pull request from ${branch}`,
        method: 'POST',
        path: `repos/${repo}/pulls`,
        body: {
          title: ENGINE_PULL_TITLE,
          head: branch,
          base,
          body: enginePullBody(
            chosen,
            facts,
            needed.files.map((file) => file.path),
          ),
        },
      });
      return record();
    }

    // The base names the engine and has its files: set the engine up.
    if (chosen === 'github') {
      if (!facts.rules.mergeQueue) {
        const primary = facts.rules.primary;
        if (!primary) return [];
        const rules = Array.isArray(primary.body.rules)
          ? primary.body.rules
          : [];
        changes.push({
          kind: 'github',
          summary: `turn GitHub's merge queue on: add the merge queue rule to ruleset ${primary.name}`,
          method: 'PUT',
          path: `repos/${repo}/rulesets/${primary.id}`,
          body: {
            ...primary.body,
            rules: [
              ...rules,
              mergeQueueRule({
                mergeMethod: facts.project.mergeMethod,
                timeoutMinutes: facts.checkTimeoutMinutes,
              }),
            ],
          },
        });
      }
      if (facts.proof) return record();
      // The test: a pull request that lands a file nothing reads, through
      // the queue. The merge job recognizes it (merge-queue/setup-test.ts)
      // and leaves it there, so admission stays as it is.
      let branch: string;
      if (facts.testPull) branch = facts.testPull.ref;
      else {
        branch = testBranch(head);
        if (facts.testBranchFile === undefined)
          changes.push({
            kind: 'github',
            summary: `create branch ${branch} at ${base}'s head`,
            method: 'POST',
            path: `repos/${repo}/git/refs`,
            body: { ref: `refs/heads/${branch}`, sha: head },
          });
        const content = testMarker(base, head);
        if (facts.testBranchFile?.content !== content)
          changes.push({
            kind: 'repo-file',
            summary: 'a file nothing reads, for the test',
            repo,
            branch,
            path: TEST_MARKER_PATH,
            content,
            message: "Test GitHub's merge queue",
            ...(facts.testBranchFile ? { previous: facts.testBranchFile } : {}),
          });
        changes.push({
          kind: 'github',
          summary: `open the test pull request from ${branch}`,
          method: 'POST',
          path: `repos/${repo}/pulls`,
          body: {
            title: TEST_PULL_TITLE,
            head: branch,
            base,
            body: [
              "`crewmill setup` opened this pull request to test GitHub's merge queue: it lands a file nothing reads.",
              'The merge job recognizes it by its branch and its one file, and leaves it in the queue.',
              '',
            ].join('\n'),
          },
        });
      }
      if (!['queued', 'checking'].includes(facts.testPull?.status ?? '')) {
        script.waits.set(changes.length, {
          kind: 'checks',
          repo,
          base,
          branch,
          checks: facts.project.queueChecks,
          timeoutMs,
        });
        changes.push({
          kind: 'command',
          summary:
            "add the test pull request to GitHub's merge queue, as the merge job admits a head",
          command: process.execPath,
          args: [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            ADMIT_SCRIPT,
            repo,
            base,
            branch,
          ],
        });
      }
      script.waits.set(changes.length, {
        kind: 'landed',
        repo,
        base,
        branch,
        timeoutMs,
      });
      return record();
    }
    if (chosen === 'mergify') {
      const settings = mergifySettings(facts);
      if (facts.mergify.error || !facts.mergify.seen) return record();
      if (facts.mergify.current !== settings.value)
        changes.push(
          variableChange(
            repo,
            settings.variable,
            facts.mergify.exists,
            settings.value,
            `turn Mergify on (${settings.variable}=${settings.value})`,
          ),
        );
    }
    return record();
  }

  async function waitFor(wait: Wait, context: SetupContext): Promise<void> {
    const started = now();
    const deadline = started + wait.timeoutMs;
    const say = context.progress ?? (() => {});
    for (;;) {
      let done = false;
      let failure: string | null = null;
      let state = '';
      if (wait.kind === 'drain') {
        const size = readQueueSize(
          context.run,
          wait.repo,
          wait.base,
          wait.queue,
        );
        if (typeof size === 'string') state = `queue unreadable (${size})`;
        else if (size === 0) done = true;
        else state = `${size} pull requests still in the queue`;
      } else {
        const open = readOpenPulls(context.run, wait.repo, wait.base);
        const pull = open.rows.find(
          (row) => row.sameRepo && row.ref === wait.branch,
        );
        if (wait.kind === 'checks') {
          // A pull request just opened can take a moment to be listed.
          if (!pull) state = `waiting for the pull request from ${wait.branch}`;
          else {
            const runs = readCheckRuns(context.run, wait.repo, pull.head);
            const outcome =
              typeof runs === 'string'
                ? 'pending'
                : checksOutcome(runs, wait.checks);
            if (outcome === 'passed') done = true;
            else if (outcome !== 'pending')
              failure = `the test pull request #${pull.number}'s checks ${outcome}`;
            else state = `waiting for the checks of #${pull.number}`;
          }
        } else {
          const merged = readClosedPulls(
            context.run,
            wait.repo,
            wait.base,
            now() - DAY_MS,
          ).rows.find((row) => row.sameRepo && row.ref === wait.branch);
          const number = merged?.number ?? pull?.number;
          if (number === undefined)
            state = `waiting for the pull request from ${wait.branch}`;
          else {
            const status = createGitHubEngine({
              repo: wait.repo,
              base: wait.base,
              config: {
                engine: 'github',
                branchPrefix: DEFAULT_GITHUB_QUEUE_PREFIX,
              },
              requiredChecks: [],
              run: context.run,
            }).status(
              { repo: wait.repo, number, ...(merged ? { merged: true } : {}) },
              { inspect: true, since: started },
            );
            if (status.kind === 'landed') {
              if (status.byEngine) done = true;
              else failure = `#${number} landed outside GitHub's merge queue`;
            } else if (status.kind === 'left')
              failure = `#${number} left GitHub's merge queue (${status.reason ?? 'no reason given'})`;
            else if (status.kind === 'absent')
              state = `#${number} is not in the queue yet`;
            else state = `#${number}: ${status.kind}`;
          }
        }
      }
      if (done) return;
      if (failure) throw new Error(`setup: merge-queue: ${failure}`);
      if (now() >= deadline)
        throw new Error(
          `setup: merge-queue: gave up after ${Math.round(wait.timeoutMs / 60_000)} minutes: ${state}; run crewmill setup again`,
        );
      say(state);
      await sleep(pollMs);
    }
  }

  return {
    id: 'merge-queue',
    title:
      'The merge queue: an engine suggested from the last 14 days, and set up',
    approval:
      'changes the default branch ruleset and repository variables for the merge queue',

    async detect(context): Promise<Detected<MergeQueueFacts>> {
      const facts = inspectMergeQueue(context, options);
      return { lines: detectionLines(facts), facts };
    },

    questions: (detected) => questionsFor(detected.facts),

    plan: (detected, answers) => planFor(detected.facts, answers),

    async apply(changes, context) {
      const script = scripts.get(JSON.stringify(changes));
      // The waits gate the changes (a switch drains its queue before turning
      // it off): a plan this step did not make here runs none of them.
      if (!script && changes.length)
        throw new Error(
          'setup: merge-queue: these changes were not planned by this run, so their waits are unknown; run crewmill setup again',
        );
      const made = new Set<number>();
      try {
        for (const [index, change] of changes.entries()) {
          const wait = script?.waits.get(index);
          if (wait) await waitFor(wait, context);
          await context.perform(change);
          made.add(index);
        }
        const last = script?.waits.get(changes.length);
        if (last) await waitFor(last, context);
      } catch (error) {
        // A freeze this apply set is lifted even when a wait gives up; one that
        // cannot be is named, with the error that stopped the run.
        const stuck: string[] = [];
        for (const { after, undo } of script?.release ?? [])
          if (made.has(after) && !made.has(undo)) {
            const lift = changes[undo]!;
            try {
              await context.perform(lift);
            } catch (failed) {
              stuck.push(
                `could not ${lift.summary} (${failed instanceof Error ? failed.message : String(failed)}): delete ${lift.kind === 'github' ? lift.path.split('/').pop() : 'it'} by hand once nothing needs it frozen`,
              );
            }
          }
        if (stuck.length)
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; ${stuck.join('; ')}`,
            { cause: error },
          );
        throw error;
      }
      return { changes };
    },

    async verify(context) {
      return verifyFor(
        inspectMergeQueue(context, options),
        context.answers ?? {},
      );
    },
  };
}

function verifyFor(facts: MergeQueueFacts, answers: Answers): Check[] {
  if (facts.error || !facts.repository || !facts.project || !facts.queue)
    return [
      {
        name: 'merge queue',
        ok: false,
        lines: [`merge queue: ${facts.error}`],
        fix: 'Fix the cause above, then run crewmill setup --only merge-queue again',
      },
    ];
  const { repo, defaultBranch: base } = facts.repository;
  const chosen: EngineKind = isEngine(answers.mergeQueue)
    ? answers.mergeQueue
    : facts.queue.engine.engine;
  const checks: Check[] = [];
  const again = 'run crewmill setup --only merge-queue again';
  const named = facts.queue.engine.engine === chosen;
  const needed = engineFiles(facts, chosen);
  /** The base names the engine and has its files: its own setup can be checked. */
  const inPlace = named && !needed.files.length && !needed.error;
  if (!inPlace)
    checks.push({
      name: 'merge queue engine',
      ok: false,
      lines: [
        needed.error
          ? `merge queue: ${needed.error}`
          : facts.enginePull
            ? `merge queue: ${chosen} is set up by #${facts.enginePull.number}, which is open (${facts.enginePull.url})`
            : `merge queue: ${base} does not name ${chosen} in landing.queue${needed.files.length ? ` or lacks ${needed.files.map((file) => file.path).join(', ')}` : ''}`,
      ],
      fix: facts.enginePull
        ? `Review and merge ${facts.enginePull.url}, then ${again}`
        : `Fix it, then ${again}`,
    });
  else
    checks.push({
      name: 'merge queue engine',
      ok: true,
      lines: [`merge queue: ${base} names ${chosen} in landing.queue`],
    });
  if (facts.pullsError)
    checks.push({
      name: 'pull requests',
      ok: false,
      lines: [`merge queue: ${facts.pullsError}`],
      fix: `Check gh auth status and access to ${repo}, then ${again}`,
    });
  if (facts.rules.error && chosen !== 'none')
    checks.push({
      name: 'branch rules',
      ok: false,
      lines: [`branch rules: ${facts.rules.error}`],
      fix: `Check access to the rulesets of ${repo}, then ${again}`,
    });
  const blocked = switchBlocked(facts, chosen);
  if (blocked)
    checks.push({
      name: 'engine switch',
      ok: false,
      lines: [`merge queue: switching to ${chosen} cannot start: ${blocked}`],
      fix: `Resolve it, then ${again}`,
    });
  // A queue left on by another engine lands what the chosen one does not admit.
  if (chosen !== 'github' && facts.rules.mergeQueue)
    checks.push({
      name: "GitHub's merge queue",
      ok: false,
      lines: [
        `merge queue: a merge queue rule applies to ${base}, so the merge job cannot merge directly`,
      ],
      fix: `Take the merge queue rule out of ruleset ${facts.rules.mergeQueue.rulesetId}, or ${again} after choosing github`,
    });
  if (chosen !== 'mergify' && facts.mergify.current === facts.mergify.value)
    checks.push({
      name: 'Mergify',
      ok: false,
      lines: [
        `merge queue: ${facts.mergify.variable} is still ${facts.mergify.value}, so the merge job still queues with Mergify`,
      ],
      fix: `Delete the repository variable ${facts.mergify.variable} once Mergify's queue is empty, or ${again}`,
    });
  if (chosen === 'none') {
    const method = facts.project.mergeMethod;
    const missing = facts.project.queueChecks.filter(
      (check) => !facts.rules.requiredChecks.includes(check),
    );
    const methodOk =
      facts.rules.mergeMethods.length === 1 &&
      facts.rules.mergeMethods[0] === method;
    checks.push(
      facts.rules.error
        ? {
            name: 'branch rules',
            ok: false,
            lines: [`branch rules: ${facts.rules.error}`],
            fix: `Check access to the rulesets of ${repo}, then ${again}`,
          }
        : missing.length || !methodOk
          ? {
              name: 'branch rules',
              ok: false,
              lines: [
                `branch rules on ${base}: ${[
                  ...(missing.length
                    ? [`checks ${missing.join(', ')} not required`]
                    : []),
                  ...(methodOk
                    ? []
                    : [
                        `merge methods ${facts.rules.mergeMethods.join(', ') || 'any'}, not ${method} alone`,
                      ]),
                ].join('; ')}`,
              ],
              fix: 'Run crewmill setup --only github-settings',
            }
          : {
              name: 'branch rules',
              ok: true,
              lines: [
                `branch rules on ${base}: ${method} only, ${facts.project.queueChecks.join(', ')} required`,
              ],
            },
    );
  }
  if (chosen === 'github' && inPlace) {
    checks.push(
      facts.rules.mergeQueue
        ? {
            name: 'merge queue rule',
            ok: true,
            lines: [`merge queue rule: on for ${base}`],
          }
        : {
            name: 'merge queue rule',
            ok: false,
            lines: [
              facts.rules.primary
                ? `merge queue rule: missing on ${base}`
                : `merge queue rule: missing on ${base}, and no protect-${base} ruleset to add it to`,
            ],
            fix: facts.rules.primary
              ? `Fix it, then ${again}`
              : 'Run crewmill setup --only github-settings first',
          },
    );
    checks.push(
      facts.proof
        ? {
            name: 'merge queue test',
            ok: true,
            lines: [
              `merge queue test: GitHub's queue landed #${facts.proof.number} (${facts.proof.url})`,
            ],
          }
        : {
            name: 'merge queue test',
            ok: false,
            lines: [
              facts.testPull
                ? `merge queue test: #${facts.testPull.number} has not landed through the queue: ${facts.testPull.status}, checks ${facts.testPull.checks} (${facts.testPull.url})`
                : facts.proofError
                  ? `merge queue test: unreadable (${facts.proofError})`
                  : 'merge queue test: no pull request has landed through the queue yet',
            ],
            fix: `Fix what stops it, then ${again}`,
          },
    );
  }
  if (chosen === 'mergify') {
    const settings = mergifySettings(facts);
    checks.push(
      facts.mergify.seen
        ? {
            name: 'Mergify app',
            ok: true,
            lines: [
              `Mergify app: reported its checks on ${facts.mergify.seen}`,
            ],
          }
        : {
            name: 'Mergify app',
            ok: false,
            lines: [
              'Mergify app: no check from Mergify on a recent pull request',
            ],
            fix: `Install it on ${repo} from ${MERGIFY_APP_URL}, then ${again}`,
          },
    );
    if (inPlace)
      checks.push(
        facts.mergify.current === settings.value
          ? {
              name: 'Mergify switch',
              ok: true,
              lines: [`Mergify switch: ${settings.variable}=${settings.value}`],
            }
          : {
              name: 'Mergify switch',
              ok: false,
              lines: [
                `Mergify switch: ${settings.variable} is ${facts.mergify.current === null ? 'not set' : 'not ' + settings.value}`,
              ],
              fix: facts.mergify.seen
                ? `Run crewmill setup --only merge-queue again to set it`
                : `Run crewmill setup --only merge-queue again once Mergify has reported its checks`,
            },
      );
  }
  if (facts.queue.freeze?.on)
    checks.push({
      name: 'admission',
      ok: false,
      lines: [
        `admission: frozen (${facts.queue.freeze.variable} is set), so the merge job admits nothing`,
      ],
      fix: `Delete the repository variable ${facts.queue.freeze.variable} once nothing needs it frozen`,
    });
  return checks;
}

export const mergeQueueStep = createMergeQueueStep();

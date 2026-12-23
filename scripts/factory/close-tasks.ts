// `crewmill close-tasks`: the one place the factory writes to a task issue
// (lead fb98935d). It closes the open issue of a task that is `done` only when
// landed pull requests name every criterion, and a green nightly ran on a main
// holding the landing that completed them: the landing run defers some proof
// to the nightly (`product.nightlyDeferredJobs`, G5). Dry unless
// `--write`; `close-tasks.off` in the factory home stops every write; a
// reopened issue is never closed again.
import { NIGHTLY_DEFERRED_JOBS, PRODUCT } from './project.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rateProblem } from './collectors/github.ts';
import type { SubjectState } from './fold.ts';
import type { Paths } from './log.ts';
import { landedPulls, proofOf, UnmatchedRevert, type Proof } from './proof.ts';
import { json, type Runner } from './runner.ts';
import { current } from './state.ts';
import {
  BUNDLE_LABEL,
  MAX_BUNDLE_MEMBERS,
  openBundleMembers,
} from './bundles.ts';
import { readBundleMembers, readIssue } from './collectors/backlog.ts';

/** Most issues closed in one pass, and the least time between writing passes. */
export const CLOSES_PER_PASS = 10;
export const PASS_EVERY_MS = 30 * 60_000;

const REPO = PRODUCT.repo;
const NIGHTLIES = `repos/${REPO}/actions/workflows/${PRODUCT.workflows.ci}/runs?branch=${PRODUCT.base}&event=schedule&status=success&per_page=10`;

interface WorkflowRun {
  id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  path: string;
  status: string;
  conclusion: string;
}

interface Nightly {
  id: number;
  head: string;
}

/**
 * The newest scheduled run of main that passed, with every job the project
 * says landing runs defer (`product.nightlyDeferredJobs`) run and passed.
 * A project that names none has no nightly that proves a task.
 */
export function greenNightly(
  run: Runner,
  deferred: readonly RegExp[] | null = NIGHTLY_DEFERRED_JOBS ?? null,
): Nightly | undefined {
  if (!deferred) return undefined;
  const { workflow_runs: runs } = json<{ workflow_runs: WorkflowRun[] }>(
    run,
    'gh',
    ['api', NIGHTLIES],
  );
  for (const item of runs) {
    if (
      item.event !== 'schedule' ||
      item.head_branch !== PRODUCT.base ||
      item.path !== `.github/workflows/${PRODUCT.workflows.ci}` ||
      item.status !== 'completed' ||
      item.conclusion !== 'success' ||
      !/^[0-9a-f]{40}$/.test(item.head_sha) ||
      !Number.isSafeInteger(item.id)
    )
      continue;
    const { jobs } = json<{ jobs: { name: string; conclusion: string }[] }>(
      run,
      'gh',
      ['api', `repos/${REPO}/actions/runs/${item.id}/jobs?per_page=100`],
    );
    const passed = deferred.every((name) => {
      const ran = jobs.filter(
        (job) => name.test(job.name) && job.conclusion !== 'skipped',
      );
      return ran.length > 0 && ran.every((job) => job.conclusion === 'success');
    });
    if (passed) return { id: item.id, head: item.head_sha };
  }
  return undefined;
}

/** Fixed words, the task ID and numbers: never text from a pull request or issue. */
export function closingComment(
  task: string,
  proof: Proof,
  nightly: number | '<id>',
): string {
  const prs = proof.prs.map((pr) => `#${pr}`).join(', ');
  const last = `#${proof.completing.pr}`;
  return (
    `The factory closed this task issue: every acceptance criterion of ${task} is named by a landed pull request (${prs}), ` +
    `complete since ${last}, and nightly run ${nightly} passed on a main that holds ${last}. ` +
    'If that is wrong, reopen this issue; the factory never closes a reopened issue.'
  );
}

/** Why the issue, read just now, must be left alone. */
function refusal(task: string, run: Runner, issue: number): string | undefined {
  const view = run('gh', [
    'issue',
    'view',
    String(issue),
    '--json',
    'state,stateReason,title,labels',
  ]);
  if (view.code !== 0) return 'could not be read';
  const read = JSON.parse(view.stdout) as {
    state: string;
    stateReason: string;
    title: string;
    labels: { name: string }[];
  };
  if (read.state !== 'OPEN') return 'is not open';
  if (read.stateReason === 'REOPENED') return 'was reopened';
  if (!new RegExp(`^${task}(?![\\w-])`).test(read.title))
    return 'is not titled with the task';
  if (!read.labels.some((label) => label.name === PRODUCT.labels.task))
    return 'is not labelled type:task';
  return undefined;
}

/** Done tasks that still have an open task issue, as the backlog collector saw them. */
function candidates(subjects: SubjectState[]) {
  const open = new Map<string, number[]>();
  for (const subject of subjects)
    if (
      subject.kind === 'issue' &&
      subject.state === 'open' &&
      subject.fields.backlog === true &&
      typeof subject.fields.plan_id === 'string'
    )
      open.set(subject.fields.plan_id, [
        ...(open.get(subject.fields.plan_id) ?? []),
        Number(subject.id),
      ]);
  return subjects
    .filter(
      (subject) =>
        subject.kind === 'task' &&
        subject.state === 'done' &&
        open.has(subject.id),
    )
    .map((subject) => ({
      task: subject.id,
      criteria: Array.isArray(subject.fields.criteria)
        ? (subject.fields.criteria as string[])
        : [],
      issues: open.get(subject.id)!.sort((a, b) => a - b),
    }))
    .sort((a, b) => a.issues[0]! - b.issues[0]!);
}

/** One pass. Without `write` it only says what a writing pass would do. */
export function closeTasks(options: {
  paths: Paths;
  run: Runner;
  now: Date;
  write: boolean;
}): { lines: string[]; failed: boolean } {
  const { paths, run, now } = options;
  const lines: string[] = [];
  let failed = false;
  let write = options.write;
  const say = (line: string) => lines.push(`close-tasks: ${line}`);
  const stamp = join(paths.root, 'close-tasks.last');
  if (write && existsSync(join(paths.root, 'close-tasks.off'))) {
    say('switched off by close-tasks.off, nothing is written');
    write = false;
  }
  if (write && existsSync(stamp)) {
    const last = Date.parse(readFileSync(stamp, 'utf8'));
    if (now.getTime() - last < PASS_EVERY_MS) return { lines, failed };
  }
  const state = current(paths);
  const subjects = Object.values(state.subjects);
  const found = candidates(subjects);
  const bundles = subjects.filter(
    (issue) =>
      issue.kind === 'issue' &&
      issue.state === 'open' &&
      issue.fields.bundle === true &&
      typeof issue.fields.bundle_total === 'number' &&
      issue.fields.bundle_total > 0 &&
      issue.fields.bundle_total <= MAX_BUNDLE_MEMBERS &&
      openBundleMembers(state, issue.id).length === 0,
  );
  if (!found.length && !bundles.length) return { lines, failed };
  const limited = rateProblem(run);
  if (limited) {
    say(limited);
    return { lines, failed };
  }
  if (write) writeFileSync(stamp, now.toISOString(), { mode: 0o600 });
  let closed = 0;
  for (const bundle of bundles.slice(0, CLOSES_PER_PASS)) {
    const fresh = readIssue(run, bundle.id);
    if (!fresh) {
      failed = true;
      say(`bundle #${bundle.id} left: it could not be read`);
      continue;
    }
    if (
      fresh.state !== 'open' ||
      !fresh.labels.some(({ name }) => name === BUNDLE_LABEL)
    )
      continue;
    const members = readBundleMembers(run, fresh);
    if (!members || members.some(({ state }) => state !== 'closed')) continue;
    closed++;
    const refs = members.map(({ number }) => `#${number}`).join(', ');
    const comment = `The factory closed this bundle because all its member issues are closed (${refs}).`;
    if (!write) {
      say(`bundle #${bundle.id} would close: ${refs}`);
      continue;
    }
    const result = run('gh', [
      'issue',
      'close',
      bundle.id,
      '--repo',
      REPO,
      '--reason',
      'completed',
      '--comment',
      comment,
    ]);
    if (result.code !== 0) {
      failed = true;
      say(`bundle #${bundle.id} left: closing it failed`);
    } else say(`bundle #${bundle.id} closed: ${refs}`);
  }
  if (!found.length) return { lines, failed };
  let read: ReturnType<typeof landedPulls>;
  try {
    read = landedPulls(state, run, paths.root);
  } catch (error) {
    if (!(error instanceof UnmatchedRevert)) throw error;
    say(error.message);
    return { lines, failed: true };
  }
  const { pulls, main } = read;
  const nightly = greenNightly(run);
  let shown = 0;
  for (const { task, criteria, issues } of found) {
    if (issues.length > 1) {
      say(
        `${task} left: it has ${issues.length} open issues (${issues.join(', ')})`,
      );
      continue;
    }
    const issue = issues[0]!;
    const name = `${task} issue ${issue}`;
    const proof = proofOf(
      criteria,
      pulls.filter((pull) => !pull.reverted),
    );
    if (!proof) {
      say(`${name} left: landed pull requests do not name all its criteria`);
      continue;
    }
    const landing = main.landings.get(proof.completing.pr);
    const held =
      nightly &&
      landing &&
      run('git', ['merge-base', '--is-ancestor', landing.sha, nightly.head])
        .code === 0;
    if (!held) {
      say(`${name} waits for the nightly after #${proof.completing.pr}`);
      if (!options.write && shown++ < CLOSES_PER_PASS)
        lines.push(`  comment then: ${closingComment(task, proof, '<id>')}`);
      continue;
    }
    if (closed >= CLOSES_PER_PASS) continue;
    const why = refusal(task, run, issue);
    if (why) {
      if (why === 'could not be read') failed = true;
      say(`${name} left: it ${why}`);
      continue;
    }
    closed++;
    const evidence = `(${proof.prs.map((pr) => `#${pr}`).join(', ')}; nightly run ${nightly.id})`;
    const comment = closingComment(task, proof, nightly.id);
    if (!write) {
      say(`${name} would close ${evidence}`);
      lines.push(`  comment: ${comment}`);
      continue;
    }
    const result = run('gh', [
      'issue',
      'close',
      String(issue),
      '--reason',
      'completed',
      '--comment',
      comment,
    ]);
    if (result.code !== 0) {
      failed = true;
      say(`${name} left: closing it failed`);
    } else say(`${name} closed ${evidence}`);
  }
  return { lines, failed };
}

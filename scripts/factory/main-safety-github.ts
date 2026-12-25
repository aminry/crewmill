// GitHub and first-parent evidence for the main CI safety net.
import { jobLog } from './job-log.ts';
import { landingOf } from './landings.ts';
import {
  productQueueEngine,
  type MergeQueueEngine,
} from './merge-queue/index.ts';
import { namedByTitle } from './queue-members.ts';
import { coversFullRun, greenReleaseRuns } from './release-ci.ts';
import {
  MAIN_SAFETY_SUITE_ROOTS,
  PRODUCT,
  PRODUCT_CI,
  escapeRegExp,
} from './project.ts';
import { json, type Runner } from './runner.ts';
import { parse } from 'yaml';

export const fullTitle = 'Main CI safety net';
const replayFile = 'main-safety-replay.yml';
const fullPath = PRODUCT.workflows.ci;
export const SHA = /^[0-9a-f]{40}$/;

/**
 * The step name that records an equivalent checkout for a pull request, from
 * the project's `{pr}` and `{sha}` template (`product.ci.equivalentCheckoutStep`).
 */
export const checkoutRecord = (template: string, pull: number) =>
  new RegExp(
    '^' +
      template
        .split(/(\{pr\}|\{sha\})/)
        .map((part) =>
          part === '{pr}'
            ? String(pull)
            : part === '{sha}'
              ? '[0-9a-f]{40}'
              : escapeRegExp(part),
        )
        .join('') +
      '$',
  );
export const validId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

/**
 * The inputs `startFull` sends: `mainSafetyNet`, and the project's own
 * (`product.ci.fullRunInputs`). The CI workflow must declare each one.
 */
export const FULL_RUN_INPUTS = ['mainSafetyNet', ...PRODUCT_CI.fullRunInputs];

/**
 * Whether a CI workflow can take the safety net's dispatch: it declares a
 * `workflow_dispatch` trigger with every input in `FULL_RUN_INPUTS`. A
 * project whose CI takes no such dispatch (its push CI already runs the
 * whole suite) has no safety net, and GitHub would refuse every dispatch.
 * Unparseable text counts as dispatchable, so a read problem keeps trying.
 */
export function fullRunDispatchable(workflow: string): boolean {
  let doc: unknown;
  try {
    doc = parse(workflow);
  } catch {
    return true;
  }
  if (!doc || typeof doc !== 'object') return true;
  const on = (doc as Record<string, unknown>).on;
  if (on === 'workflow_dispatch') return false;
  if (Array.isArray(on)) return false;
  if (!on || typeof on !== 'object') return false;
  if (!('workflow_dispatch' in on)) return false;
  const trigger = (on as Record<string, unknown>).workflow_dispatch;
  const inputs =
    trigger && typeof trigger === 'object'
      ? (trigger as Record<string, unknown>).inputs
      : undefined;
  if (!inputs || typeof inputs !== 'object') return false;
  return FULL_RUN_INPUTS.every((name) => Object.hasOwn(inputs, name));
}

export interface Run {
  id: number;
  created_at: string;
  head_sha: string;
  display_title: string;
  event: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
}

type Job = {
  id: number;
  name: string;
  conclusion: string;
  completed_at: string;
  steps: { name: string; conclusion: string }[];
};

type Pull = {
  number: number;
  title: string;
  body: string | null;
  user: { login: string; type: string };
  base: { ref: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } };
  merged_at: string | null;
  merged_by: { login: string } | null;
  merge_commit_sha: string | null;
};

export interface Commit {
  sha: string;
  tree: string;
  pull?: number;
  time: number;
}

export interface Spec {
  suite: string;
  file: string;
  project?: string;
  /** Describe and case titles. Absent means every test in the file. */
  test?: string;
}

export interface RedIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

const TITLE_LIMIT = 300;

/** `unrun` exists at the commit and was stopped from running there. */
export type Outcome = 'passed' | 'failed' | 'absent' | 'unrun';

/** Each suite's path roots when the project declares none (`mainSafety.suiteRoots`). */
export const DEFAULT_SUITE_ROOTS: Readonly<Record<string, readonly string[]>> =
  {
    worker: ['apps/worker/'],
    web: ['apps/web/'],
    shared: ['packages/shared/'],
    program: ['packages/program/'],
    helpers: ['scripts/'],
    smoke: ['scripts/smoke/'],
    stack: ['scripts/stack/'],
    browser: ['apps/web/e2e/'],
    e2e: ['apps/web/e2e/'],
  };
/** The suites and their roots: a suite the project declares replaces its default roots. */
const suites: Readonly<Record<string, readonly string[]>> = {
  ...DEFAULT_SUITE_ROOTS,
  ...MAIN_SAFETY_SUITE_ROOTS,
};
const projects: Record<string, string[]> = {
  browser: ['chromium', 'firefox', 'webkit'],
  e2e: [
    'local-chromium',
    'local-firefox',
    'local-webkit',
    'local-chromium-lighthouse',
    'a11y',
    'visual',
  ],
};

const specKey = (spec: Spec) =>
  JSON.stringify([
    spec.suite,
    spec.file,
    spec.project ?? null,
    spec.test ?? null,
  ]);

const SAFE_SPEC_FILE =
  /^[A-Za-z0-9_-][A-Za-z0-9._/-]*\.(test|spec)\.[cm]?[jt]sx?$/;

export function checkedSpec(
  raw: unknown,
  roots: Readonly<Record<string, readonly string[]>> = suites,
): Spec | null {
  if (!raw || typeof raw !== 'object') return null;
  const { suite, file, project, test } = raw as Partial<Spec>;
  if (
    (test !== undefined &&
      (typeof test !== 'string' ||
        !test ||
        test.length > TITLE_LIMIT ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(test))) ||
    typeof suite !== 'string' ||
    !Object.hasOwn(roots, suite) ||
    typeof file !== 'string' ||
    !roots[suite]!.some((root) => file.startsWith(root)) ||
    file.length > 240 ||
    !SAFE_SPEC_FILE.test(file) ||
    file.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  if (Object.hasOwn(projects, suite)) {
    if (typeof project !== 'string' || !projects[suite]!.includes(project))
      return null;
    return { suite, file, project, ...(test === undefined ? {} : { test }) };
  }
  if (project !== undefined) return null;
  return { suite, file, ...(test === undefined ? {} : { test }) };
}

/**
 * The file of an entry that names no test: a report of the suite failed with
 * no failed test (unhandled errors, a web server, a global setup or a time
 * limit). No spec matches it, so it is never replayed.
 */
export const RUN_LEVEL = '<run-level failure>';

export const isRunLevel = (spec: Spec) => spec.file === RUN_LEVEL;

/** A run-level entry of a known suite, exactly `{suite, file}`, or null. */
export function runLevelEntry(raw: unknown): Spec | null {
  if (!raw || typeof raw !== 'object') return null;
  const { suite, file, ...rest } = raw as Partial<Spec>;
  return typeof suite === 'string' &&
    Object.hasOwn(suites, suite) &&
    file === RUN_LEVEL &&
    !Object.keys(rest).length
    ? { suite, file }
    : null;
}

const withoutTimestamp = (line: string) =>
  line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /, '');

function runIsMainDispatch(item: Run): boolean {
  return (
    validId(item.id) &&
    SHA.test(item.head_sha) &&
    item.event === 'workflow_dispatch' &&
    item.head_branch === PRODUCT.base &&
    Number.isFinite(Date.parse(item.created_at))
  );
}

export function safetyGitHub(
  run: Runner,
  product: string,
  queueEngine: MergeQueueEngine = productQueueEngine(run),
) {
  const read: Runner = (command, args, options) =>
    run(command, args, { ...options, timeoutMs: options?.timeoutMs ?? 15_000 });
  const api = <T>(path: string) =>
    json<T>(read, 'gh', ['api', `repos/${PRODUCT.repo}/${path}`]);
  const jobs = (id: number) =>
    api<{ jobs: Job[]; total_count: number }>(
      `actions/runs/${id}/jobs?filter=latest&per_page=100`,
    );
  const workflowRuns = (file: string, query: string) =>
    api<{ workflow_runs: Run[] }>(`actions/workflows/${file}/runs?${query}`)
      .workflow_runs;
  const dispatches = (file: string) =>
    workflowRuns(
      file,
      `branch=${PRODUCT.base}&event=workflow_dispatch&per_page=50`,
    ).filter(runIsMainDispatch);
  const dispatch = (file: string, ...fields: string[]) =>
    run(
      'gh',
      [
        'workflow',
        'run',
        file,
        '--repo',
        PRODUCT.repo,
        '--ref',
        PRODUCT.base,
        ...fields.flatMap((field) => ['-f', field]),
      ],
      { timeoutMs: 20_000 },
    ).code === 0;
  function logEvidence(
    id: number,
    name: string,
    marker: string,
    step?: string,
  ): unknown[] | null {
    const listed = jobs(id);
    if (listed.jobs.length !== listed.total_count) return null;
    const job = listed.jobs.find(
      (job) =>
        job.name === name &&
        (step
          ? job.steps?.some(
              (entry) => entry.name === step && entry.conclusion === 'success',
            )
          : job.conclusion === 'success'),
    );
    if (!job || !validId(job.id)) return null;
    const log = jobLog(read, PRODUCT.repo, job.id);
    if (log.code !== 0)
      throw new Error('Safety-net job log is temporarily unreadable');
    const lines = log.stdout.split(/\r?\n/);
    const payload = lines
      .map(withoutTimestamp)
      .reverse()
      .find((line) => line.startsWith(marker + ' ['))
      ?.slice(marker.length + 1);
    if (!payload || payload.length > 20_000) return null;
    try {
      const decoded: unknown = JSON.parse(payload);
      return Array.isArray(decoded) && decoded.length <= 40 ? decoded : null;
    } catch {
      return null;
    }
  }
  function queueSkipped(job: Job): string[] | null {
    // The project's lane selector (`product.ci.laneSelector`); none, no lane
    // counts as left out.
    const selector = PRODUCT_CI.laneSelector;
    if (
      !selector ||
      !job.steps.some(
        ({ name, conclusion }) =>
          name === selector.step && conclusion === 'success',
      )
    )
      return [];
    if (!validId(job.id)) return null;
    const log = jobLog(read, PRODUCT.repo, job.id);
    if (log.code !== 0) return null;
    const records = log.stdout
      .split(/\r?\n/)
      .map(withoutTimestamp)
      .filter((line) => line.startsWith(selector.marker));
    // The selector writes the line only while its switch is enabled.
    if (records.length === 0) return [];
    if (records.length !== 1) return null;
    const selected = records[0]!.slice(selector.marker.length).split(', ');
    if (
      !selector.always.every((lane) => selected.includes(lane)) ||
      new Set(selected).size !== selected.length ||
      !selected.every((lane) => selector.lanes.includes(lane))
    )
      return null;
    return selector.lanes.filter((lane) => !selected.includes(lane));
  }
  let recentPulls: Pull[] | undefined;
  return {
    fullRuns: () =>
      dispatches(fullPath).filter(
        ({ display_title }) => display_title === fullTitle,
      ),
    /**
     * Green release `Full CI` runs on a release branch or tag (`greenReleaseRuns`);
     * the tick counts one only when its commit is in the base's history. An
     * unreadable list counts nothing.
     */
    releaseRuns: (): Run[] =>
      greenReleaseRuns(read, {
        repo: PRODUCT.repo,
        base: PRODUCT.base,
        workflow: fullPath,
      }) ?? [],
    /** Whether a release run passed every lane a green safety net passed (`coversFullRun`). */
    covers: (release: number, reference: number): boolean =>
      validId(release) &&
      validId(reference) &&
      coversFullRun(read, PRODUCT.repo, release, reference),
    cancelFull: (id: number) =>
      validId(id) &&
      run('gh', ['run', 'cancel', String(id), '-R', PRODUCT.repo], {
        timeoutMs: 20_000,
      }).code === 0,
    startFull: () =>
      dispatch(fullPath, ...FULL_RUN_INPUTS.map((name) => `${name}=true`)),
    /** Whether the base branch's CI workflow takes the safety net's dispatch. */
    canStartFull: (): boolean => {
      const shown = read('git', [
        '--no-replace-objects',
        '-C',
        product,
        'show',
        `refs/remotes/origin/${PRODUCT.base}:.github/workflows/${fullPath}`,
      ]);
      return shown.code !== 0 || fullRunDispatchable(shown.stdout);
    },
    history: (): Commit[] => {
      // A completed Actions run can name a commit newer than the last local
      // refresh. Do not classify it against stale history and discard it.
      const fetched = read('git', [
        '-C',
        product,
        'fetch',
        '--no-tags',
        '--quiet',
        '--no-write-fetch-head',
        'origin',
        `refs/heads/${PRODUCT.base}:refs/remotes/origin/${PRODUCT.base}`,
      ]);
      if (fetched.code !== 0) throw new Error('Cannot refresh product main');
      const result = read('git', [
        '--no-replace-objects',
        '-C',
        product,
        'log',
        '--first-parent',
        '-n',
        '201',
        '--format=%H%x09%T%x09%ct%x09%s',
        '--end-of-options',
        `origin/${PRODUCT.base}`,
      ]);
      if (result.code !== 0)
        throw new Error('Cannot read main first-parent history');
      return result.stdout
        .trimEnd()
        .split('\n')
        .map((line) => {
          const [sha, tree, stamp, title = ''] = line.split('\t');
          if (
            !sha ||
            !tree ||
            !SHA.test(sha) ||
            !SHA.test(tree) ||
            !/^\d+$/.test(stamp ?? '')
          )
            throw new Error('Invalid main history');
          return {
            sha,
            tree,
            time: Number(stamp) * 1000,
            pull: landingOf(title)?.members[0],
          };
        })
        .reverse();
    },
    skipped: (commit: Commit): string[] | null => {
      if (!validId(commit.pull)) return null;
      // The project's result, paths and checkout-record names
      // (`product.ci`); without them no queue run is found, as for a landing
      // whose queue run is gone: null, so no lane counts as left out, and the
      // landing is asked again on a later pass rather than cached.
      const { resultJob, pathsJob, equivalentCheckoutStep } = PRODUCT_CI;
      if (!resultJob || !pathsJob || !equivalentCheckoutStep) return null;
      recentPulls ??= api<Pull[]>(
        `pulls?state=all&base=${PRODUCT.base}&sort=created&direction=desc&per_page=100`,
      );
      // A batch draft names its members "checking #1 + #2 together".
      const merged = new RegExp(`\\bmerged #${commit.pull}\\b`);
      const draftTitle = {
        test: (title: string) =>
          merged.test(title) || namedByTitle(title).includes(commit.pull!),
      };
      for (const pull of recentPulls) {
        if (
          !validId(pull.number) ||
          pull.user?.type !== 'Bot' ||
          pull.head?.repo?.full_name !== PRODUCT.repo ||
          !queueEngine.isDraft({
            branch: pull.head.ref,
            author: pull.user?.login,
            title: pull.title,
          }) ||
          !SHA.test(pull.head.sha) ||
          pull.base?.repo?.full_name !== PRODUCT.repo ||
          pull.base?.ref !== PRODUCT.base ||
          !draftTitle.test(pull.title)
        )
          continue;
        const tree = api<{ tree: { sha: string } }>(
          `git/commits/${pull.head.sha}`,
        ).tree.sha;
        if (tree !== commit.tree) continue;
        const runs = workflowRuns(
          fullPath,
          `event=pull_request&head_sha=${pull.head.sha}&per_page=10`,
        );
        for (const item of runs) {
          if (
            !validId(item.id) ||
            item.event !== 'pull_request' ||
            item.head_branch !== pull.head.ref ||
            item.head_sha !== pull.head.sha ||
            !(Date.parse(item.created_at) < commit.time)
          )
            continue;
          const listed = jobs(item.id);
          if (
            listed.jobs.length !== listed.total_count ||
            !listed.jobs.some(
              (job) =>
                job.name === resultJob &&
                job.conclusion === 'success' &&
                Date.parse(job.completed_at) <= commit.time,
            )
          )
            continue;
          const classified = listed.jobs.find(
            (job) =>
              job.name === pathsJob &&
              job.conclusion === 'success' &&
              job.steps?.some(
                (step) =>
                  step.conclusion === 'success' &&
                  checkoutRecord(equivalentCheckoutStep, pull.number).test(
                    step.name,
                  ),
              ),
          );
          if (classified) return queueSkipped(classified);
        }
      }
      return null;
    },
    pull: (commit: Commit) => {
      if (!validId(commit.pull)) return null;
      const pull = api<Pull>(`pulls/${commit.pull}`);
      const landed = queueEngine.status({
        repo: PRODUCT.repo,
        number: pull.number,
        merged: Boolean(pull.merged_at),
        mergedBy: pull.merged_by?.login ?? null,
      });
      return pull.number === commit.pull &&
        pull.base?.ref === PRODUCT.base &&
        pull.base?.repo?.full_name === PRODUCT.repo &&
        pull.merge_commit_sha === commit.sha &&
        landed.kind === 'landed' &&
        landed.byEngine
        ? pull
        : null;
    },
    failures: (id: number): Spec[] | null => {
      // The project's job and step that log the failing specs
      // (`product.ci.failureList`); without them no list is read, so
      // nothing is replayed or attributed.
      const list = PRODUCT_CI.failureList;
      if (!list) return null;
      const report = logEvidence(id, list.job, 'MAIN_SAFETY_SPECS', list.step);
      if (!report) return null;
      // A run-level entry is kept, so the attribution can say it has no test
      // to replay, without making the rest of the list unreadable.
      const specs = report.map(
        (item) => checkedSpec(item) ?? runLevelEntry(item),
      );
      return specs.every((spec): spec is Spec => spec !== null) ? specs : null;
    },
    startReplay: (id: number, sha: string, specs: Spec[]) =>
      dispatch(
        replayFile,
        `full-run=${id}`,
        `sha=${sha}`,
        `specs=${JSON.stringify(specs)}`,
      ),
    replay: (
      id: number,
      sha: string,
      after: number,
      exclude?: readonly number[],
      passingAfter = after,
    ) => {
      if (!validId(id) || !SHA.test(sha)) return undefined;
      const expectedTitle = `Main CI safety replay at ${sha} for ${id}`;
      const forRunAndSha = dispatches(replayFile)
        .filter(
          (item) =>
            item.display_title === expectedTitle && !exclude?.includes(item.id),
        )
        .sort((a, b) => b.id - a.id);
      const passed = forRunAndSha.find(
        (item) =>
          item.status === 'completed' &&
          item.conclusion === 'success' &&
          Date.parse(item.created_at) >= passingAfter,
      );
      if (passed) return passed;
      const matches = forRunAndSha.filter(
        (item) => Date.parse(item.created_at) >= after,
      );
      return matches.find((item) => item.status !== 'completed') ?? matches[0];
    },
    /** First-parent commits in `base..head` that changed `file`, or null when git cannot say. */
    touchingLandings: (
      base: string,
      head: string,
      file: string,
    ): string[] | null => {
      if (
        !SHA.test(base) ||
        !SHA.test(head) ||
        file.length > 240 ||
        !SAFE_SPEC_FILE.test(file) ||
        file.split('/').some((part) => !part || part === '.' || part === '..')
      )
        return null;
      const result = read('git', [
        '--no-replace-objects',
        '-C',
        product,
        'log',
        '--first-parent',
        '-m',
        '--format=%H',
        '--end-of-options',
        `${base}..${head}`,
        '--',
        file,
      ]);
      if (result.code !== 0) return null;
      const shas = result.stdout.trim().split('\n').filter(Boolean);
      if (!shas.every((item) => SHA.test(item))) return null;
      return [...new Set(shas)];
    },
    /** Open issues that mention a spec file, or null when GitHub did not say. */
    openIssues: (file: string): RedIssue[] | null => {
      const response = read('gh', [
        'api',
        '-X',
        'GET',
        'search/issues',
        '-f',
        `q=repo:${PRODUCT.repo} is:issue is:open in:title,body "${file}"`,
        '-f',
        'per_page=30',
      ]);
      if (response.code !== 0) return null;
      let items:
        | {
            number: number;
            title: string;
            body: string | null;
            labels: { name: string }[];
          }[]
        | undefined;
      try {
        ({ items } = JSON.parse(response.stdout));
      } catch {
        return null;
      }
      return (
        items
          ?.filter(({ number }) => validId(number))
          .map((item) => ({
            number: item.number,
            title: item.title,
            body: item.body ?? '',
            labels: item.labels.map(({ name }) => name),
          })) ?? null
      );
    },
    /** Whether an issue already has a comment carrying this marker, or null when GitHub did not say. */
    hasComment: (issue: number, marker: string): boolean | null => {
      if (!validId(issue)) return false;
      const response = read('gh', [
        'api',
        '--paginate',
        `repos/${PRODUCT.repo}/issues/${issue}/comments`,
        '--jq',
        '.[].body',
      ]);
      return response.code === 0 ? response.stdout.includes(marker) : null;
    },
    comment: (issue: number, body: string) =>
      validId(issue) &&
      run(
        'gh',
        [
          'api',
          '--method',
          'POST',
          `repos/${PRODUCT.repo}/issues/${issue}/comments`,
          '-f',
          `body=${body}`,
        ],
        { timeoutMs: 20_000 },
      ).code === 0,
    outcomes: (id: number, specs: Spec[]): Outcome[] | null => {
      const report = logEvidence(id, 'replay', 'MAIN_SAFETY_REPLAY');
      if (!report?.length) return null;
      const bySpec = new Map<string, Outcome>();
      for (const item of report) {
        const spec = checkedSpec(item);
        const outcome = (item as { outcome?: Outcome })?.outcome;
        if (
          !spec ||
          !outcome ||
          !['passed', 'failed', 'absent', 'unrun'].includes(outcome)
        )
          return null;
        const key = specKey(spec);
        const previous = bySpec.get(key);
        if (previous !== undefined && previous !== outcome) return null;
        bySpec.set(key, outcome);
      }
      const outcomes = specs.map((spec) => bySpec.get(specKey(spec)));
      return outcomes.every(
        (outcome): outcome is Outcome => outcome !== undefined,
      )
        ? outcomes
        : null;
    },
  };
}

export type SafetyGitHub = ReturnType<typeof safetyGitHub>;

import { factoryPaths } from '../log.ts';
import { readFileSync } from 'node:fs';
// Check notices of a project whose CI is its own workflow (issue 204): the
// pass read only a `draft-checks.yml` workflow in a project's repository, and
// Factory CI's jobs in a repository the factory merge job lands, so a project
// with neither, as the starter project file sets one up (`product.queueChecks`,
// such as `CI result`), got no check notice at all. Such a head is now told
// from the checks its project file requires, green and red, once per head.
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { budgetRulings } from '../budget-rulings.ts';
import * as exampleNotices from '../pr-check-notices.ts';
import * as exampleProject from '../project.ts';
import { GITHUB_ACTIONS_APP_ID } from '../project-file.ts';
import type { CheckRequestSettings } from '../project-types.ts';
import type { Runner } from '../runner.ts';
import { starterProjectFile } from '../setup/steps/project-file.ts';
import { projectFixture } from './project-fixture.ts';

type Notices = typeof exampleNotices;
type ProjectModule = typeof exampleProject;

const owner = '7a0d3c2e-51b4-4f6a-8e2d-9c1b0a3f4e5d';
const head = 'c'.repeat(40);
const branch = 'platform-a/issue-7-20261225-1200';
const number = 41;

interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  app: { id: number; slug: string };
}

/** A check run of the head, from GitHub Actions unless another app is named. */
const checkRun = (
  id: number,
  name: string,
  conclusion: string | null = 'success',
  appId = GITHUB_ACTIONS_APP_ID,
  slug = appId === GITHUB_ACTIONS_APP_ID ? 'github-actions' : 'another-app',
): CheckRun => ({
  id,
  name,
  head_sha: head,
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
  app: { id: appId, slug },
});

/** The check names a pass read check runs of. */
const checkNamesRead = (reads: readonly string[]) =>
  reads
    .filter((path) => path.includes('/check-runs?'))
    .map((path) => new URLSearchParams(path.split('?')[1]).get('check_name')!);

/**
 * A fake GitHub for one watched repository's draft pull request (#41) and an
 * empty listing for any other: the head's check runs and commit statuses, and
 * a Draft workflow only while `draftWorkflow` is set.
 */
function fixture(
  notices: Notices,
  project: ProjectModule,
  checkRequest: CheckRequestSettings | null = null,
) {
  const repo = project.PRODUCT.repo;
  const root = testTempDir('pr-check-own-');
  const tickCreated = new Date(Date.now() - 180000).toISOString();
  const stateFile = join(root, 'notices.json');
  const told: string[] = [];
  const output: string[] = [];
  const github = {
    checkRuns: [] as CheckRun[],
    statuses: [] as { context: string; state: string }[],
    /** The project's repository has a Draft workflow with one green run. */
    draftWorkflow: false,
    /** gh's error output for the Draft workflow's runs, in place of its answer. */
    draftError: undefined as string | undefined,
    /** A check whose check runs GitHub says do not fit on the page. */
    overflow: undefined as string | undefined,
  };
  const reads: string[] = [];
  const answer = (value: unknown) => ({
    stdout: JSON.stringify(value),
    stderr: '',
    code: 0,
  });
  const notFound = {
    stdout: '{"message":"Not Found","status":"404"}',
    stderr: 'gh: Not Found (HTTP 404)\n{"message":"Not Found"}',
    code: 1,
  };
  const pull = {
    number,
    state: 'open',
    draft: true,
    mergeable: true,
    title: 'A draft',
    body: `<!-- factory-owner: ${owner} -->`,
    labels: [],
    base: { sha: 'b'.repeat(40), ref: 'main', repo: { full_name: repo } },
    head: { sha: head, ref: branch, repo: { full_name: repo } },
  };
  const openPulls = [pull];
  const run = vi.fn<Runner>((command, args) => {
    expect(command).toBe('gh');
    const path = args[1]!;
    reads.push(path);
    if (path === 'rate_limit') return answer({ resources: {} });
    if (!path.startsWith(`repos/${repo}/`))
      return path.includes('/pulls?state=open&')
        ? answer([])
        : { stdout: '', stderr: `unexpected call ${path}`, code: 1 };
    const at = path.slice(`repos/${repo}/`.length);
    if (at === 'actions/jobs/543')
      return answer({
        id: 543,
        name: project.PRODUCT.queueChecks[0],
        run_id: 68,
        conclusion: 'failure',
        started_at: new Date(Date.now() - 60000).toISOString(),
        steps: [{ name: 'Test', conclusion: 'failure' }],
      });
    if (at === 'actions/runs/68')
      return answer({
        created_at: tickCreated,
        run_started_at: new Date(Date.now() - 75000).toISOString(),
      });
    if (at.startsWith('check-runs/543/annotations'))
      return answer([
        { annotation_level: 'failure', message: 'Out of memory' },
      ]);
    if (at.startsWith('commits?sha=')) {
      const query = new URLSearchParams(at.split('?')[1]);
      if (query.get('until') !== tickCreated) throw new Error('wrong boundary');
      return answer([
        { sha: 'f'.repeat(40), commit: { committer: { date: tickCreated } } },
      ]);
    }
    if (at === 'pulls/' + number + '/files?per_page=100')
      return answer([{ filename: 'src/action.ts' }]);
    if (at === 'pulls/' + number + '/commits?per_page=100')
      return answer([{ sha: head }]);
    if (at.startsWith('pulls?state=open&')) return answer(openPulls);
    const current = openPulls.find((pr) => at === `pulls/${pr.number}`);
    if (current) return answer(current);
    const commit = openPulls.find((pr) =>
      at.startsWith(`commits/${pr.head.sha}/check-runs?`),
    );
    if (commit) {
      const query = new URLSearchParams(at.split('?')[1]);
      const app = query.get('app_id');
      const listed = github.checkRuns.filter(
        (one) =>
          one.head_sha === commit.head.sha &&
          one.name === query.get('check_name') &&
          (app === null || String(one.app.id) === app),
      );
      return answer({
        check_runs: listed,
        total_count:
          listed.length + (query.get('check_name') === github.overflow ? 1 : 0),
      });
    }
    if (
      openPulls.some(
        (pr) => at === `commits/${pr.head.sha}/status?per_page=100`,
      )
    )
      return answer({ statuses: github.statuses });
    if (at.startsWith('actions/workflows/draft-checks.yml/runs?')) {
      if (github.draftError)
        return { stdout: '', stderr: github.draftError, code: 1 };
      if (!github.draftWorkflow) return notFound;
      const query = new URLSearchParams(at.split('?')[1]);
      const runs =
        query.get('event') === 'pull_request'
          ? [
              {
                id: 9001,
                path: '.github/workflows/draft-checks.yml',
                run_attempt: 1,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
                head_sha: head,
                head_branch: branch,
                head_repository: { full_name: repo },
                pull_requests: [{ number }],
              },
            ]
          : [];
      return answer({ workflow_runs: runs, total_count: runs.length });
    }
    if (at === 'actions/runs/9001/attempts/1/jobs?per_page=100')
      return answer({
        jobs: [
          { name: 'Draft checks', status: 'completed', conclusion: 'success' },
        ],
        total_count: 1,
      });
    return { stdout: '', stderr: `unexpected call ${path}`, code: 1 };
  });
  const rule = vi.fn(() => true);
  const tick = (paths?: ReturnType<typeof factoryPaths>) =>
    notices.prCheckNotices({
      paths,
      budgetRulings: rule,
      run,
      stateFile,
      owners: new Set([owner]),
      notify: (_, message) => {
        told.push(message);
        return true;
      },
      notifyLead: () => true,
      out: (line) => output.push(line),
      checkRequest,
    });
  const green = () =>
    notices.draftChecksGreen(
      run,
      stateFile,
      { number, headRefOid: head, headRefName: branch },
      checkRequest,
    );
  return {
    github,
    green,
    output,
    reads,
    tick,
    told,
    openPulls,
    rule,
    run,
    stateFile,
    root,
  };
}

describe("the example project's file, whose repository has no Draft workflow", () => {
  const checks = exampleProject.PRODUCT.queueChecks;
  const repo = exampleProject.PRODUCT.repo;
  const subject = `${repo}#${number}`;
  const allGreen = (first = 100) =>
    checks.map((name, i) => checkRun(first + i, name));

  test('only the watcher probes a missing workflow and rulings start when it appears', () => {
    const { github, reads, tick, told, output, rule, run, stateFile, root } =
      fixture(exampleNotices, exampleProject);
    rule.mockImplementation(() =>
      budgetRulings({
        run,
        deliveries: stateFile,
        stateFile: join(root, 'budget-rulings.json'),
        now: new Date(),
        out: (line) => output.push(line),
      }),
    );
    github.checkRuns = allGreen();
    const probes = () =>
      reads.filter((path) =>
        path.includes('/actions/workflows/draft-checks.yml/runs?'),
      );
    for (let pass = 1; pass <= 3; pass++) {
      expect(tick()).toBe(true);
      expect(probes()).toHaveLength(pass);
      expect(output).toEqual([]);
    }
    expect(told).toHaveLength(1);
    github.draftWorkflow = true;
    expect(tick()).toBe(true);
    expect(probes()).toHaveLength(5);
    expect(probes().at(-1)).toContain(`event=pull_request&head_sha=${head}`);
    expect(told).toHaveLength(1);
  });

  test('a conflict-only read after a fallback cannot enable rulings', () => {
    const { github, reads, tick, openPulls, rule } = fixture(
      exampleNotices,
      exampleProject,
    );
    github.checkRuns = allGreen();
    expect(tick()).toBe(true);
    reads.length = 0;
    const draft = openPulls[0]!;
    openPulls.unshift({
      ...draft,
      number: number + 1,
      head: { ...draft.head, sha: 'a'.repeat(40), ref: 'platform-b/issue-8' },
    });
    expect(tick()).toBe(true);
    expect(reads).toContain(`repos/${repo}/pulls/${number}`);
    expect(
      reads.filter((path) => path.includes('/actions/workflows/')),
    ).toHaveLength(1);
    expect(rule).not.toHaveBeenCalled();
  });

  test('a failed ruling fails the pass and a thrown error is reported', () => {
    const { github, tick, rule, output } = fixture(
      exampleNotices,
      exampleProject,
    );
    github.draftWorkflow = true;
    rule.mockReturnValueOnce(false).mockImplementationOnce(() => {
      throw new Error('read failed');
    });
    expect(tick()).toBe(false);
    expect(output).toEqual([]);
    expect(tick()).toBe(false);
    expect(output).toEqual(['budget-rulings: the pass failed']);
    expect(rule).toHaveBeenCalledTimes(2);
  });

  test('the example requires more than one check and leaves the factory its own repository', () => {
    expect(checks.length).toBeGreaterThan(1);
    expect(exampleProject.sharedRepository()).toBe(false);
  });

  test('a head is told green once every required check passed, and once only', () => {
    const { github, output, tick, told } = fixture(
      exampleNotices,
      exampleProject,
    );
    // One check still to report: no result yet.
    github.checkRuns = allGreen().slice(1);
    expect(tick()).toBe(true);
    expect(told).toEqual([]);

    github.checkRuns = allGreen();
    expect(tick()).toBe(true);
    expect(output).toEqual([]);
    expect(told).toEqual([
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    ]);
    expect(tick()).toBe(true);
    expect(told).toHaveLength(1);
  });

  test('a required check instead of a workflow reads the creation of the job run even when it waited past a landing', () => {
    const { github, tick, reads, root } = fixture(
      exampleNotices,
      exampleProject,
    );
    github.checkRuns = [
      ...allGreen().slice(1),
      checkRun(543, checks[0]!, 'failure'),
    ];
    expect(tick(factoryPaths({ FACTORY_HOME: root }))).toBe(true);
    expect(reads).toContain('repos/' + repo + '/actions/runs/68');
    expect(readFileSync(join(root, 'shared-checks.json'), 'utf8')).toContain(
      'f'.repeat(40),
    );
  });
  test("a failed check is told red with its run, and the rerun's green after it", () => {
    const { github, tick, told } = fixture(exampleNotices, exampleProject);
    const [first] = checks;
    github.checkRuns = [
      ...allGreen().slice(1),
      checkRun(200, first!, 'failure'),
    ];
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in ${first} (failure). https://github.com/${repo}/runs/200`,
    ]);
    expect(tick()).toBe(true);
    expect(told).toHaveLength(1);

    // The newest run of the check counts: its rerun passed.
    github.checkRuns.push(checkRun(300, first!));
    expect(tick()).toBe(true);
    expect(told.slice(1)).toEqual([
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    ]);
  });

  test('a failure is told while another check runs, naming it; a cancelled check waits for it', () => {
    const { github, tick, told } = fixture(exampleNotices, exampleProject);
    const [first, second, third] = checks;
    github.checkRuns = [
      checkRun(100, first!, 'cancelled'),
      checkRun(101, second!, null),
      checkRun(102, third!),
    ];
    expect(tick()).toBe(true);
    expect(told).toEqual([]);

    github.checkRuns[0] = checkRun(100, first!, 'failure');
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in ${first} (failure). ${second} is still running on this head, and a green from it is reported too. https://github.com/${repo}/runs/100`,
    ]);
  });

  test("a check no app is named for counts from the head's commit status too", () => {
    const { github, reads, tick, told } = fixture(
      exampleNotices,
      exampleProject,
    );
    const [first] = checks;
    github.checkRuns = allGreen().slice(1);
    github.statuses = [{ context: first!, state: 'error' }];
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in ${first} (error). https://github.com/${repo}/pull/${number}/checks`,
    ]);
    github.statuses = [{ context: first!, state: 'success' }];
    expect(tick()).toBe(true);
    expect(told.at(-1)).toBe(
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    );
    expect(reads.filter((path) => path.includes('/status?'))).toHaveLength(2);

    // A head whose every check has a check run reads no statuses.
    const runsOnly = fixture(exampleNotices, exampleProject);
    runsOnly.github.checkRuns = allGreen();
    expect(runsOnly.tick()).toBe(true);
    expect(runsOnly.told).toHaveLength(1);
    expect(runsOnly.reads.some((path) => path.includes('/status?'))).toBe(
      false,
    );
  });

  test('the review-ready read takes the same required checks for a green head', () => {
    const { github, green } = fixture(exampleNotices, exampleProject);
    github.checkRuns = allGreen().slice(1);
    expect(green()).toBe(false);
    github.checkRuns = allGreen();
    expect(green()).toBe(true);
  });

  test('a cancelled check with nothing else running is told red at once', () => {
    const { github, tick, told } = fixture(exampleNotices, exampleProject);
    const [first] = checks;
    github.checkRuns = [
      ...allGreen().slice(1),
      checkRun(200, first!, 'cancelled'),
    ];
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in ${first} (cancelled). https://github.com/${repo}/runs/200`,
    ]);
  });

  test("an ending outside GitHub's own shape reaches the notice only as unknown", () => {
    const { github, tick, told } = fixture(exampleNotices, exampleProject);
    const [first, second] = checks;
    github.checkRuns = [
      checkRun(200, first!, 'failure; see https://example.com/x'),
      ...allGreen().slice(2),
    ];
    github.statuses = [{ context: second!, state: 'ERROR' }];
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in ${first} (unknown) and ${second} (unknown). https://github.com/${repo}/runs/200`,
    ]);
  });

  test('a check with more runs than one page holds gives no result and is logged', () => {
    const { github, green, output, tick, told } = fixture(
      exampleNotices,
      exampleProject,
    );
    github.checkRuns = allGreen();
    github.overflow = checks[0];
    expect(tick()).toBe(false);
    expect(told).toEqual([]);
    expect(output).toEqual([
      `pr-check-notices: ${subject}: could not verify and report checks: ${checks[0]} has more check runs on the head than one page holds`,
    ]);
    expect(green()).toBe(false);
  });

  test.each([
    ['HTTP 502', 'gh: HTTP 502: Bad Gateway\n{"message":"Bad Gateway"}'],
    [
      'HTTP 403',
      'gh: Resource not accessible by integration (HTTP 403)\n{"message":"Forbidden"}',
    ],
  ])(
    'any other error reading the Draft runs (%s) fails the check and reads no required checks',
    (_, error) => {
      const { github, green, output, reads, tick, told } = fixture(
        exampleNotices,
        exampleProject,
      );
      github.checkRuns = allGreen();
      github.draftError = error;
      expect(tick()).toBe(false);
      expect(told).toEqual([]);
      expect(output).toHaveLength(1);
      expect(output[0]).toMatch(
        new RegExp(
          `^pr-check-notices: ${subject}: could not verify and report checks: gh api repos/${repo}/actions/workflows/draft-checks\\.yml/runs`,
        ),
      );
      expect(green()).toBe(false);
      expect(
        checkNamesRead(reads).filter((name) => checks.includes(name)),
      ).toEqual([]);
    },
  );

  test('under a check request, a green waits for the requested checks to run and pass', () => {
    const request: CheckRequestSettings = {
      kind: 'label',
      label: 'run-heavy',
      checks: ['Heavy suite', checks[0]!],
    };
    const { github, green, reads, tick, told } = fixture(
      exampleNotices,
      exampleProject,
      request,
    );
    // A push's cheap run: the required checks passed, the requested ones
    // skipped, and one of them is also a required check.
    github.checkRuns = [
      ...allGreen().slice(1),
      checkRun(100, checks[0]!, 'skipped'),
      checkRun(101, 'Heavy suite', 'skipped'),
    ];
    expect(tick()).toBe(true);
    expect(told).toEqual([]);
    expect(green()).toBe(false);
    expect(checkNamesRead(reads)).toContain('Heavy suite');

    // The requested run.
    github.checkRuns.push(
      checkRun(300, checks[0]!),
      checkRun(301, 'Heavy suite', null),
    );
    expect(tick()).toBe(true);
    expect(told).toEqual([]);
    github.checkRuns[github.checkRuns.length - 1] = checkRun(
      301,
      'Heavy suite',
    );
    expect(green()).toBe(true);
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    ]);

    // A requested check that failed is red.
    const red = fixture(exampleNotices, exampleProject, request);
    red.github.checkRuns = [
      ...allGreen(),
      checkRun(400, 'Heavy suite', 'failure'),
    ];
    expect(red.tick()).toBe(true);
    expect(red.told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in Heavy suite (failure). https://github.com/${repo}/runs/400`,
    ]);
  });

  test("a repository with a Draft workflow keeps today's Draft checks notice and reads no check runs", () => {
    const { github, reads, tick, told } = fixture(
      exampleNotices,
      exampleProject,
    );
    github.draftWorkflow = true;
    // The required checks would read red: the Draft workflow's run is read.
    github.checkRuns = [checkRun(100, checks[0]!, 'failure')];
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Draft checks green for ${subject} at ${head}. https://github.com/${repo}/actions/runs/9001`,
    ]);
    expect(
      checkNamesRead(reads).filter((name) => checks.includes(name)),
    ).toEqual([]);
  });
});

describe('a starter project file, whose pull requests land in its own repository on its own CI', () => {
  const repo = 'acme/tools';
  const subject = `${repo}#${number}`;
  let notices: Notices;
  let project: ProjectModule;
  const saved = process.env.FACTORY_PRODUCT_DIR;

  beforeAll(async () => {
    const checkout = projectFixture(
      testTempDir('pr-check-starter-'),
      starterProjectFile({
        repo,
        base: 'main',
        preset: 'solo',
        roles: ['platform'],
        checks: ['CI result'],
      }),
    );
    process.env.FACTORY_PRODUCT_DIR = checkout;
    vi.resetModules();
    project = await import('../project.ts');
    notices = await import('../pr-check-notices.ts');
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.FACTORY_PRODUCT_DIR;
    else process.env.FACTORY_PRODUCT_DIR = saved;
    vi.resetModules();
  });

  test('the starter file lands on its own repository, gated by its one check', () => {
    expect(project.PRODUCT.repo).toBe(repo);
    expect(project.sharedRepository()).toBe(true);
    expect(project.FACTORY.requiredChecks.map(({ name }) => name)).toEqual([
      'CI result',
    ]);
  });

  test('inspecting a green draft for conflicts keeps the next PR on required checks', () => {
    const { github, reads, tick, told, openPulls, rule } = fixture(
      notices,
      project,
    );
    github.checkRuns = [checkRun(500, 'CI result')];
    expect(tick()).toBe(true);
    expect(told).toHaveLength(1);
    reads.length = 0;
    const first = openPulls[0]!;
    const second = {
      ...first,
      number: number + 1,
      head: { ...first.head, sha: 'a'.repeat(40), ref: 'platform-b/issue-8' },
    };
    openPulls.push(second);
    github.checkRuns.push({
      ...checkRun(501, 'CI result', 'failure'),
      head_sha: second.head.sha,
    });
    expect(tick()).toBe(true);
    expect(rule).not.toHaveBeenCalled();
    expect(reads).toContain(`repos/${repo}/pulls/${number}`);
    expect(reads.some((path) => path.includes('/actions/workflows/'))).toBe(
      false,
    );
    expect(reads.filter((path) => path.includes('/check-runs?'))).toEqual([
      expect.stringContaining(`commits/${second.head.sha}/check-runs?`),
    ]);
    expect(told).toHaveLength(2);
    expect(told[1]).toBe(
      `Required checks red for ${repo}#${second.number} at ${second.head.sha}. Failed in CI result (failure). https://github.com/${repo}/runs/501`,
    );
  });

  test('its head is told green from its CI result, once, and red from a failed one', () => {
    const { github, output, reads, tick, told } = fixture(notices, project);
    github.checkRuns = [checkRun(500, 'CI result', null)];
    expect(tick()).toBe(true);
    expect(told).toEqual([]);

    github.checkRuns = [checkRun(500, 'CI result')];
    expect(tick()).toBe(true);
    expect(output).toEqual([]);
    expect(told).toEqual([
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    ]);
    expect(tick()).toBe(true);
    expect(told).toHaveLength(1);
    // Factory CI's workflow, which this repository does not run, is never read.
    expect(reads.some((path) => path.includes('/actions/workflows/'))).toBe(
      false,
    );

    const red = fixture(notices, project);
    red.github.checkRuns = [checkRun(600, 'CI result', 'failure')];
    expect(red.tick()).toBe(true);
    expect(red.told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in CI result (failure). https://github.com/${repo}/runs/600`,
    ]);
  });

  test("only the merge job's app counts: another app's check of the same name is not the head's", () => {
    const { github, green, tick, told } = fixture(notices, project);
    github.checkRuns = [
      checkRun(700, 'CI result', 'success', 99),
      // The app's id with another slug is not the app the merge job reads.
      checkRun(710, 'CI result', 'success', GITHUB_ACTIONS_APP_ID, 'other'),
    ];
    expect(tick()).toBe(true);
    expect(told).toEqual([]);
    expect(green()).toBe(false);

    github.checkRuns.push(checkRun(650, 'CI result'));
    expect(green()).toBe(true);
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    ]);
  });

  test('under a check request, its green waits for the requested checks to run and pass', () => {
    const request: CheckRequestSettings = {
      kind: 'label',
      label: 'run-heavy',
      checks: ['Heavy suite', 'CI result'],
    };
    const { github, green, tick, told } = fixture(notices, project, request);
    // A push's cheap run: both skipped, CI result being a requested check too.
    github.checkRuns = [
      checkRun(900, 'CI result', 'skipped'),
      checkRun(901, 'Heavy suite', 'skipped'),
    ];
    expect(tick()).toBe(true);
    expect(told).toEqual([]);
    expect(green()).toBe(false);

    // The required check passed, the requested one has not run.
    github.checkRuns.push(checkRun(910, 'CI result'));
    expect(tick()).toBe(true);
    expect(told).toEqual([]);
    expect(green()).toBe(false);

    github.checkRuns.push(checkRun(911, 'Heavy suite'));
    expect(green()).toBe(true);
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks green for ${subject} at ${head}. https://github.com/${repo}/pull/${number}/checks`,
    ]);
  });

  test('a skipped CI result is red, since the merge job lands only on a success', () => {
    const { github, tick, told } = fixture(notices, project);
    github.checkRuns = [checkRun(800, 'CI result', 'skipped')];
    expect(tick()).toBe(true);
    expect(told).toEqual([
      `Required checks red for ${subject} at ${head}. Failed in CI result (skipped). https://github.com/${repo}/runs/800`,
    ]);
  });
});

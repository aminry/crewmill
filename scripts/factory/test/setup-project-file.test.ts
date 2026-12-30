import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PRESET_REVIEW_POLICY } from '../project-defaults.ts';
import { loadProjectFile } from '../project-file.ts';
import type { RunResult, Runner } from '../runner.ts';
import { makeChange, previewChange, readOnlyRunner } from '../setup/changes.ts';
import {
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState, setupStatePath } from '../setup/state-file.ts';
import type {
  Change,
  Question,
  SetupContext,
  SetupStep,
} from '../setup/step.ts';
import {
  code,
  createProjectFileStep,
  ONBOARD_BRANCH,
  starterAgentRules,
  starterAreasIndex,
  starterProjectFile,
} from '../setup/steps/project-file.ts';
import { createProjectStep } from '../setup/steps/project.ts';
import { fixtureGit, projectFixture } from './project-fixture.ts';

const REPO = 'acme/shop';
const ACTIONS = 15368;

interface CheckRun {
  name: string;
  appId: number;
  /** The workflow file that ran it: `.github/workflows/ci.yml` when left out. */
  path?: string;
}

/** One check suite per workflow path on a commit, as GitHub Actions makes them. */
const suiteOf = (sha: string, path: string) =>
  createHash('sha1').update(`${sha} ${path}`).digest().readUInt32BE(0);
const pathOf = (check: CheckRun) => check.path ?? '.github/workflows/ci.yml';

interface MockPull {
  number: number;
  fork?: boolean;
  branch: string;
  head: string;
  state: 'open' | 'closed';
  draft: boolean;
}

interface Write {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

const blobSha = (content: string) =>
  createHash('sha1').update(`blob ${content.length}\0${content}`).digest('hex');

/**
 * A GitHub with one repository: commits as file snapshots, branches, pull
 * requests, check runs and labels, answering the calls the steps make and
 * recording every write.
 */
function mockGitHub(
  options: {
    files?: Record<string, string>;
    checks?: CheckRun[];
    /** Check runs on the default branch's head, besides the pull request's. */
    mainChecks?: CheckRun[];
    labels?: string[];
    push?: boolean;
    archived?: boolean;
    empty?: boolean;
    /** Paths the default branch has as links to a file. */
    symlinks?: string[];
    pulls?: { number: number; checks: CheckRun[]; fork?: boolean }[];
  } = {},
) {
  let counter = 0;
  const nextSha = () => (++counter).toString(16).padStart(40, 'c');
  const commits = new Map<string, Map<string, string>>();
  const branches = new Map<string, string>();
  const checkRuns = new Map<string, CheckRun[]>();
  const pulls: MockPull[] = [];
  const writes: Write[] = [];
  const reads: string[] = [];
  const commit = (files: Map<string, string>) => {
    const sha = nextSha();
    commits.set(sha, files);
    return sha;
  };
  if (!options.empty) {
    const main = commit(
      new Map(
        Object.entries(
          options.files ?? {
            'README.md': '# Shop\n',
            '.github/workflows/ci.yml': 'name: CI\n',
          },
        ),
      ),
    );
    branches.set('main', main);
    checkRuns.set(main, options.mainChecks ?? []);
    for (const pull of options.pulls ?? [
      {
        number: 7,
        checks: options.checks ?? [{ name: 'CI result', appId: ACTIONS }],
      },
    ]) {
      const head = commit(new Map(commits.get(main)!));
      pulls.push({
        number: pull.number,
        fork: pull.fork,
        branch: `topic-${pull.number}`,
        head,
        state: 'closed',
        draft: false,
      });
      checkRuns.set(head, pull.checks);
    }
  }
  const labels = options.labels ?? ['bug'];
  const ok = (value: unknown): RunResult => ({
    code: 0,
    stdout: JSON.stringify(value),
    stderr: '',
  });
  const fail = (status: number, message = 'Not Found'): RunResult => ({
    code: 1,
    stdout: '',
    stderr: `gh: ${message} (HTTP ${status})\n`,
  });
  const resolve = (ref: string) =>
    branches.get(ref) ?? (commits.has(ref) ? ref : undefined);

  const run: Runner = (command, args, runOptions) => {
    if (command !== 'gh' || args[0] !== 'api')
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    let method = 'GET';
    let target = '';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--method') method = args[++i]!;
      else if (args[i] === '--input') i++;
      else target = args[i]!;
    }
    const url = new URL(`https://api.github.com/${target}`);
    const query = url.searchParams;
    const rest = decodeURIComponent(url.pathname).replace(`/repos/${REPO}`, '');
    const body = runOptions?.input
      ? (JSON.parse(runOptions.input) as Record<string, unknown>)
      : {};
    if (method === 'GET') reads.push(target);
    else writes.push({ method, path: target, body });

    if (rest === '' && method === 'GET')
      return ok({
        full_name: REPO,
        default_branch: 'main',
        owner: { type: 'User' },
        visibility: 'public',
        archived: options.archived === true,
        permissions: {
          admin: options.push !== false,
          push: options.push !== false,
        },
      });
    if (rest === '/branches/main') {
      const sha = branches.get('main');
      return sha
        ? ok({ name: 'main', commit: { sha } })
        : fail(404, 'Branch not found');
    }
    const contents = /^\/contents(?:\/(.*))?$/.exec(rest);
    if (contents && method === 'GET') {
      const files = commits.get(resolve(query.get('ref') ?? 'main') ?? '');
      if (!files) return fail(404);
      const path = contents[1] ?? '';
      const text = files.get(path);
      if (text !== undefined)
        return ok({
          type: 'file',
          sha: blobSha(text),
          encoding: 'base64',
          content: Buffer.from(text).toString('base64'),
        });
      const prefix = path ? `${path}/` : '';
      const names = [
        ...new Set(
          [...files.keys()]
            .filter((file) => file.startsWith(prefix))
            .map((file) => file.slice(prefix.length).split('/')[0]!),
        ),
      ];
      if (!names.length) return fail(404);
      return ok(
        names.map((name) => ({
          name,
          type: options.symlinks?.includes(prefix + name)
            ? 'symlink'
            : files.has(prefix + name)
              ? 'file'
              : 'dir',
        })),
      );
    }
    if (contents && method === 'PUT') {
      const path = contents[1]!;
      const branch = String(body.branch);
      const head = branches.get(branch);
      if (!head) return fail(404, 'Branch not found');
      const files = new Map(commits.get(head)!);
      const current = files.get(path);
      if (current !== undefined && body.sha !== blobSha(current))
        return fail(409, 'does not match');
      if (current === undefined && body.sha !== undefined) return fail(422);
      files.set(
        path,
        Buffer.from(String(body.content), 'base64').toString('utf8'),
      );
      branches.set(branch, commit(files));
      return ok({ content: { path } });
    }
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (ref) {
      const sha = branches.get(ref[1]!);
      return sha
        ? ok({ ref: `refs/heads/${ref[1]}`, object: { sha } })
        : fail(404);
    }
    if (rest === '/git/refs' && method === 'POST') {
      const name = String(body.ref).replace('refs/heads/', '');
      if (branches.has(name)) return fail(422, 'Reference already exists');
      branches.set(name, String(body.sha));
      return ok({ ref: body.ref });
    }
    const compare = /^\/compare\/(.+)\.\.\.(.+)$/.exec(rest);
    if (compare) {
      const a = commits.get(resolve(compare[1]!)!)!;
      const b = commits.get(resolve(compare[2]!)!)!;
      const changed = [...new Set([...a.keys(), ...b.keys()])].filter(
        (file) => a.get(file) !== b.get(file),
      );
      // As GitHub does: a file gone from one path and new at another with
      // the same text is one rename entry, listed under its new path.
      const entries: { filename: string; previous_filename?: string }[] = [];
      const renamedFrom = new Set<string>();
      for (const file of changed.filter((one) => b.has(one) && !a.has(one))) {
        const from = changed.find(
          (old) =>
            a.has(old) &&
            !b.has(old) &&
            !renamedFrom.has(old) &&
            a.get(old) === b.get(file),
        );
        if (from) renamedFrom.add(from);
        entries.push({
          filename: file,
          ...(from ? { previous_filename: from } : {}),
        });
      }
      for (const file of changed)
        if (
          a.has(file) &&
          !renamedFrom.has(file) &&
          !entries.some((entry) => entry.filename === file)
        )
          entries.push({ filename: file });
      return ok({ files: entries });
    }
    if (rest === '/pulls' && method === 'GET') {
      const head = query.get('head');
      const rows = pulls
        .filter((pull) => query.get('state') === 'all' || pull.state === 'open')
        .filter((pull) => !head || head === `acme:${pull.branch}`)
        .reverse();
      return ok(
        rows.slice(0, Number(query.get('per_page') ?? 30)).map((pull) => ({
          number: pull.number,
          draft: pull.draft,
          head: {
            sha: pull.head,
            ref: pull.branch,
            repo: { full_name: pull.fork ? 'outsider/shop' : REPO },
          },
        })),
      );
    }
    if (rest === '/pulls' && method === 'POST') {
      const branch = String(body.head);
      const head = branches.get(branch);
      if (!head) return fail(422, 'head missing');
      const number = Math.max(0, ...pulls.map((pull) => pull.number)) + 1;
      pulls.push({
        number,
        branch,
        head,
        state: 'open',
        draft: body.draft === true,
      });
      return ok({ number });
    }
    const checks = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(rest);
    if (checks)
      return ok({
        check_runs: (checkRuns.get(checks[1]!) ?? []).map((check) => ({
          name: check.name,
          app: { id: check.appId },
          check_suite: { id: suiteOf(checks[1]!, pathOf(check)) },
        })),
      });
    if (rest === '/actions/runs') {
      const sha = query.get('head_sha')!;
      const paths = new Set(
        (checkRuns.get(sha) ?? [])
          .filter((check) => check.appId === ACTIONS)
          .map(pathOf),
      );
      return ok({
        workflow_runs: [...paths].map((path) => ({
          path,
          check_suite_id: suiteOf(sha, path),
        })),
      });
    }
    if (rest === '/labels') return ok(labels.map((name) => ({ name })));
    throw new Error(`unexpected gh api ${method} ${target}`);
  };
  return {
    run,
    writes,
    reads,
    branches,
    commits,
    pulls,
    fileOn: (branch: string, path: string) =>
      commits.get(branches.get(branch)!)?.get(path),
    /** Merge a pull request: the default branch takes its head's files. */
    merge(number: number) {
      const pull = pulls.find((one) => one.number === number)!;
      pull.state = 'closed';
      branches.set('main', commit(new Map(commits.get(pull.head)!)));
    },
  };
}

function harness(
  run: Runner,
  options: {
    interactive?: boolean;
    typed?: string[];
    home?: string;
    /** The factory setup runs from, when not this checkout: the npm package's copy. */
    factoryRoot?: string;
  } = {},
) {
  const home = options.home ?? testTempDir('setup-project-file-');
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const shown: Question[] = [];
  const typed = [...(options.typed ?? [])];
  const people: Change[] = [];
  // No product checkout: the repository comes from the answers.
  const checkout = join(home, 'no-checkout');
  const steps: SetupStep[] = [
    createProjectStep({ checkout }) as SetupStep,
    createProjectFileStep({
      checkout,
      ...(options.factoryRoot ? { factoryRoot: options.factoryRoot } : {}),
    }) as SetupStep,
  ];
  const io: SetupIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    interactive: options.interactive ?? false,
    ask: async (question) => {
      asked.push(question.id);
      shown.push(question);
      return typed.shift() ?? '';
    },
    confirm: async () => true,
    // As the terminal's: a manual change needs a person there.
    waitForPerson: async (change) => {
      if (!options.interactive)
        throw new Error(`setup: "${change.summary}" needs a person`);
      people.push(change);
    },
    now: () => new Date('2026-12-25T08:00:00Z'),
  };
  const deps: EngineDeps = {
    caller: { kind: 'owner' },
    steps,
    home,
    userHome: home,
    uid: 501,
    env: { FACTORY_HOME: home, FACTORY_PRODUCT_DIR: checkout },
    run,
    io,
  };
  return { deps, home, out, err, asked, shown, people };
}

const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: false,
  planJson: false,
  answers: {},
  ...overrides,
});

/** Load a project file text the way startup does: from a commit of a checkout. */
function loadAtStartup(text: string, base = 'main') {
  const dir = testTempDir('setup-project-file-checkout-');
  fixtureGit(dir, 'init', '--quiet', '-b', base);
  mkdirSync(join(dir, '.factory'), { recursive: true });
  writeFileSync(join(dir, '.factory/project.yml'), text);
  fixtureGit(dir, 'add', '.');
  fixtureGit(dir, 'commit', '--quiet', '-m', 'project file');
  const commit = fixtureGit(dir, 'rev-parse', 'HEAD');
  return loadProjectFile(
    dir,
    { branch: base, commit },
    { unknownFields: 'reject' },
  );
}

const SOLO_FILE = starterProjectFile({
  repo: REPO,
  base: 'main',
  preset: 'solo',
  roles: ['platform'],
  checks: ['CI result'],
});

describe('the starter project file', () => {
  test('is about 20 lines for solo and loads as startup loads it', () => {
    expect(SOLO_FILE.split('\n').length).toBeLessThanOrEqual(24);
    const config = loadAtStartup(SOLO_FILE);
    expect(config.preset).toBe('solo');
    expect(config.product).toMatchObject({
      repo: REPO,
      base: 'main',
      queueChecks: ['CI result'],
    });
    expect(config.builderSeats.map((seat) => seat.role)).toEqual([
      'platform-a',
      'platform-b',
    ]);
    expect(config.review.policy).toEqual(PRESET_REVIEW_POLICY.solo);
    expect(config.landing).toEqual({ queue: { engine: 'none' } });
    expect(config.runner).toBeUndefined();
  });

  test('gives team two roles of two seats and G5 and G6, and names other rules', () => {
    const text = starterProjectFile({
      repo: REPO,
      base: 'trunk',
      preset: 'team',
      roles: ['platform', 'backend'],
      checks: ['lint', 'test: unit'],
      rules: 'CLAUDE.md',
    });
    const config = loadAtStartup(text, 'trunk');
    expect(config.builderSeats).toHaveLength(4);
    expect(config.review.policy).toEqual(PRESET_REVIEW_POLICY.team);
    expect(config.product.queueChecks).toEqual(['lint', 'test: unit']);
    expect(config.task.rules).toBe('CLAUDE.md');
    expect(text).toBe(
      starterProjectFile({
        repo: REPO,
        base: 'trunk',
        preset: 'team',
        roles: ['platform', 'backend'],
        checks: ['lint', 'test: unit'],
        rules: 'CLAUDE.md',
      }),
    );
  });
});

describe('project and project-file setup steps', () => {
  test('from the npm package, the onboarding pull request names the package command and no registry package', async () => {
    const gh = mockGitHub();
    const h = harness(gh.run, {
      interactive: true,
      typed: ['', '', ''],
      factoryRoot: testTempDir('setup-project-file-package-'),
    });
    expect(await runSetup(h.deps, options({ answers: { repo: REPO } }))).toBe(
      1,
    );
    const pull = gh.writes.at(-1)!;
    expect(`${pull.method} ${pull.path}`).toBe(`POST repos/${REPO}/pulls`);
    expect(String(pull.body.body)).toContain(
      "run setup again (the package's `crewmill setup`, the way this run was started, on a first install, else `crewmill setup`)",
    );
    expect(String(pull.body.body)).not.toMatch(/npx|npm /);
  });

  test('suggests both main health sources for a failure list check', async () => {
    const gh = mockGitHub({
      checks: [{ name: 'CI failure list', appId: ACTIONS }],
    });
    const h = harness(gh.run, { interactive: true, typed: ['', '', ''] });
    await runSetup(h.deps, options({ answers: { repo: REPO } }));
    expect(h.out.join('\n')).toContain(
      'mainHealth.sources.push.evidenceJob and mainHealth.sources.queue.evidenceJob to CI failure list',
    );
  });

  test('onboard a repository with one CI workflow with no agent session, from what they detect', async () => {
    const gh = mockGitHub();
    const h = harness(gh.run, { interactive: true, typed: ['', '', ''] });
    expect(await runSetup(h.deps, options({ answers: { repo: REPO } }))).toBe(
      1,
    );

    // Every answer is the suggestion taken with Enter: nothing else is asked.
    expect(h.asked).toEqual(['preset', 'builderRoles', 'queueChecks']);
    const output = h.out.join('\n');
    expect(output).toContain('    CI workflows: ci.yml');
    expect(output).toContain('    checks: CI result (on pull request #7)');
    expect(output).toContain(
      'agent rules: none (a starter AGENTS.md is proposed)',
    );
    // The preview shows each file as a diff before anything is made.
    expect(output).toContain(
      `  2. commit .factory/project.yml to ${REPO} branch ${ONBOARD_BRANCH}: the starter project file (preset solo)`,
    );
    const preview = h.out.findIndex((line) =>
      line.endsWith(
        `2. commit .factory/project.yml to ${REPO} branch ${ONBOARD_BRANCH}: the starter project file (preset solo)`,
      ),
    );
    expect(h.out.slice(preview + 1, preview + 4)).toEqual([
      "       message: Add the factory's project file",
      '       --- (new file)',
      "       +# The factory's settings for this repository.",
    ]);
    expect(h.out).toContain('       +preset: solo');

    // Only GitHub calls: no agent session, no other program.
    expect(gh.writes.map((write) => `${write.method} ${write.path}`)).toEqual([
      `POST repos/${REPO}/git/refs`,
      `PUT repos/${REPO}/contents/.factory/project.yml`,
      `PUT repos/${REPO}/contents/AGENTS.md`,
      `PUT repos/${REPO}/contents/docs/agents/README.md`,
      `POST repos/${REPO}/pulls`,
    ]);
    expect(gh.fileOn(ONBOARD_BRANCH, '.factory/project.yml')).toBe(SOLO_FILE);
    expect(gh.fileOn(ONBOARD_BRANCH, 'AGENTS.md')).toBe(
      starterAgentRules(['CI result']),
    );
    expect(gh.fileOn(ONBOARD_BRANCH, 'docs/agents/README.md')).toBe(
      starterAreasIndex(),
    );
    const pull = gh.writes.at(-1)!.body;
    expect(pull).toMatchObject({
      title: 'Put this repository under the factory',
      head: ONBOARD_BRANCH,
      base: 'main',
    });
    expect(String(pull.body)).toContain('`CI result` passes on it');
    expect(String(pull.body)).toContain(
      'run setup again (`scripts/setup.sh` on a first install, else `crewmill setup`)',
    );

    // The run stops at the open pull request, with the fix to apply.
    expect(output).toContain(
      `  FAILED onboarding pull request: Review and merge https://github.com/${REPO}/pull/8, then run crewmill setup again`,
    );
    expect(output).toContain('  project file: valid on pull request #8');
    expect(h.err).toEqual([
      'setup: stopped at project-file: onboarding pull request failed; fix it and run crewmill setup again',
    ]);
    expect(loadSetupState(h.home).answers).toEqual({
      repo: REPO,
      preset: 'solo',
      builderRoles: ['platform'],
      queueChecks: ['CI result'],
    });

    // Run again: the pull request is open, so nothing is written or asked.
    const again = harness(gh.run, { home: h.home });
    const before = gh.writes.length;
    expect(await runSetup(again.deps, options({ yes: true }))).toBe(1);
    expect(gh.writes).toHaveLength(before);
    expect(again.asked).toEqual([]);

    // Once it is merged, the file is on the default branch and left alone.
    gh.merge(8);
    const merged = harness(gh.run, { home: h.home });
    expect(await runSetup(merged.deps, options({ yes: true }))).toBe(0);
    expect(gh.writes).toHaveLength(before);
    expect(merged.out).toContain(
      '    project file: .factory/project.yml on main is valid (preset solo); left alone',
    );
    expect(merged.out).toContain('  project-file: done');
  });

  test('take every answer from an answers file with --yes', async () => {
    const gh = mockGitHub({
      files: { 'CLAUDE.md': '# Rules\n', 'docs/agents/README.md': '# Notes\n' },
      labels: ['role:web', 'role:api', 'role:reviewer', 'bug'],
      checks: [
        { name: 'test', appId: ACTIONS },
        { name: 'lint', appId: ACTIONS },
        { name: 'Other app', appId: 99 },
      ],
    });
    const h = harness(gh.run);
    const answers = {
      repo: REPO,
      preset: 'team',
      builderRoles: ['web', 'api'],
      queueChecks: ['lint', 'test'],
    };
    expect(
      await runSetup(
        h.deps,
        options({ yes: true, answers, answersFile: 'setup.yml' }),
      ),
    ).toBe(1);
    expect(h.out).toContain('    role labels: role:api, role:web');
    expect(h.out).toContain('    checks: lint, test (on pull request #7)');
    // Rules in CLAUDE.md and an index of area notes: only the project file.
    expect(gh.writes.map((write) => `${write.method} ${write.path}`)).toEqual([
      `POST repos/${REPO}/git/refs`,
      `PUT repos/${REPO}/contents/.factory/project.yml`,
      `POST repos/${REPO}/pulls`,
    ]);
    const config = loadAtStartup(
      gh.fileOn(ONBOARD_BRANCH, '.factory/project.yml')!,
    );
    expect(config.preset).toBe('team');
    expect(config.task.rules).toBe('CLAUDE.md');
    expect(config.builderSeats.map((seat) => seat.role)).toEqual([
      'web-a',
      'web-b',
      'api-a',
      'api-b',
    ]);
  });

  test('suggest the role labels, and stop a run from a file that leaves a question out', async () => {
    const gh = mockGitHub({ labels: ['role:web'], pulls: [], mainChecks: [] });
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: { repo: REPO, preset: 'solo', builderRoles: ['web'] },
          answersFile: 'setup.yml',
        }),
      ),
    ).toBe(2);
    expect(h.err).toEqual([
      'setup: question queueChecks (project-file) has no answer in setup.yml: The checks a pull request needs to pass to land',
    ]);
    expect(gh.writes).toEqual([]);

    const plan = harness(gh.run);
    expect(
      await runSetup(
        plan.deps,
        options({ planJson: true, answers: { repo: REPO, preset: 'solo' } }),
      ),
    ).toBe(0);
    const json = JSON.parse(plan.out.join('\n')) as {
      steps: {
        id: string;
        detected: { lines: string[] };
        questions: Record<string, unknown>[];
      }[];
    };
    const projectFile = json.steps.find((step) => step.id === 'project-file')!;
    expect(projectFile.detected.lines).toContain(
      'checks: none on recent pull requests or the default branch',
    );
    const questions = projectFile.questions;
    expect(questions.find((one) => one.id === 'builderRoles')).toMatchObject({
      suggestion: ['web'],
      reason: "the repository's role: labels",
      open: true,
    });
    expect(
      questions.find((one) => one.id === 'queueChecks'),
    ).not.toHaveProperty('suggestion');
  });

  test("suggest no check from a workflow GitHub runs itself, only the repository's own", async () => {
    const gh = mockGitHub({
      checks: [
        { name: 'test', appId: ACTIONS },
        {
          name: 'copilot-pull-request-reviewer',
          appId: ACTIONS,
          path: 'dynamic/copilot-pull-request-reviewer/copilot-pull-request-reviewer',
        },
      ],
    });
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({ dryRun: true, answers: { repo: REPO, preset: 'solo' } }),
      ),
    ).toBe(0);
    expect(h.out).toContain('    checks: test (on pull request #7)');

    const dynamicOnly = mockGitHub({
      pulls: [
        {
          number: 4,
          checks: [
            {
              name: 'Analyze',
              appId: ACTIONS,
              path: 'dynamic/github-code-scanning/codeql',
            },
          ],
        },
      ],
    });
    const d = harness(dynamicOnly.run);
    expect(
      await runSetup(
        d.deps,
        options({ dryRun: true, answers: { repo: REPO, preset: 'solo' } }),
      ),
    ).toBe(0);
    expect(d.out).toContain(
      '    checks: none on recent pull requests or the default branch',
    );
  });

  test("read no check names from a fork's pull request", async () => {
    const gh = mockGitHub({
      pulls: [
        { number: 5, checks: [{ name: 'CI result', appId: ACTIONS }] },
        {
          number: 6,
          fork: true,
          checks: [{ name: 'always green', appId: ACTIONS }],
        },
      ],
    });
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({ dryRun: true, answers: { repo: REPO, preset: 'solo' } }),
      ),
    ).toBe(0);
    expect(h.out).toContain('    checks: CI result (on pull request #5)');
  });

  test('read the checks of the default branch when no pull request has any', async () => {
    const gh = mockGitHub({
      pulls: [{ number: 3, checks: [] }],
      mainChecks: [{ name: 'build', appId: ACTIONS }],
    });
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({ dryRun: true, answers: { repo: REPO, preset: 'solo' } }),
      ),
    ).toBe(0);
    expect(h.out).toContain("    checks: build (on main's head)");
  });

  test.each([
    [
      '{ default: [], classes: [] }',
      'can change review.policy without any review gate',
    ],
    [
      "{ default: [g5, g6], classes: [{ name: settings, paths: [{ source: '^[.]factory/', flags: '' }], gates: [g5] }] }",
      'drops the default G6 gate',
    ],
  ])(
    'doctor identifies a repository with a weak project file class %s',
    async (config, warning) => {
      const file = SOLO_FILE.replace(
        /review:[\s\S]*$/,
        'review:\n  policy: ' + config + '\n',
      );
      const checkout = projectFixture(testTempDir('doctor-review-'), file);
      const gh = mockGitHub({ files: { '.factory/project.yml': file } });
      const h = harness(gh.run);
      h.deps.steps = [
        createProjectStep(),
        createProjectFileStep(),
      ] as SetupStep[];
      h.deps.env.FACTORY_HOME = testTempDir('doctor-review-home-');
      h.deps.env.FACTORY_PRODUCT_DIR = checkout;
      writeFileSync(
        setupStatePath(h.home),
        JSON.stringify({ version: 1, answers: { repo: REPO }, completed: [] }),
      );
      const status = await runDoctorSteps(h.deps);
      expect(status, h.out.join('\n')).toBe(0);
      const diagnostic = h.out
        .join('\n')
        .split('\n')
        .find((line) => line.includes(warning));
      expect(diagnostic).toContain(REPO);
      expect(diagnostic).toContain('.factory/project.yml');
    },
  );

  test.each(['acme/first', REPO])(
    'doctor uses the selected checkout when setup recorded %s',
    async (repo) => {
      const file =
        SOLO_FILE +
        '\nmainHealth:\n  evidenceJob: Coverage\n  checkSteps: []\n  sources:\n    push: {evidenceJob: Selected job}\n';
      const checkout = projectFixture(testTempDir('doctor-checkout-'), file);
      const gh = mockGitHub({ files: { '.factory/project.yml': file } });
      const h = harness(gh.run);
      h.deps.steps = [
        createProjectStep(),
        createProjectFileStep(),
      ] as SetupStep[];
      const project = testTempDir('doctor-selected-');
      h.deps.env.FACTORY_HOME = project;
      h.deps.env.FACTORY_PRODUCT_DIR = checkout;
      writeFileSync(
        setupStatePath(h.home),
        JSON.stringify({ version: 1, answers: { repo }, completed: [] }),
      );
      writeFileSync(
        join(project, 'main-health.json'),
        JSON.stringify({
          records: [],
          reasons: [],
          signals: [
            {
              source: 'push',
              id: 303,
              conclusion: 'failure',
              created: new Date().toISOString(),
              evidence: { job: 'Selected job', result: 'missing' },
            },
          ],
        }),
      );
      expect(await runDoctorSteps(h.deps)).toBe(0);
      const output = h.out.join('\n');
      expect(gh.reads).toContain('repos/acme/shop');
      expect(output).toContain(
        'project file: .factory/project.yml on main is valid',
      );
      expect(output).toContain('Selected job" was missing in run 303');
      expect(output).not.toContain('acme/first');
    },
  );

  test('doctor refuses a shared repository when a routed checkout is missing', async () => {
    const gh = mockGitHub();
    const h = harness(gh.run);
    h.deps.env.FACTORY_INSTALLATION_HOME = h.home;
    h.deps.env.FACTORY_HOME = testTempDir('doctor-routed-');
    writeFileSync(
      setupStatePath(h.home),
      JSON.stringify({ version: 1, answers: { repo: REPO }, completed: [] }),
    );
    expect(await runDoctorSteps(h.deps)).toBe(1);
    expect(gh.reads).toEqual([]);
  });

  test('doctor reads failure lists in the selected project home when installation state is shared', async () => {
    const file =
      SOLO_FILE +
      '\nmainHealth:\n  evidenceJob: Coverage\n  checkSteps: []\n  sources:\n    push: {evidenceJob: Evidence}\n';
    const gh = mockGitHub({ files: { '.factory/project.yml': file } });
    const h = harness(gh.run);
    const project = testTempDir('doctor-health-');
    h.deps.env.FACTORY_HOME = project;
    writeFileSync(
      setupStatePath(h.home),
      JSON.stringify({ version: 1, answers: { repo: REPO }, completed: [] }),
    );
    for (const [home, id] of [
      [project, 101],
      [h.home, 202],
    ] as const) {
      const run = {
        source: 'push',
        id,
        conclusion: 'failure',
        created: new Date().toISOString(),
        evidence: { job: 'Evidence', result: 'missing' },
      };
      writeFileSync(
        join(home, 'main-health.json'),
        JSON.stringify({ records: [], reasons: [], signals: [run] }),
      );
    }
    expect(await runDoctorSteps(h.deps)).toBe(0);
    expect(h.out.join('\n')).toContain('Evidence" was missing in run 101');
    expect(h.out.join('\n')).not.toContain('run 202');
  });

  test('doctor reports absent main health sources while passing the project file check', async () => {
    const file =
      SOLO_FILE.replace('engine: none', 'engine: github') +
      '\nmainHealth:\n  evidenceJob: Coverage\n  checkSteps: []\n';
    const gh = mockGitHub({ files: { '.factory/project.yml': file } });
    const h = harness(gh.run);
    expect(
      await runSetup(h.deps, options({ yes: true, answers: { repo: REPO } })),
    ).toBe(0);
    expect(h.out.join('\n')).toContain('mainHealth.sources.queue.evidenceJob');
  });

  test('leave a repository that has a project file alone, valid or not', async () => {
    const gh = mockGitHub({
      files: { '.factory/project.yml': SOLO_FILE, 'README.md': '# Shop\n' },
    });
    const h = harness(gh.run);
    expect(
      await runSetup(h.deps, options({ yes: true, answers: { repo: REPO } })),
    ).toBe(0);
    expect(gh.writes).toEqual([]);
    expect(h.out).toContain(
      '    project file: .factory/project.yml on main is valid (preset solo); left alone',
    );
    expect(h.out).toContain(
      '  project file: .factory/project.yml on main is valid',
    );

    const broken = mockGitHub({
      files: {
        '.factory/project.yml': SOLO_FILE.replace(
          'preset: solo',
          'preset: duo',
        ),
      },
    });
    const b = harness(broken.run);
    expect(
      await runSetup(b.deps, options({ yes: true, answers: { repo: REPO } })),
    ).toBe(1);
    expect(broken.writes).toEqual([]);
    expect(b.out.join('\n')).toContain('does not validate');
    expect(b.out.join('\n')).toContain(
      `FAILED project file: Fix .factory/project.yml on main of ${REPO}, which the factory cannot load (setup never overwrites it), then run crewmill setup again`,
    );
  });

  test('load an existing file as startup does: a field this version does not know is ignored and named, a link is refused', async () => {
    const newer = mockGitHub({
      files: {
        '.factory/project.yml': SOLO_FILE.replace(
          'product:\n',
          'product:\n  futureField: on\n',
        ),
      },
    });
    const h = harness(newer.run);
    expect(
      await runSetup(h.deps, options({ yes: true, answers: { repo: REPO } })),
    ).toBe(0);
    expect(newer.writes).toEqual([]);
    expect(h.out).toContain(
      '    project file: .factory/project.yml on main is valid (preset solo); left alone (this factory version does not know a field in project.product and ignores it, as startup does)',
    );

    const linked = mockGitHub({
      files: { '.factory/project.yml': SOLO_FILE },
      symlinks: ['.factory/project.yml'],
    });
    const l = harness(linked.run);
    expect(
      await runSetup(l.deps, options({ yes: true, answers: { repo: REPO } })),
    ).toBe(1);
    expect(linked.writes).toEqual([]);
    expect(l.out.join('\n')).toContain(
      '.factory/project.yml is not a regular file (symlink)',
    );
  });

  test.each([
    ['no push permission', { push: false }, 'FAILED write permission'],
    ['an archived repository', { archived: true }, 'FAILED repository'],
  ])(
    'write nothing for %s, even when the project step is skipped',
    async (_name, settings, failure) => {
      const gh = mockGitHub(settings);
      const h = harness(gh.run);
      expect(
        await runSetup(
          h.deps,
          options({
            yes: true,
            only: 'project-file',
            answers: {
              repo: REPO,
              preset: 'solo',
              builderRoles: ['platform'],
              queueChecks: ['CI result'],
            },
          }),
        ),
      ).toBe(1);
      expect(gh.writes).toEqual([]);
      expect(h.out.join('\n')).toContain(failure);
    },
  );

  test('leave a branch alone that changes agent rules the default branch has, which the plan would not write', async () => {
    const gh = mockGitHub({
      files: { 'AGENTS.md': '# Rules\n', 'docs/agents/README.md': '# Notes\n' },
    });
    const files = new Map(gh.commits.get(gh.branches.get('main')!)!);
    files.set('AGENTS.md', '# Rewritten rules\n');
    const sha = 'f'.repeat(40);
    gh.commits.set(sha, files);
    gh.branches.set(ONBOARD_BRANCH, sha);
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: {
            repo: REPO,
            preset: 'solo',
            builderRoles: ['platform'],
            queueChecks: ['CI result'],
          },
        }),
      ),
    ).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      'changes AGENTS.md besides the starter files; left alone',
    );
  });

  test('leave a branch alone that renames a default branch file onto a planned path', async () => {
    const gh = mockGitHub({
      files: { 'SECURITY.md': '# Report here\n', 'AGENTS.md': '# Rules\n' },
    });
    const files = new Map(gh.commits.get(gh.branches.get('main')!)!);
    files.delete('SECURITY.md');
    files.set('docs/agents/README.md', '# Report here\n');
    const sha = 'e'.repeat(40);
    gh.commits.set(sha, files);
    gh.branches.set(ONBOARD_BRANCH, sha);
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: {
            repo: REPO,
            preset: 'solo',
            builderRoles: ['platform'],
            queueChecks: ['CI result'],
          },
        }),
      ),
    ).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      'changes SECURITY.md besides the starter files; left alone',
    );
  });

  test('show a question with what the repository named in it printable, and take the value itself', async () => {
    const name = 'CI \u202eresult';
    const gh = mockGitHub({ checks: [{ name, appId: ACTIONS }] });
    const h = harness(gh.run, { interactive: true, typed: ['', '', ''] });
    await runSetup(h.deps, options({ answers: { repo: REPO } }));
    const checks = h.shown.find((question) => question.id === 'queueChecks')!;
    expect(checks.suggestion).toEqual(['CI \\u202eresult']);
    expect(checks.reason).toBe('the GitHub Actions checks on pull request #7');
    expect(loadSetupState(h.home).answers.queueChecks).toEqual([name]);
  });

  test('print what the repository names as text: no escape sequence reaches the terminal', async () => {
    const gh = mockGitHub({
      files: {
        'README.md': '# Shop\n',
        '.github/workflows/ci\u001b[2K\rci.yml': 'name: CI\n',
        'AGENTS.md': '# Rules\n',
        'docs/agents/README.md': '# Notes\n',
      },
    });
    gh.branches.set(ONBOARD_BRANCH, gh.branches.get('main')!);
    gh.run(
      'gh',
      [
        'api',
        '--method',
        'PUT',
        `repos/${REPO}/contents/.factory/project.yml`,
        '--input',
        '-',
      ],
      {
        input: JSON.stringify({
          message: 'x',
          content: Buffer.from('hidden\u001b[1A\u009b2K\u202eline\n').toString(
            'base64',
          ),
          branch: ONBOARD_BRANCH,
        }),
      },
    );
    gh.writes.length = 0;
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({
          dryRun: true,
          answers: {
            repo: REPO,
            preset: 'solo',
            builderRoles: ['platform'],
            queueChecks: ['CI result'],
          },
        }),
      ),
    ).toBe(0);
    // Each line holds no character a terminal acts on but tab.
    const unprintable = (line: string) =>
      /[\p{Cc}\u202e]/u.test(line.replaceAll('\t', ''));
    expect(h.out.filter(unprintable)).toEqual([]);
    expect(h.out).toContain('    CI workflows: ci\\u001b[2K\\u000dci.yml');
    expect(h.out).toContain('       -hidden\\u001b[1A\\u009b2K\\u202eline');

    const plan = harness(gh.run);
    await runSetup(
      plan.deps,
      options({ planJson: true, answers: { repo: REPO, preset: 'solo' } }),
    );
    expect(plan.out.filter(unprintable)).toEqual([]);
    expect(JSON.stringify(JSON.parse(plan.out.join('\n')))).toContain(
      'ci\\u001b[2K\\rci.yml',
    );
  });

  test('resume on a branch a stopped run left, writing only what it lacks', async () => {
    const gh = mockGitHub();
    gh.branches.set(ONBOARD_BRANCH, gh.branches.get('main')!);
    const h = harness(gh.run);
    const answers = {
      repo: REPO,
      preset: 'solo',
      builderRoles: ['platform'],
      queueChecks: ['CI result'],
    };
    // A first run that made its branch and project file, then stopped.
    gh.run(
      'gh',
      [
        'api',
        '--method',
        'PUT',
        `repos/${REPO}/contents/.factory/project.yml`,
        '--input',
        '-',
      ],
      {
        input: JSON.stringify({
          message: 'x',
          content: Buffer.from(SOLO_FILE).toString('base64'),
          branch: ONBOARD_BRANCH,
        }),
      },
    );
    gh.run(
      'gh',
      [
        'api',
        '--method',
        'PUT',
        `repos/${REPO}/contents/AGENTS.md`,
        '--input',
        '-',
      ],
      {
        input: JSON.stringify({
          message: 'x',
          content: Buffer.from('# Old rules\n').toString('base64'),
          branch: ONBOARD_BRANCH,
        }),
      },
    );
    gh.writes.length = 0;
    const left = gh.branches.get(ONBOARD_BRANCH)!;
    expect(await runSetup(h.deps, options({ yes: true, answers }))).toBe(1);
    expect(h.out).toContain(
      `    branch ${ONBOARD_BRANCH}: at ${left.slice(0, 12)} with no open pull request; reused`,
    );
    expect(gh.writes.map((write) => `${write.method} ${write.path}`)).toEqual([
      `PUT repos/${REPO}/contents/AGENTS.md`,
      `PUT repos/${REPO}/contents/docs/agents/README.md`,
      `POST repos/${REPO}/pulls`,
    ]);
    // The file it replaces is previewed as a diff, and named by its blob.
    expect(h.out).toContain('       -# Old rules');
    expect(gh.writes[0]!.body.sha).toBe(blobSha('# Old rules\n'));
    expect(gh.fileOn(ONBOARD_BRANCH, 'AGENTS.md')).toBe(
      starterAgentRules(['CI result']),
    );
  });

  test('leave an onboarding branch that changes other files alone', async () => {
    const gh = mockGitHub();
    const files = new Map(gh.commits.get(gh.branches.get('main')!)!);
    files.set('src/app.ts', 'export {};\n');
    const sha = 'd'.repeat(40);
    gh.commits.set(sha, files);
    gh.branches.set(ONBOARD_BRANCH, sha);
    const h = harness(gh.run);
    expect(
      await runSetup(
        h.deps,
        options({
          yes: true,
          answers: {
            repo: REPO,
            preset: 'solo',
            builderRoles: ['platform'],
            queueChecks: ['CI result'],
          },
        }),
      ),
    ).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      `changes src/app.ts besides the starter files; left alone`,
    );
    expect(h.out.join('\n')).toContain(
      `FAILED project file: Open a pull request from ${ONBOARD_BRANCH} or delete the branch, then run crewmill setup again`,
    );
  });

  test('hand the custom preset to a person running crewmill init', async () => {
    const gh = mockGitHub();
    const h = harness(gh.run, { interactive: true });
    // The person runs the agent-assisted onboarding, which opens the pull request.
    h.deps.io.waitForPerson = async (change) => {
      h.people.push(change);
      gh.branches.set(ONBOARD_BRANCH, gh.branches.get('main')!);
      gh.run(
        'gh',
        [
          'api',
          '--method',
          'PUT',
          `repos/${REPO}/contents/.factory/project.yml`,
          '--input',
          '-',
        ],
        {
          input: JSON.stringify({
            message: 'x',
            content: Buffer.from(SOLO_FILE).toString('base64'),
            branch: ONBOARD_BRANCH,
          }),
        },
      );
      gh.pulls.push({
        number: 20,
        branch: ONBOARD_BRANCH,
        head: gh.branches.get(ONBOARD_BRANCH)!,
        state: 'open',
        draft: true,
      });
    };
    expect(
      await runSetup(
        h.deps,
        options({ answers: { repo: REPO, preset: 'custom' } }),
      ),
    ).toBe(1);
    expect(h.people).toHaveLength(1);
    expect(h.people[0]).toMatchObject({
      kind: 'manual',
      instructions: expect.arrayContaining([
        `Run crewmill init ${REPO} in another terminal.`,
      ]),
    });
    expect(h.out).toContain(
      '  project file: valid on pull request #20 at ' +
        gh.branches.get(ONBOARD_BRANCH)!.slice(0, 12),
    );

    const unattended = harness(mockGitHub().run);
    expect(
      await runSetup(
        unattended.deps,
        options({ yes: true, answers: { repo: REPO, preset: 'custom' } }),
      ),
    ).toBe(1);
    expect(unattended.err[0]).toContain('needs a person');
  });

  test('ask for the repository when nothing names it, and check access', async () => {
    const gh = mockGitHub({ push: false });
    const h = harness(gh.run, {
      interactive: true,
      typed: ['not a repo', REPO],
    });
    expect(await runSetup(h.deps, options({ only: 'project' }))).toBe(1);
    expect(h.asked).toEqual(['repo', 'repo']);
    expect(h.err).toContain('  the answer is a GitHub owner/name');
    expect(h.out.join('\n')).toContain(
      `FAILED write permission: Sign in with a GitHub account that can push to ${REPO}`,
    );

    const empty = harness(mockGitHub({ empty: true }).run);
    expect(
      await runSetup(
        empty.deps,
        options({ yes: true, answers: { repo: REPO } }),
      ),
    ).toBe(1);
    expect(empty.out.join('\n')).toContain(
      `FAILED default branch: Push a first commit to main of ${REPO}`,
    );
  });

  test('report through the doctor without writing anything', async () => {
    const gh = mockGitHub();
    const h = harness(gh.run);
    writeFileSync(
      setupStatePath(h.home),
      JSON.stringify({ version: 1, answers: { repo: REPO }, completed: [] }),
    );
    expect(await runDoctorSteps(h.deps)).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out).toContain('  project: ok');
    expect(h.out).toContain(
      `    FAILED project file: Run crewmill setup ${REPO} to open the onboarding pull request`,
    );
  });

  test('read only through the read-only runner', async () => {
    const gh = mockGitHub();
    const context: SetupContext = {
      home: testTempDir('setup-project-file-ro-'),
      env: {},
      answers: { repo: REPO },
      run: readOnlyRunner(gh.run, 'test'),
      perform: async () => {
        throw new Error('no changes');
      },
    };
    const step = createProjectFileStep({
      checkout: join(context.home, 'none'),
    });
    const detected = await step.detect(context);
    expect(detected.facts.checks.names).toEqual(['CI result']);
    expect(gh.writes).toEqual([]);
    const answers = {
      repo: REPO,
      preset: 'solo',
      builderRoles: ['platform'],
      queueChecks: ['CI result'],
    };
    const planned = step.plan(detected, answers);
    expect(planned.map((change) => change.kind)).toEqual([
      'github',
      'repo-file',
      'repo-file',
      'repo-file',
      'github',
    ]);
    // A role the schema refuses is refused at the question.
    const roles = step
      .questions(detected, answers)
      .find((question) => question.id === 'builderRoles')!;
    expect(roles.validate!(['Web'])).toContain('is not a role');
    expect(roles.validate!(['lead'])).toContain(
      "the lead's or a reviewer's role",
    );
    expect(step.plan(detected, { ...answers, builderRoles: ['lead'] })).toEqual(
      [],
    );
  });
});

test('quote any check name as Markdown code', () => {
  expect(code('CI result')).toBe('`CI result`');
  expect(code('a`b')).toBe('`` a`b ``');
  expect(code('``x')).toBe('``` ``x ```');
});

describe('the repo-file change', () => {
  const change: Extract<Change, { kind: 'repo-file' }> = {
    kind: 'repo-file',
    summary: 'the rules',
    repo: REPO,
    branch: ONBOARD_BRANCH,
    path: 'AGENTS.md',
    content: '# New\n',
    message: 'Add rules',
    previous: { sha: 'e'.repeat(40), content: '# Old\n' },
  };

  test('previews a diff and commits through the contents API naming the blob it replaces', async () => {
    expect(previewChange(change, '/home')).toEqual({
      heading: `commit AGENTS.md to ${REPO} branch ${ONBOARD_BRANCH}: the rules`,
      detail: ['message: Add rules', '-# Old', '+# New'],
    });
    const calls: { args: string[]; input?: string }[] = [];
    await makeChange(change, {
      run: (_command, args, runOptions) => {
        calls.push({ args, input: runOptions?.input });
        return { code: 0, stdout: '{}', stderr: '' };
      },
      userHome: '/home',
      uid: 501,
      waitForPerson: async () => {},
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      'api',
      '--method',
      'PUT',
      `repos/${REPO}/contents/AGENTS.md`,
      '--input',
      '-',
    ]);
    expect(JSON.parse(calls[0]!.input!)).toEqual({
      message: 'Add rules',
      content: Buffer.from('# New\n').toString('base64'),
      branch: ONBOARD_BRANCH,
      sha: 'e'.repeat(40),
    });
  });

  test.each([
    ['../escape', 'is not a repository path'],
    ['/root', 'is not a repository path'],
    ['a//b', 'is not a repository path'],
    ['docs/./x', 'is not a repository path'],
  ])('refuses the path %s', async (path, message) => {
    await expect(
      makeChange(
        { ...change, path },
        {
          run: () => {
            throw new Error('ran');
          },
          userHome: '/home',
          uid: 501,
          waitForPerson: async () => {},
        },
      ),
    ).rejects.toThrow(message);
  });

  test.each([
    [{ repo: 'acme/..' }, 'is not a GitHub owner/repository'],
    [{ previous: { sha: 'nope', content: '' } }, 'has no blob SHA'],
  ])('refuses %o', async (fields, message) => {
    await expect(
      makeChange(
        { ...change, ...fields },
        {
          run: () => {
            throw new Error('ran');
          },
          userHome: '/home',
          uid: 501,
          waitForPerson: async () => {},
        },
      ),
    ).rejects.toThrow(message);
  });

  test('passes the environment it is given to gh, and stops on a refused write', async () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    await expect(
      makeChange(change, {
        run: (_command, _args, runOptions) => {
          seen.push(runOptions?.env);
          return {
            code: 1,
            stdout: '',
            stderr: 'gh: does not match (HTTP 409)\n',
          };
        },
        userHome: '/home',
        uid: 501,
        env: { GH_TOKEN_SOURCE: 'test' },
        waitForPerson: async () => {},
      }),
    ).rejects.toThrow(`GitHub PUT repos/${REPO}/contents/AGENTS.md failed`);
    expect(seen).toEqual([{ GH_TOKEN_SOURCE: 'test' }]);
  });

  test('refuses a branch name that is not one', async () => {
    await expect(
      makeChange(
        { ...change, branch: '-x' },
        {
          run: () => {
            throw new Error('ran');
          },
          userHome: '/home',
          uid: 501,
          waitForPerson: async () => {},
        },
      ),
    ).rejects.toThrow('is not a branch name');
  });

  test('names no blob for a new file', async () => {
    const calls: string[] = [];
    const fresh = { ...change };
    delete fresh.previous;
    await makeChange(fresh, {
      run: (_command, _args, runOptions) => {
        calls.push(runOptions!.input!);
        return { code: 0, stdout: '{}', stderr: '' };
      },
      userHome: '/home',
      uid: 501,
      waitForPerson: async () => {},
    });
    expect(JSON.parse(calls[0]!)).not.toHaveProperty('sha');
    expect(previewChange(fresh, '/home').detail).toEqual([
      'message: Add rules',
      '--- (new file)',
      '+# New',
    ]);
  });
});

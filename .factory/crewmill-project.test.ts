// This repository's own settings as a project of the factory
// (.factory/project.yml) and its input command (scripts/ci/factory-input.ts).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { dirname, join, relative, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../scripts/testing/temp-dir.ts';
import { projectFixture } from '../scripts/factory/test/project-fixture.ts';
import {
  GITHUB_ACTIONS_APP_ID,
  loadProjectFile,
} from '../scripts/factory/project-file.ts';
import { compiledReviewPolicy } from '../scripts/factory/review-policy.ts';
import { LOCAL_PRODUCT_KEYS } from '../scripts/factory/local-settings.ts';
import {
  G6_MARKDOWN,
  input,
  needsG6,
  REVIEW_POLICY_CLASSES,
  REVIEW_POLICY_DEFAULT,
} from '../scripts/ci/factory-input.ts';

const root = resolve(import.meta.dirname, '..');
const yaml = readFileSync(join(root, '.factory/project.yml'), 'utf8');
const script = join(root, 'scripts/ci/factory-input.ts');

// A job ignores a field its factory version does not know (issue 393), so a
// check of this file itself rejects one: a misspelt field fails here.
function load(text = yaml) {
  return loadProjectFile(
    projectFixture(testTempDir('crewmill-project-'), text),
    undefined,
    { unknownFields: 'reject' },
  );
}

function run(...args: string[]) {
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      script,
      ...args,
    ],
    { cwd: testTempDir('crewmill-input-'), encoding: 'utf8', timeout: 10_000 },
  );
}

test('a field the factory does not know fails the check of this file', () => {
  expect(() =>
    loadProjectFile(
      projectFixture(
        testTempDir('crewmill-project-misspelt-'),
        yaml.replace(/^task:$/m, 'task:\n  misspeltField: true'),
      ),
      undefined,
      { unknownFields: 'reject' },
    ),
  ).toThrow('project.task contains an unknown field');
  expect(yaml).toMatch(/^task:$/m);
});

test('the factory loads the project file as it loads any project', () => {
  expect(load().product.repo).toBe('aminry/crewmill');
});

// What the file stated before it left these fields to their defaults
// (docs/reference/project-file-defaults.md, issue 86). A default that changes
// one of them changes this project's settings, so it fails here.
const STATED_BEFORE_DEFAULTS = `
product:
  owner: aminry
  paseoProject: crewmill
  paseoWorktreeRoot: .paseo/worktrees
  checkout: repo/crewmill
  programDir: .superpowers/program
  checkoutFromProgram: ../..
  plansDir: docs/plans
  teamDoc: docs/program/team.md
  ledger: ledger.md
  releaseLog: release-log.md
  labels:
    role: 'role:'
    size: 'size:'
    wave: 'wave:'
    epic: 'epic:'
    type: 'type:'
    task: type:task
    epicType: type:epic
    deferred: [parked]
    blocked: blocked
    trainPriority: train-priority
    releaseCritical: release-critical
    flaky: flaky
    bug: bug
    ready: ready
    noTask: no-task
    needsG6: needs-g6
    risk: 'risk:'
    taskSession: task
  workflows:
    ci: ci.yml
  prCheck:
    start: === pr:check v1 ===
    end: === end pr:check ===
builderSeats:
  - { role: platform-a, row: Platform A, key: platformA, label: platform }
  - { role: platform-b, row: Platform B, key: platformB, label: platform }
  - { role: platform-c, row: Platform C, key: platformC, label: platform }
  - { role: backend-a, row: Backend A, key: backendA, label: backend }
  - { role: backend-b, row: Backend B, key: backendB, label: backend }
  - { role: backend-c, row: Backend C, key: backendC, label: backend }
project:
  team: crewmill
  ownerBranches: [owner]
  costNoteMultiple: 3
factoryPaths:
  home: .local/share/crewmill
  configDir: .config/crewmill
  dashboardConfig: .config/crewmill/dashboard.json
  heavySlots: crewmill-heavy
  scratch: .cache/crewmill
retiredJobs: []
dashboardName: Crewmill
review:
  g6Approval: g6-approved
  roles:
    g5:
      label: reviewer
      header: '### G5 review of #{number} at {head}'
    g6:
      label: security
      header: g6-{verdict} {head}
      verdicts: { APPROVE: approved, CHANGES: changes, WITHDRAWN: withdrawn }
standing:
  reviewer: { role: g5, title: G5 quality reviewer, handovers: [g5.md] }
  security: { role: g6, title: G6 security reviewer, handovers: [g6.md] }
reportOnlyRoles: [lead, reviewer, security]
retiredRoles: []
task:
  rules: AGENTS.md
  startsPerTick: 6
  maxBuilderSessions: 6
  desk: lead
  costSamples: 5
usage:
  pollMs: 300000
  sessionPct: 85
  weeklyPct: 90
  weeklyPaceMarginPct: 15
ops:
  scheduled: []
  watchProbes: []
`;

/** `file` with `stated` written over it: objects merge, anything else is replaced. */
function overlay(file: unknown, stated: unknown): unknown {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isObject(file) || !isObject(stated)) return stated;
  const merged = { ...file };
  for (const [key, value] of Object.entries(stated))
    merged[key] = key in file ? overlay(file[key], value) : value;
  return merged;
}

test('the fields the file leaves to their defaults load to what it stated before', () => {
  const restated = stringify(
    overlay(parse(yaml), parse(STATED_BEFORE_DEFAULTS)),
  );
  expect(load()).toStrictEqual(load(restated));
});

// The file once stated inert placeholders for these, when the schema required
// them: `.invalid` hosts, databases and workflows that do not exist, a fleet
// label no job runs on and plan IDs no task has. Left out, each part is off.
test('the parts Crewmill does not use are off', () => {
  const config = load();
  for (const part of [
    'health',
    'workerPackage',
    'databases',
    'trainLogIssue',
  ] as const)
    expect(config.product[part], part).toBeUndefined();
  expect(config.product.workflows).toEqual({
    ci: 'ci.yml',
    reviewGates: 'review-gates.yml',
  });
  // No check carries approvals here: the default's app ID is GraphQL's largest
  // Int, which no GitHub App has, as the file stated before.
  expect(config.product.reviewGates).toEqual({
    name: 'Review gates',
    appId: 2 ** 31 - 1,
  });
  expect(config.runner).toBeUndefined();
  expect(config.resetRecipes).toBeUndefined();
  expect(config.ops).toEqual({
    scheduled: [],
    watchProbes: [],
    fleetSpendReport: 'fleet/spend.json',
  });
  for (const part of [
    'runner',
    'resetRecipes',
    'planId',
    'health',
    'databases',
    'workerPackage',
    'trainLogIssue',
    'reviewGates',
  ])
    expect(yaml).not.toMatch(new RegExp(`^\\s*${part}:`, 'm'));
});

// The cutover to the public repository replaces one name everywhere
// (docs/notes/going-public.md): no other repository name and no second spelling.
// A fork's pull request takes Mergify's fork rule, which squashes it to its
// title and number only, and the default rule takes only a branch of this
// repository. Mergify's own `from-fork` tells them apart, so the file names no
// repository and the cutover has nothing to replace there (going-public.md).
test('the merge queue squashes a fork to its title alone and tells it apart without a repository name', () => {
  const text = readFileSync(join(root, '.mergify.yml'), 'utf8');
  expect(text).not.toMatch(
    /head-repo-full-name|repository-(?:full-)?name|aminry\//,
  );
  const mergify = parse(text) as {
    queue_rules: {
      name: string;
      queue_conditions: string[];
      merge_conditions: unknown[];
      merge_method?: string;
      commit_message_format?: unknown;
      commit_message_template?: unknown;
    }[];
  };
  const [fork, own, ...rest] = mergify.queue_rules;
  expect(rest).toEqual([]);
  // First, so a bare queue command never routes a fork to the default rule.
  expect(fork!.name).toBe('fork');
  expect(fork!.queue_conditions).toContain('from-fork');
  expect(own!.queue_conditions).toContain('-from-fork');
  // The same conditions otherwise, so a fork waits on what a branch waits on.
  const others = (rule: { queue_conditions: string[] }) =>
    rule.queue_conditions.filter((one) => !/^-?from-fork$/.test(one));
  expect(others(fork!)).toEqual(others(own!));
  // And the same merge conditions, checked on the queue draft: the contract
  // suites bind a fork's draft as they bind a branch's.
  expect(fork!.merge_conditions).toEqual(own!.merge_conditions);
  // `<title> (#<number>)` with no body and no trailer: no commit message, no
  // body and no commit author of a fork reaches main. Mergify rejects the old
  // commit_message_template key.
  expect(fork!.merge_method).toBe('squash');
  expect(fork!.commit_message_format).toEqual({
    title: 'pr-title',
    body: 'empty',
  });
  expect(fork!.commit_message_template).toBeUndefined();
  expect(own!.commit_message_format).toBeUndefined();
  expect(own!.commit_message_template).toBeUndefined();
});

test('the file names its repository only as the three repository fields', () => {
  const config = load();
  const repo = config.product.repo;
  expect([config.factory.repo, config.factory.landing?.issueRepo]).toEqual([
    repo,
    repo,
  ]);
  // Every `<owner>/` reference: a second repository name would survive the
  // cutover's replacement of this one.
  const owner = config.product.owner;
  const mentions = yaml
    .split('\n')
    .filter((line) => line.toLowerCase().includes(`${owner.toLowerCase()}/`));
  expect(mentions.map((line) => line.trim())).toEqual([
    `repo: ${repo}`,
    `repo: ${repo}`,
    `issueRepo: ${repo}`,
  ]);
  const flipped = load(yaml.replaceAll(repo, 'aminry/crewmill-next'));
  expect([
    flipped.product.repo,
    flipped.factory.repo,
    flipped.factory.landing?.issueRepo,
  ]).toEqual([
    'aminry/crewmill-next',
    'aminry/crewmill-next',
    'aminry/crewmill-next',
  ]);
});

test('six platform and backend seats under a team of their own', () => {
  const config = load();
  expect(config.builderSeats.map(({ role, label }) => [role, label])).toEqual([
    ['platform-a', 'platform'],
    ['platform-b', 'platform'],
    ['platform-c', 'platform'],
    ['backend-a', 'backend'],
    ['backend-b', 'backend'],
    ['backend-c', 'backend'],
  ]);
  expect(config.task.maxBuilderSessions).toBe(6);
  expect(config.project.team).toBe('crewmill');
  expect(config.task.waveOrder).toEqual(['factory']);
  expect(
    config.task.capabilities
      ?.flatMap(({ slots }) => slots)
      .every((slot) => config.builderSeats.some(({ role }) => role === slot)),
  ).toBe(true);
});

test('pull requests land through the factory merge job of this repository', () => {
  const config = load();
  expect(config.factory.repo).toBe(config.product.repo);
  expect(config.factory.landing?.issueRepo).toBe(config.product.repo);
  expect(config.factory.mergeQueue).toEqual({
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
    freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
  });
  const workflow: { jobs: { result: { name: string } } } = parse(
    readFileSync(
      join(root, '.github/workflows', config.product.workflows.ci),
      'utf8',
    ),
  );
  expect(config.factory.requiredChecks.map(({ name }) => name)).toEqual([
    workflow.jobs.result.name,
    // Runs again on an edit of the title or body (public-text.yml).
    'Public text',
  ]);
  expect(config.product.queueChecks).toEqual([workflow.jobs.result.name]);
  // No project code runs but the input command; fleetSpendReport is read-only data.
  expect(config.ops).toEqual({
    scheduled: [],
    watchProbes: [],
    fleetSpendReport: 'fleet/spend.json',
  });
  // No check carries approvals here: a branch's workflow could publish one.
  expect(config.product.reviewGates.appId).not.toBe(GITHUB_ACTIONS_APP_ID);
  expect(config.product.reviewGates.appId).toBeLessThanOrEqual(2 ** 31 - 1);
});

test('a fix line names an issue of this repository', () => {
  const config = load();
  const { source, flags } = config.factory.landing!.fixLine;
  const repo = config.product.repo;
  const fixLine = new RegExp(source, flags);
  expect(fixLine.exec('Fixes: issue 12')?.[1]).toBe('12');
  // A repository-named line could close another repository's issue of the
  // same number once development moves to the public repository.
  for (const line of [
    'Fixes: #12',
    'Fixes: other#12',
    'Fixes: issue 0',
    'Fixes: issue 12 and 13',
    `Fixes: ${repo.split('/')[1]}#12`,
    `Fixes: ${repo}#12`,
    'Fixes: crewmill#12',
  ])
    expect(fixLine.test(line)).toBe(false);
});

test('the input command asks for G6 exactly where the merge job does', () => {
  const { review } = load();
  const policy = compiledReviewPolicy(review);
  expect(REVIEW_POLICY_DEFAULT).toEqual(review.policy?.default);
  expect(
    REVIEW_POLICY_CLASSES.map(({ name, paths, gates }) => ({
      name,
      paths: paths.map(({ source, flags }) => ({ source, flags })),
      gates,
    })),
  ).toEqual(
    review.policy?.classes.map(({ name, paths, gates }) => ({
      name,
      paths: paths.map(({ source, flags }) => ({
        source: new RegExp(source, flags).source,
        flags,
      })),
      gates,
    })),
  );
  expect(G6_MARKDOWN).toEqual(review.scriptReadMarkdown);
  for (const path of [
    '.factory/routes.yml',
    'README.md',
    'docs/notes/sessions.md',
  ]) {
    expect(needsG6(path), path).toBe(false);
    expect(needsG6(path), path).toBe(policy.gatesForPath(path).includes('g6'));
  }
  for (const path of [
    '.factory/project.yml',
    '.factory/crewmill-project.test.ts',
    '.github/workflows/ci.yml',
    'scripts/ci/factory-input.ts',
    'scripts/factory/test/claims.test.ts',
    'scripts/factory/collectors/test/fixture.json',
    'scripts/factory/status.ts',
    'scripts/factory/dashboard/public/icon-192.png',
    'scripts/factory/update.sh',
    'scripts/factory/owner-keys.json',
    'package.json',
    'AGENTS.md',
    'CLAUDE.md',
    'docs/../scripts/factory/update.sh',
    'scripts/factory/../../README.md',
  ]) {
    expect(needsG6(path), path).toBe(true);
    expect(needsG6(path), path).toBe(policy.gatesForPath(path).includes('g6'));
  }
});

test('the input command answers the factory over stdout', () => {
  expect(
    JSON.parse(
      run('guarded-paths', 'docs/a.md', 'README.md', '.factory/project.yml')
        .stdout,
    ),
  ).toBe(true);
  expect(
    JSON.parse(
      run('guarded-paths', 'docs/a.md', 'README.md', '.factory/routes.yml')
        .stdout,
    ),
  ).toBe(false);
  expect(
    JSON.parse(
      run('guarded-paths', 'docs/a.md', '.factory/crewmill-project.test.ts')
        .stdout,
    ),
  ).toBe(true);
  expect(
    JSON.parse(
      run('guarded-paths', 'docs/a.md', 'scripts/factory/test/claims.test.ts')
        .stdout,
    ),
  ).toBe(true);
  expect(JSON.parse(run('plans', join(root, 'no-such-plans')).stdout)).toEqual(
    [],
  );
  expect(JSON.parse(run('staging-budget').stdout)).toBeNull();
  expect(run('deploy').status).not.toBe(0);
  expect(() => input('plans', [])).toThrow('plans requires a directory');
});

test('Crewmill review policy requires no AI review for docs and ordinary settings, G6 for controls, code and floor paths, and at most two rounds', () => {
  const { review } = load();
  expect(review.policy).toEqual({
    maxRounds: 2,
    default: ['g6'],
    defaultRisk: ['g6'],
    classes: [
      {
        name: 'review-controls',
        paths: [
          {
            source:
              '^(?:\\.factory/project|\\.mergify|\\.github/workflows/review-gates[^/]*)\\.ya?ml$',
            flags: '',
          },
          {
            source:
              '^scripts/ci/(?:(?:factory-input|review-gates[^/]*)\\.ts|capture[^/]*)$',
            flags: '',
          },
          {
            source:
              '^scripts/factory/(?:commands/factory-merge|entry-point|factory-merge|fold-in-hold|github-entry|patch-comparison|review-[^/]+)\\.ts$',
            flags: '',
          },
          {
            source:
              '^scripts/factory/(?:project(?:-file|-defaults|-operations|-input)?|setup/github-read)\\.ts$',
            flags: '',
          },
          { source: '^(?:\\.github/|docs/)?CODEOWNERS$', flags: '' },
        ],
        gates: ['g6'],
        risk: ['g6'],
      },
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
        gates: [],
      },
      {
        name: 'docs',
        paths: [
          { source: '^docs/', flags: '' },
          { source: '\\.md$', flags: '' },
        ],
        gates: [],
      },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  });
  const policy = compiledReviewPolicy(review);
  expect(policy.maxRoundsFor('g5')).toBe(2);
  expect(policy.maxRoundsFor('g6')).toBe(2);
  expect(policy.gatesForPaths(['.factory/project.yml'])).toEqual(['g6']);
  expect(policy.gatesForPaths(['.factory/crewmill-project.test.ts'])).toEqual([
    'g6',
  ]);
  expect(
    policy.gatesForPaths([
      '.factory/project.yml',
      '.factory/crewmill-project.test.ts',
    ]),
  ).toEqual(['g6']);
  expect(
    policy.gatesForPaths(['docs/notes/messaging.md', 'README.md']),
  ).toEqual([]);
  expect(policy.gatesForPaths(['scripts/factory/factory-merge.ts'])).toEqual([
    'g6',
  ]);
  expect(
    policy.gatesForPaths(['README.md', 'scripts/factory/factory-merge.ts']),
  ).toEqual(['g6']);
  expect(policy.gatesForPaths(['AGENTS.md'])).toEqual(['g6']);
  expect(policy.gatesForPaths(['CLAUDE.md'])).toEqual(['g6']);
  expect(policy.gatesForPaths(['docs/../scripts/factory/update.sh'])).toEqual([
    'g6',
  ]);
  expect(policy.gatesForPaths(['.github/workflows/ci.yml'])).toEqual(['g6']);
  // A review after an approval that does not carry covers only the change
  // since, except for review controls, unmatched paths and the floor.
  expect(policy.deltaReviews('g6')).toBe(true);
  expect(policy.riskFor('g6', 'scripts/factory/factory-merge.ts')).toContain(
    'review-controls',
  );
  expect(policy.riskFor('g6', 'scripts/factory/claims.ts')).toBeUndefined();
  expect(policy.riskFor('g6', 'docs/notes/messaging.md')).toBe(undefined);
  expect(policy.riskFor('g6', '.github/workflows/ci.yml')).toMatch(
    /matches no class/,
  );
  for (const path of [
    'scripts/ci/capture-inbox.ts',
    'scripts/ci/capture.ts',
    'scripts/ci/capture.Dockerfile',
  ]) {
    expect(policy.riskFor('g6', path)).toContain('review-controls');
  }
  expect(policy.riskFor('g6', '.mergify.yml')).toContain('review-controls');
  expect(policy.riskFor('g6', 'package.json')).toMatch(/matches no class/);
  expect(policy.riskFor('g6', 'AGENTS.md')).toMatch(/script-read Markdown/);
});

test('the publisher and the modules deciding verdicts, carries and scope always need full G6', () => {
  const policy = compiledReviewPolicy(load().review);
  // Following every import through the CLI and the project registry reaches
  // about 200 modules, including dashboards, schedules and notification jobs.
  // Follow review decisions, blob and patch proofs, and policy loading here.
  // Follow every local import of the privileged publisher, regardless of name.
  const controls =
    /^(?:review-|entry-point\.|factory-merge\.|fold-in-hold\.|github-entry\.|patch-comparison\.|project(?:-file|-defaults|-operations|-input)?\.|github-read\.)/;
  const visited = new Set<string>();
  function walk(file: string, publishing = false) {
    if (visited.has(file)) return;
    visited.add(file);
    expect(policy.gatesForPath(file), file).toContain('g6');
    expect(policy.riskFor('g6', file), file).toBeDefined();
    const text = readFileSync(join(root, file), 'utf8');
    for (const dep of ts.preProcessFile(text).importedFiles) {
      const spec = dep.fileName;
      if (!spec.startsWith('.') || !spec.endsWith('.ts')) continue;
      const path = relative(root, resolve(root, dirname(file), spec));
      if (publishing || controls.test(path.split('/').at(-1)!))
        walk(path, publishing);
    }
  }
  walk('scripts/ci/review-gates-publish.ts', true);
  walk('scripts/factory/review-gates-check.ts');
  walk('scripts/factory/commands/factory-merge.ts');
  walk('scripts/factory/review-scope.ts');
  expect(visited).toContain('scripts/factory/entry-point.ts');
  expect(visited).toContain('scripts/factory/factory-merge.ts');
  expect(visited).toContain('scripts/factory/patch-comparison.ts');
  expect(visited).toContain('scripts/factory/review-policy.ts');
});

// A public release ships this file (docs/notes/going-public.md): nothing in it
// ties the project to one installation's machine or person.
test('the file names no installation-local detail', () => {
  const { product } = load();
  for (const key of LOCAL_PRODUCT_KEYS)
    expect(product[key], key).toBeUndefined();
  expect(yaml).not.toMatch(/prj_[a-z0-9]+|-(?:Users|home)-[^\s/-]+-/i);
});

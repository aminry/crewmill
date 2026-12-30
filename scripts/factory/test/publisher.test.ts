import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { readOnlyRunner } from '../setup/changes.ts';
import type { Runner } from '../runner.ts';
import { publisherDoctor } from '../setup/publisher.ts';
import { defaultProjectYaml } from './project-fixture.ts';

const passing = 'a'.repeat(40);
const failing = 'b'.repeat(40);
const main = 'c'.repeat(40);
const app = {
  events: [] as string[],
  id: 42,
  slug: 'example-review',
  permissions: { checks: 'write', metadata: 'read' },
};
const name = 'Review gates';

function fixture() {
  const project = parse(defaultProjectYaml());
  delete project.landing;
  project.factory.repo = project.product.repo;
  project.factory.mergeQueue = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
  };
  project.factory.gateCheck = {
    name,
    app: { id: app.id, slug: app.slug },
    workflow: 'review-gates.yml',
    environment: 'review-gates',
  };
  const workflow = {
    jobs: {
      publish: {
        environment: 'review-gates',
        steps: [
          {
            run: 'node scripts/ci/review-gates-publish.ts',
            env: {
              BASE: 'main',
              CHECK_NAME: name,
              APP_ID: '${{ vars.REVIEW_GATES_APP_ID }}',
              APP_KEY: '${{ secrets.REVIEW_GATES_APP_KEY }}',
            },
          },
        ],
      },
    },
  };
  const queue = {
    queue_rules: [
      { queue_conditions: ['check-success = @example-review/Review gates'] },
    ],
  };
  const success = {
    name,
    head_sha: passing,
    completed_at: new Date().toISOString(),
    status: 'completed',
    conclusion: 'success',
    app,
  };
  const failure = { ...success, head_sha: failing, conclusion: 'failure' };
  const checks = { total_count: 1, check_runs: [failure] };
  const updated_at = new Date(Date.now() - 60000).toISOString();
  const variable = { updated_at, value: '42' };
  const secret = { updated_at, name: 'REVIEW_GATES_APP_KEY' };
  const repo = project.factory.repo;
  const repository = { default_branch: 'main' };
  const files = ['project.yml', '.mergify.yml', 'review-gates.yml'].map(
    (name) => ({ name, type: 'file' }),
  );
  const environment = {
    can_admins_bypass: false,
    deployment_branch_policy: {
      protected_branches: false,
      custom_branch_policies: true,
    },
  };
  const branch = { name: 'main', type: 'branch' };
  const required = project.factory.requiredChecks[0];
  const ruleset = {
    bypass_actors: [] as unknown[],
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    rules: [
      { type: 'pull_request' },
      {
        type: 'required_status_checks',
        parameters: {
          required_status_checks: [
            { context: required.name, integration_id: required.app.id },
          ],
        },
      },
    ],
  };
  const tip = { sha: main };
  let reads = 0;
  const secondTip = { ...tip };
  function file(value: unknown) {
    return {
      type: 'file',
      sha: main,
      encoding: 'base64',
      content: Buffer.from(stringify(value)).toString('base64'),
    };
  }
  const run: Runner = (cmd, args) => {
    expect(cmd).toBe('gh');
    expect(args).toHaveLength(2);
    expect(args[0]).toBe('api');
    const path = args[1]!;
    function response() {
      if (path.toLowerCase() === 'repos/' + repo.toLowerCase())
        return repository;
      if (path.endsWith('/commits/' + repository.default_branch))
        return reads++ === 0 ? tip : secondTip;
      if (path.endsWith('/environments/review-gates')) return environment;
      if (path.includes('/check-runs?')) expect(path).toContain('filter=all&');
      if (path.includes('/deployment-branch-policies?'))
        return { branch_policies: [branch] };
      if (path.endsWith('/rulesets?per_page=100'))
        return [{ id: 8, target: 'branch', enforcement: 'active' }];
      if (path.endsWith('/rulesets/8')) return ruleset;
      if (/\/contents(?:\/\.factory|\/\.github\/workflows)?\?ref=/.test(path))
        return files;
      if (path.includes('/contents/.factory/project.yml')) return file(project);
      if (path.includes('/contents/.mergify.yml')) return file(queue);
      if (path.includes('/contents/.github/workflows/review-gates.yml'))
        return file(workflow);
      if (path.endsWith('/variables/REVIEW_GATES_APP_ID')) return variable;
      if (path.endsWith('/secrets/REVIEW_GATES_APP_KEY')) return secret;
      if (path.includes('/' + passing + '/check-runs?'))
        return { total_count: 1, check_runs: [success] };
      if (path.includes('/' + failing + '/check-runs?')) return checks;
      throw new Error(path);
    }
    return { code: 0, stdout: JSON.stringify(response()), stderr: '' };
  };
  const lines: string[] = [];
  const doctor = (args = [repo, passing, failing]) =>
    publisherDoctor(run, args, (line) => lines.push(line));
  return {
    doctor,
    run,
    repo,
    files,
    repository,
    environment,
    branch,
    ruleset,
    secondTip,
    lines,
    project,
    workflow,
    step: workflow.jobs.publish.steps[0]!,
    queue,
    success,
    failure,
    checks,
    variable,
    secret,
  };
}

test('reuse the publisher with both observed outcomes and matching pins using GET alone', () => {
  const f = fixture();
  expect(f.doctor()).toBe(0);
  expect(f.lines[0]).toContain('Reuse');
});

test.each<[string, (f: ReturnType<typeof fixture>) => void]>([
  [
    'factory mismatch',
    (f) => {
      f.project.factory.repo = 'example/elsewhere';
    },
  ],
  [
    'default branch mismatch',
    (f) => {
      f.repository.default_branch = 'trunk';
    },
  ],
  [
    'moving tip',
    (f) => {
      f.secondTip.sha = passing;
    },
  ],
  [
    'administrator bypass',
    (f) => {
      f.environment.can_admins_bypass = true;
    },
  ],
  [
    'tag access',
    (f) => {
      f.branch.type = 'tag';
    },
  ],
  [
    'bypass actor',
    (f) => {
      f.ruleset.bypass_actors.push({ actor_id: 1 });
    },
  ],
  [
    'missing CI rule',
    (f) => {
      f.ruleset.rules.pop();
    },
  ],
  [
    'workflow traversal',
    (f) => {
      f.project.factory.gateCheck.workflow = '../review-gates.yml';
    },
  ],
  [
    'workflow extension',
    (f) => {
      f.project.factory.gateCheck.workflow = 'other.txt';
    },
  ],
  [
    'environment traversal',
    (f) => {
      f.project.factory.gateCheck.environment = '..';
    },
  ],
  [
    'App subscriptions',
    (f) => {
      f.failure.app = { ...app, events: ['push'] };
    },
  ],
  [
    'unexpected check',
    (f) => {
      f.checks.total_count++;
      f.checks.check_runs.push({ ...f.failure, name: 'other' });
    },
  ],
  [
    'unfinished',
    (f) => {
      f.failure.status = 'in_progress';
    },
  ],
  [
    'future',
    (f) => {
      f.failure.completed_at = new Date(Date.now() + 60000).toISOString();
    },
  ],
  [
    'rotated variable',
    (f) => {
      f.variable.updated_at = new Date(Date.now() + 60000).toISOString();
    },
  ],
  [
    'publisher command',
    (f) => {
      f.step.run = 'other';
    },
  ],
  [
    'publisher base',
    (f) => {
      f.step.env.BASE = 'other';
    },
  ],
  [
    'publisher name',
    (f) => {
      f.step.env.CHECK_NAME = 'other';
    },
  ],
  [
    'publisher ID',
    (f) => {
      f.step.env.APP_ID = 'other';
    },
  ],
  [
    'publisher key',
    (f) => {
      f.step.env.APP_KEY = 'other';
    },
  ],
  [
    'shared environment',
    (f) => {
      Object.assign(f.workflow.jobs, {
        other: { environment: 'review-gates' },
      });
    },
  ],
  [
    'shared environment object',
    (f) => {
      Object.assign(f.workflow.jobs, {
        other: { environment: { name: 'review-gates' } },
      });
    },
  ],
  [
    'stale success',
    (f) => {
      f.success.completed_at = '2020-01-01T00:00:00Z';
    },
  ],
  [
    'rotated key',
    (f) => {
      f.secret.updated_at = new Date(Date.now() + 1000).toISOString();
    },
  ],
  [
    'excess permissions',
    (f) => {
      f.success.app = structuredClone(app);
      Object.assign(f.success.app.permissions, { contents: 'write' });
    },
  ],
  [
    'missing pin',
    (f) => {
      delete f.project.factory.gateCheck;
    },
  ],
  [
    'wrong variable',
    (f) => {
      f.variable.value = '43';
    },
  ],
  [
    'missing key',
    (f) => {
      f.secret.name = 'other';
    },
  ],
  [
    'wrong workflow',
    (f) => {
      f.workflow.jobs.publish.environment = 'other';
    },
  ],
  [
    'another queue rule without the pin',
    (f) => {
      f.queue.queue_rules.push({ queue_conditions: [] });
    },
  ],
  [
    'wrong passing source',
    (f) => {
      f.success.app = { ...app, id: 1 };
    },
  ],
  [
    'wrong failing source',
    (f) => {
      f.failure.app = { ...app, slug: 'other' };
    },
  ],
  [
    'wrong head',
    (f) => {
      f.failure.head_sha = passing;
    },
  ],
  [
    'wrong conclusion',
    (f) => {
      f.failure.conclusion = 'success';
    },
  ],
  [
    'incomplete page',
    (f) => {
      f.checks.total_count = 2;
    },
  ],
  [
    'mixed sources',
    (f) => {
      f.checks.total_count++;
      f.checks.check_runs.push({ ...f.failure, app: { ...app, id: 1 } });
    },
  ],
])('manual repair for %s', (_, change) => {
  const f = fixture();
  change(f);
  expect(f.doctor()).toBe(1);
  expect(f.lines[0]).toContain('manual repair');
});

test.each(['project.yml', '.mergify.yml', 'review-gates.yml'])(
  'reject symlink %s',
  (name) => {
    const f = fixture();
    f.files.find((file) => file.name === name)!.type = 'symlink';
    expect(f.doctor()).toBe(1);
  },
);

test('a refusal remains observable after a later approval', () => {
  const f = fixture();
  f.checks.total_count++;
  f.checks.check_runs.push({ ...f.success, head_sha: failing });
  expect(f.doctor([f.repo.toUpperCase(), passing, failing])).toBe(0);
});

test('refuse invalid arguments before any read', () => {
  const f = fixture();
  expect(f.doctor([])).toBe(2);
  expect(f.doctor(['../bad', passing, failing])).toBe(1);
  expect(f.doctor([f.repo, 'bad', failing])).toBe(1);
  expect(f.doctor([f.repo, passing, 'bad'])).toBe(1);
  expect(f.doctor([f.repo, passing, passing])).toBe(1);
});

test('the publisher runner refuses a write before invoking gh', () => {
  const f = fixture();
  const read = readOnlyRunner(f.run, 'publisher doctor');
  expect(() =>
    read('gh', ['api', '--method', 'POST', 'repos/' + f.repo + '/check-runs']),
  ).toThrow('read-only');
});

test('unreadable rulesets stop reuse without exposing error text', () => {
  const f = fixture();
  const blocked: Runner = (cmd, args) =>
    args[1]?.includes('/rulesets?')
      ? { code: 1, stdout: '', stderr: 'private error' }
      : f.run(cmd, args);
  expect(
    publisherDoctor(blocked, [f.repo, passing, failing], (line) =>
      f.lines.push(line),
    ),
  ).toBe(1);
  expect(f.lines[0]).toContain('cannot verify');
  expect(f.lines[0]).not.toContain('private error');
});

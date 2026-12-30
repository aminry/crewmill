import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import type { Runner } from '../runner.ts';
import { publisherDoctor } from '../setup/publisher.ts';
import { defaultProjectYaml } from './project-fixture.ts';

const passing = 'a'.repeat(40);
const failing = 'b'.repeat(40);
const main = 'c'.repeat(40);
const app = {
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
  const tip = { sha: main };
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
      if (path.endsWith('/commits/main')) return tip;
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
  const doctor = () =>
    publisherDoctor(run, [project.factory.repo, passing, failing], (line) =>
      lines.push(line),
    );
  return {
    doctor,
    lines,
    project,
    workflow,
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

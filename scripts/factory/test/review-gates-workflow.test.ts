import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';

// The review-gates workflow holds the review-gates app's key, so its shape is
// the boundary G6 ruled on (docs/plans/review-gates-check.md): only main's
// code runs, the judging job holds no secret and only reads, the publishing
// job runs one dependency-free script, and the names it uses are the project
// file's and Mergify's.

const root = join(import.meta.dirname, '../../..');
const text = (path: string) => readFileSync(join(root, path), 'utf8');
const workflowText = text('.github/workflows/review-gates.yml');

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  environment?: unknown;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  steps: Step[];
}
const workflow = parse(workflowText) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const { judge, publish } = workflow.jobs as { judge: Job; publish: Job };

// This repository's own project file, as main's tip would hand it to the
// judging job (not the example project the other tests run against).
const projectFile = parse(text('.factory/project.yml')) as {
  factory: {
    base: string;
    reviewerLogin: string;
    mergeQueue: {
      branchPrefix: string;
      variable: string;
      freezeVariable: string;
    };
    gateCheck: {
      name: string;
      app: { id: number; slug: string };
      workflow: string;
      environment: string;
    };
  };
};
const { factory } = projectFile;
const gate = factory.gateCheck;

describe('the review-gates workflow', () => {
  test('is the workflow and environment the project file names', () => {
    expect(gate.workflow).toBe('review-gates.yml');
    expect(publish.environment).toBe(gate.environment);
    expect(judge.environment).toBeUndefined();
  });

  test("runs only on events that run main's own workflow file, never on a branch's", () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      'issue_comment',
      'pull_request_target',
      'workflow_dispatch',
    ]);
    expect(judge.if).toContain("github.ref == 'refs/heads/main'");
  });

  test('grants no permission by default; the judging job only reads, the publishing job reads contents', () => {
    expect(workflow.permissions).toEqual({});
    expect(judge.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(publish.permissions).toEqual({ contents: 'read' });
  });

  test("starts a comment run only for the reviewers' login, and skips the queue's drafts", () => {
    expect(judge.if).toContain(
      `github.event.comment.user.login == '${factory.reviewerLogin}'`,
    );
    expect(judge.if).toContain(
      `!startsWith(github.event.pull_request.head.ref, '${factory.mergeQueue.branchPrefix}')`,
    );
  });

  test("checks out main's tip in both jobs, never the pull request's head, with no stored credentials", () => {
    for (const job of [judge, publish]) {
      const checkouts = job.steps.filter(({ uses }) =>
        uses?.startsWith('actions/checkout@'),
      );
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0]!.with).toMatchObject({
        ref: 'main',
        'persist-credentials': false,
      });
    }
    expect(workflowText).not.toMatch(/head\.sha|head_ref|github\.head_ref/);
  });

  test('installs with no package scripts', () => {
    const installs = judge.steps.filter(({ run }) =>
      run?.includes('pnpm install'),
    );
    expect(installs.map(({ run }) => run)).toEqual([
      'pnpm install --frozen-lockfile --ignore-scripts',
    ]);
  });

  test("judges with the committed project file, no installation's override, and the queue's own variables", () => {
    const step = judge.steps.find(({ id }) => id === 'judge')!;
    expect(step.run).toContain('node scripts/factory/review-gates-check.ts');
    expect(step.env).toMatchObject({
      FACTORY_PRODUCT_DIR: '${{ github.workspace }}',
      FACTORY_HOME: '${{ runner.temp }}/factory-home',
      [factory.mergeQueue.variable]:
        `\${{ vars.${factory.mergeQueue.variable} }}`,
      [factory.mergeQueue.freezeVariable]:
        `\${{ vars.${factory.mergeQueue.freezeVariable} }}`,
    });
  });

  test('the key reaches one step, which runs one dependency-free script from a sparse checkout', () => {
    expect(workflowText.match(/secrets\./g)).toHaveLength(1);
    const keyed = publish.steps.filter((step) =>
      Object.values(step.env ?? {}).some((value) => value.includes('secrets.')),
    );
    expect(keyed).toHaveLength(1);
    expect(keyed[0]!.run).toBe('node scripts/ci/review-gates-publish.ts');
    expect(keyed[0]!.env).toMatchObject({
      CHECK_NAME: gate.name,
      BASE: factory.base,
      APP_KEY: '${{ secrets.REVIEW_GATES_APP_KEY }}',
      APP_ID: '${{ vars.REVIEW_GATES_APP_ID }}',
    });
    expect(
      publish.steps.map(({ uses, run }) => uses?.split('@')[0] ?? run),
    ).toEqual([
      'actions/checkout',
      'actions/setup-node',
      'node scripts/ci/review-gates-publish.ts',
    ]);
    const checkout = publish.steps[0]!.with!;
    expect(String(checkout['sparse-checkout']).trim().split('\n')).toEqual([
      '.nvmrc',
      'scripts/ci/review-gates-publish.ts',
      'scripts/factory/entry-point.ts',
    ]);
    expect(checkout['sparse-checkout-cone-mode']).toBe(false);
  });

  test('puts no expression into a shell script, and pins every action to a commit', () => {
    for (const job of [judge, publish])
      for (const step of job.steps) {
        if (step.run) expect(step.run).not.toContain('${{');
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      }
  });

  test('lets the newest event of a pull request decide, in each job apart', () => {
    expect(judge.concurrency).toMatchObject({
      group: expect.stringMatching(/^review-gates-judge-/),
      'cancel-in-progress': true,
    });
    expect(publish.concurrency).toMatchObject({
      group: 'review-gates-publish-${{ needs.judge.outputs.pr }}',
      'cancel-in-progress': true,
    });
  });
});

describe("Mergify's queue rules", () => {
  const mergify = parse(text('.mergify.yml')) as {
    queue_rules: {
      name: string;
      queue_conditions: unknown[];
      merge_conditions: unknown[];
    }[];
  };
  const condition = `check-success = @${gate.app.slug}/${gate.name}`;

  test("require the app's check to enter either queue", () => {
    expect(mergify.queue_rules.map(({ name }) => name)).toEqual([
      'fork',
      'default',
    ]);
    for (const rule of mergify.queue_rules)
      expect(rule.queue_conditions).toContain(condition);
  });

  test('and not to merge a queue draft, which no run judges', () => {
    for (const rule of mergify.queue_rules)
      expect(JSON.stringify(rule.merge_conditions)).not.toContain(gate.name);
  });

  test('the app is not GitHub Actions', () => {
    expect(gate.app.slug).not.toBe('github-actions');
    expect(gate.app.id).not.toBe(15368);
  });
});

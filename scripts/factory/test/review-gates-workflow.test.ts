import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';

// The review-gates workflow holds the review-gates app's key, so its shape is
// the boundary G6 ruled on (docs/plans/review-gates-check.md): only main's
// code runs, no job checks out the pull request's head (a workflow_run from a
// fork's event runs with this repository's secrets), the finding and judging
// jobs hold no secret and only read, the publishing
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
  needs?: string;
  environment?: unknown;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  steps: Step[];
}
const workflow = parse(workflowText) as {
  on: Record<string, Record<string, unknown> | null>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const { find, judge, publish } = workflow.jobs as {
  find: Job;
  judge: Job;
  publish: Job;
};
const jobs = [find, judge, publish];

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
    expect(find.environment).toBeUndefined();
    expect(judge.environment).toBeUndefined();
    expect(Object.keys(workflow.jobs)).toEqual(['find', 'judge', 'publish']);
  });

  test("runs only on events that run main's own workflow file, never on a branch's", () => {
    // GitHub blocks pull_request_target in a public repository by default.
    expect(Object.keys(workflow.on).sort()).toEqual([
      'issue_comment',
      'workflow_dispatch',
      'workflow_run',
    ]);
    expect(workflow.on.workflow_run).toEqual({
      workflows: ['Public text'],
      types: ['completed'],
    });
    expect(find.if).toContain("github.ref == 'refs/heads/main'");
    expect(judge.needs).toBe('find');
    expect(judge.if).toBe("needs.find.outputs.pr != ''");
    expect(publish.needs).toBe('judge');
  });

  test("follows Public text, whose events are a new head, a reopening and an edit, for a fork's pull request too", () => {
    const publicText = parse(text('.github/workflows/public-text.yml')) as {
      name: string;
      on: { pull_request: { types: string[] } };
    };
    expect(publicText.name).toBe('Public text');
    expect(publicText.on.pull_request.types).toEqual(
      expect.arrayContaining(['opened', 'edited', 'synchronize', 'reopened']),
    );
    expect(find.if).toContain(
      "github.event.workflow_run.event == 'pull_request'",
    );
  });

  test("finds a workflow_run's pull request by the run's head commit and head repository, never by its pull_requests list", () => {
    const step = find.steps.find(({ id }) => id === 'find')!;
    expect(step.env).toMatchObject({
      HEAD_SHA: '${{ github.event.workflow_run.head_sha }}',
      HEAD_REPOSITORY:
        '${{ github.event.workflow_run.head_repository.full_name }}',
      BASE: factory.base,
    });
    expect(step.run).toContain(
      'select(.head.sha == env.HEAD_SHA and .head.repo.full_name == env.HEAD_REPOSITORY and .base.ref == env.BASE)',
    );
    expect(workflowText).not.toContain('workflow_run.pull_requests');
    // The judge publishes nothing unless that head is still the pull request's.
    const judging = judge.steps.find(({ id }) => id === 'judge')!;
    expect(judging.env).toMatchObject({
      PR: '${{ needs.find.outputs.pr }}',
      HEAD: '${{ needs.find.outputs.head }}',
    });
    expect(judging.run).toContain(
      'node scripts/factory/review-gates-check.ts "$PR" ${HEAD:+"$HEAD"}',
    );
  });

  test('grants no permission by default; the finding and judging jobs only read, the publishing job reads contents and pull requests', () => {
    expect(workflow.permissions).toEqual({});
    expect(find.permissions).toEqual({ 'pull-requests': 'read' });
    expect(judge.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(publish.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  test("starts a comment run only for the reviewers' login, and skips the queue's drafts", () => {
    expect(find.if).toContain(
      `github.event.comment.user.login == '${factory.reviewerLogin}'`,
    );
    expect(find.if).toContain(
      `!startsWith(github.event.workflow_run.head_branch, '${factory.mergeQueue.branchPrefix}')`,
    );
  });

  test("checks out main's tip in the judging and publishing jobs, never the pull request's head, with no stored credentials", () => {
    expect(
      find.steps.filter(({ uses }) => uses?.startsWith('actions/checkout@')),
    ).toEqual([]);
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
    expect(workflowText).not.toMatch(/head_ref|pull_request\.head/);
    // The run's head commit is read as data by find alone, and reaches the
    // judge only as the head the pull request must still be at.
    for (const job of jobs)
      for (const step of job.steps)
        if (step.uses)
          expect(JSON.stringify(step.with ?? {})).not.toMatch(
            /workflow_run|needs\.find/,
          );
    expect(workflowText.match(/workflow_run\.head_sha/g)).toHaveLength(1);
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
    for (const job of jobs)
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

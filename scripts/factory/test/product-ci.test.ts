// The product's CI job and step names come from the project (`product.ci`),
// never from the factory's code.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { isNoVerdict, isRollUp, ROLL_UPS } from '../ci-jobs.ts';
import { checkoutRecord, FULL_RUN_INPUTS } from '../main-safety-github.ts';
import { PRODUCT_CI } from '../project.ts';
import { classifyCancelledQueueAttempt } from '../queue-runs.ts';
import { defaultProjectYaml, projectFixture } from './project-fixture.ts';

const exampleCi = (
  parse(defaultProjectYaml()) as { product: { ci: Record<string, unknown> } }
).product.ci;

test("the factory's code names no job or step of a product's CI", () => {
  // Each of these was a literal of one product's CI before `product.ci`.
  const literals =
    /Local stack|Credential-free|checks-\(|checks-fast|Classify changed paths|Prepare CI placement|Select queue lanes|Record equivalent checkout|CI lanes: |train-watch|'real-stack'|'CI result'|Report the required|Require a report from|Report the run's result|Merge visual|draft: verify locally|Full-run criterion coverage|Collect failing specs/;
  for (const file of ['ci-jobs.ts', 'queue-runs.ts', 'main-safety-github.ts'])
    expect(
      readFileSync(join(import.meta.dirname, '..', file), 'utf8'),
      file,
    ).not.toMatch(literals);
});

test("the example project's product.ci is what the readers use", () => {
  expect(Object.keys(ROLL_UPS)).toEqual(
    (exampleCi.rollUps as { job: string }[]).map(({ job }) => job),
  );
  expect(isRollUp('checks')).toBe(true);
  expect(ROLL_UPS.checks!.test('checks-web (2)')).toBe(true);
  // A name the project does not list is no roll-up, whatever it looks like.
  expect(isRollUp('constructor')).toBe(false);
  expect(isNoVerdict('train-watch')).toBe(true);
  expect(isNoVerdict('Lint (advisory)')).toBe(true);
  expect(isNoVerdict('train-watch-2')).toBe(false);
  expect(FULL_RUN_INPUTS).toEqual(['mainSafetyNet', 'real-stack']);
  expect(PRODUCT_CI.laneSelector?.always).toEqual(['static']);
  expect(PRODUCT_CI.failureList).toEqual(exampleCi.failureList);
});

test('a propagation entry with browserReports takes the browser report jobs as producers', () => {
  const entry = PRODUCT_CI.queuePropagation.find(
    ({ job }) => job === 'Full-run criterion coverage',
  )!;
  expect(
    entry.producers.some((pattern) => pattern.test('Accessibility scans (3)')),
  ).toBe(true);
  const plain = PRODUCT_CI.queuePropagation.find(
    ({ job }) => job === 'checks',
  )!;
  expect(
    plain.producers.some((pattern) => pattern.test('Accessibility scans (3)')),
  ).toBe(false);
});

test('a failed job the project names no propagation for makes a cancelled attempt failed', () => {
  const jobs = [
    {
      name: 'Some other job',
      conclusion: 'failure',
      steps: [{ name: "Report the run's result", conclusion: 'failure' }],
    },
    { name: 'checks-web', conclusion: 'cancelled', steps: [] },
  ];
  expect(classifyCancelledQueueAttempt({ total_count: 2, jobs })).toBe(
    'failed',
  );
});

test('the equivalent checkout step is read from the project template', () => {
  const record = checkoutRecord('Record a checkout for #{pr} at {sha}.', 42);
  expect(record.test(`Record a checkout for #42 at ${'a'.repeat(40)}.`)).toBe(
    true,
  );
  // The template's text is literal, and the number and commit are exact.
  expect(record.test(`Record a checkout for #42 at ${'a'.repeat(40)}x`)).toBe(
    false,
  );
  expect(record.test(`Record a checkout for #420 at ${'a'.repeat(40)}.`)).toBe(
    false,
  );
  expect(record.test(`Record a checkout for #42 at ${'a'.repeat(39)}.`)).toBe(
    false,
  );
  expect(
    checkoutRecord('PR (#{pr}) {sha}', 7).test(`PR (#7) ${'b'.repeat(40)}`),
  ).toBe(true);
});

test('a project with no product.ci gets every default: no roll-up, no propagation, no queue-skipped lane and only mainSafetyNet', async () => {
  const config = parse(defaultProjectYaml()) as {
    product: Record<string, unknown>;
  };
  delete config.product.ci;
  const checkout = projectFixture(
    testTempDir('product-ci-unset-'),
    stringify(config),
  );
  const saved = process.env.FACTORY_PRODUCT_DIR;
  process.env.FACTORY_PRODUCT_DIR = checkout;
  vi.resetModules();
  try {
    const project = await import('../project.ts');
    const jobs = await import('../ci-jobs.ts');
    const safety = await import('../main-safety-github.ts');
    const queue = await import('../queue-runs.ts');
    expect(project.PRODUCT.repo).toBe(
      (config.product as { repo: string }).repo,
    );
    // Unset, a roll-up's failure counts as its own, the automatic revert's
    // classification included (main-revert.ts reads isRollUp).
    expect(jobs.ROLL_UPS).toEqual({});
    expect(jobs.isRollUp('checks')).toBe(false);
    expect(jobs.isNoVerdict('train-watch')).toBe(false);
    expect(jobs.isNoVerdict('Lint (advisory)')).toBe(true);
    expect(safety.FULL_RUN_INPUTS).toEqual(['mainSafetyNet']);
    // Without the result, paths and checkout-record names the safety net
    // finds no queue run, and asks GitHub nothing.
    const calls: string[][] = [];
    const github = safety.safetyGitHub((command, args) => {
      calls.push([command, ...args]);
      return { code: 1, stdout: '', stderr: 'unexpected' };
    }, 'product');
    expect(
      github.skipped({
        sha: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        pull: 3,
        time: 0,
      }),
    ).toBeNull();
    expect(calls).toEqual([]);
    // Without the failure list's job and step, no failure list is read:
    // nothing is replayed or attributed, and GitHub is not asked.
    expect(github.failures(12)).toBeNull();
    expect(calls).toEqual([]);
    // No propagation: a failed job makes a cancelled attempt failed.
    const failed = [
      {
        name: 'checks',
        conclusion: 'failure',
        steps: [{ name: 'Report the required checks', conclusion: 'failure' }],
      },
      { name: 'checks-web', conclusion: 'cancelled', steps: [] },
    ];
    expect(
      queue.classifyCancelledQueueAttempt({ total_count: 2, jobs: failed }),
    ).toBe('failed');
  } finally {
    if (saved === undefined) delete process.env.FACTORY_PRODUCT_DIR;
    else process.env.FACTORY_PRODUCT_DIR = saved;
    vi.resetModules();
  }
});

test("a dispatch input the workflow does not declare is not found on the inputs object's prototype", async () => {
  const config = parse(defaultProjectYaml()) as {
    product: Record<string, unknown>;
  };
  config.product.ci = { fullRunInputs: ['constructor'] };
  const checkout = projectFixture(
    testTempDir('product-ci-inputs-'),
    stringify(config),
  );
  const saved = process.env.FACTORY_PRODUCT_DIR;
  process.env.FACTORY_PRODUCT_DIR = checkout;
  vi.resetModules();
  try {
    const safety = await import('../main-safety-github.ts');
    const workflow = (inputs: string[]) =>
      stringify({
        on: {
          workflow_dispatch: {
            inputs: Object.fromEntries(
              inputs.map((name) => [name, { type: 'boolean' }]),
            ),
          },
        },
      });
    expect(safety.fullRunDispatchable(workflow(['mainSafetyNet']))).toBe(false);
    expect(
      safety.fullRunDispatchable(workflow(['mainSafetyNet', 'constructor'])),
    ).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.FACTORY_PRODUCT_DIR;
    else process.env.FACTORY_PRODUCT_DIR = saved;
    vi.resetModules();
  }
});

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { NO_RUNNER_FLEET } from '../project-defaults.ts';

const workflowText = readFileSync(
  join(import.meta.dirname, '../../../.github/workflows/ci.yml'),
  'utf8',
);
const workflow = parse(workflowText) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<
    string,
    {
      'runs-on': unknown;
      'timeout-minutes'?: unknown;
      steps: { name?: string; if?: string }[];
    }
  >;
};

test.each(['checks', 'linux-setup', 'result'])(
  '%s always runs on a hosted image, with no secret',
  (name) => {
    const job = workflow.jobs[name]!;
    expect(job['runs-on']).toBe('ubuntu-24.04');
    expect(typeof job['timeout-minutes']).toBe('number');
    expect(JSON.stringify(job)).not.toContain('secrets');
  },
);

test('Setup on Linux runs the plan and then the install, with Corepack’s pnpm and a running user manager', () => {
  const steps = (
    workflow.jobs['linux-setup']!.steps as { name?: string; run?: string }[]
  ).map((step) => step.run ?? step.name ?? '');
  const at = (text: string) => steps.findIndex((step) => step.includes(text));
  const corepack = at('corepack enable pnpm');
  const linger = at('loginctl enable-linger');
  const plan = at('node scripts/ci/linux-setup-plan.ts');
  const install = at('node scripts/ci/linux-install.ts');
  expect([corepack, linger, plan, install].every((index) => index >= 0)).toBe(
    true,
  );
  expect(corepack).toBeLessThan(plan);
  expect(linger).toBeLessThan(plan);
  expect(plan).toBeLessThan(install);
});

test('only pull_request and push start it, with a read-only token', () => {
  // pull_request_target or workflow_run would run a fork's code with this
  // repository's token and secrets.
  expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'push']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  for (const [name, job] of Object.entries(jobs))
    for (const level of Object.values(job.permissions ?? {}))
      expect(level, name).toBe('read');
});

test('every action is pinned to a full commit', () => {
  const uses = [...workflowText.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map(
    ([, ref]) => ref!,
  );
  expect(uses.length).toBeGreaterThan(0);
  for (const ref of uses)
    expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
});

const workflowFiles = readdirSync(
  join(import.meta.dirname, '../../../.github/workflows'),
).filter((file) => /\.ya?ml$/.test(file));

interface RunnerJob {
  'runs-on': unknown;
  strategy?: { matrix?: Record<string, unknown> };
}

// Actions looks up matrix properties without regard to case. Reject collisions
// so a second spelling cannot replace a label we have already checked.
function matrixFields(value: unknown): Map<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const fields = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) {
    const name = key.toLowerCase();
    if (fields.has(name)) return;
    fields.set(name, item);
  }
  return fields;
}

// Approve only images this repository uses. A group can select an installation's
// machine even with a hosted-looking label. Unknown expressions fail closed.
function hosted(job: RunnerJob): boolean {
  const image = (label: unknown) => label === 'ubuntu-24.04';
  const runner = job['runs-on'];
  if (Array.isArray(runner)) return runner.length === 1 && image(runner[0]);
  if (typeof runner !== 'string') return false;
  const expression = /^\$\{\{\s*(.*?)\s*\}\}$/.exec(runner)?.[1];
  if (!expression) return image(runner);
  const literal = /^'([^']+)'$/.exec(expression);
  if (literal) return image(literal[1]);
  const axis = /^matrix\.([\w-]+)$/i.exec(expression)?.[1]?.toLowerCase();
  const matrix = matrixFields(job.strategy?.matrix);
  if (!axis || !matrix || ['include', 'exclude'].includes(axis)) return false;
  const values = matrix.get(axis);
  const include = matrix.has('include') ? matrix.get('include') : [];
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.every(image) &&
    Array.isArray(include) &&
    include.every((entry) => {
      const fields = matrixFields(entry);
      return fields && (!fields.has(axis) || image(fields.get(axis)));
    })
  );
}

test.each(workflowFiles)('%s uses only GitHub-hosted runners', (file) => {
  const source = readFileSync(
    join(import.meta.dirname, '../../../.github/workflows', file),
    'utf8',
  );
  const { jobs } = parse(source) as { jobs: Record<string, RunnerJob> };
  for (const [name, job] of Object.entries(jobs))
    expect(hosted(job), name).toBe(true);
});

test.each([
  { 'runs-on': 'crewmill' },
  {
    'runs-on':
      "${{ github.event.repository.private && 'crewmill' || 'ubuntu-24.04' }}",
  },
  { 'runs-on': ['ubuntu-24.04', 'self-hosted'] },
  { 'runs-on': { group: 'private', labels: 'ubuntu-24.04' } },
  {
    'runs-on': '${{ matrix.os }}',
    strategy: { matrix: { os: ['ubuntu-24.04', 'private'] } },
  },
  {
    'runs-on': '${{ matrix.os }}',
    strategy: {
      matrix: { os: ['ubuntu-24.04'], include: [{ os: 'private' }] },
    },
  },
  { 'runs-on': "${{ 'crewmill' }}" },
  { 'runs-on': '${{ inputs.runner }}' },
])('rejects an untrusted runner %j', (job) => {
  expect(hosted(job)).toBe(false);
});

test.each([
  { os: ['ubuntu-24.04'], include: [{ OS: 'crewmill' }] },
  { os: ['ubuntu-24.04'], OS: ['crewmill'] },
  { os: ['ubuntu-24.04'], Include: [{ os: 'crewmill' }] },
  { os: ['ubuntu-24.04'], include: [{ os: 'ubuntu-24.04', OS: 'crewmill' }] },
  { os: ['ubuntu-24.04'], include: [['crewmill']] },
  { os: ['ubuntu-24.04'], include: [], INCLUDE: [{ os: 'crewmill' }] },
])('rejects ambiguous or unsafe runner matrices %j', (matrix) => {
  expect(hosted({ 'runs-on': '${{ matrix.os }}', strategy: { matrix } })).toBe(
    false,
  );
});

test.each(['Include', 'EXCLUDE'])('rejects reserved axis %s', (axis) => {
  expect(
    hosted({
      'runs-on': '${{ matrix.' + axis + ' }}',
      strategy: { matrix: { [axis]: ['ubuntu-24.04'] } },
    }),
  ).toBe(false);
});

test('resolves hosted labels in lists, matrices and literal expressions', () => {
  expect(
    hosted({
      'runs-on': '${{ matrix.OS }}',
      strategy: {
        matrix: { os: ['ubuntu-24.04'], include: [{ OS: 'ubuntu-24.04' }] },
      },
    }),
  ).toBe(true);
  expect(hosted({ 'runs-on': ['ubuntu-24.04'] })).toBe(true);
  expect(
    hosted({
      'runs-on': '${{ matrix.os }}',
      strategy: { matrix: { os: ['ubuntu-24.04'] } },
    }),
  ).toBe(true);
  expect(hosted({ 'runs-on': "${{ 'ubuntu-24.04' }}" })).toBe(true);
});

type StorageJob = RunnerJob & { uses?: string; steps?: Step[] };

function storageJobs(file: string): Record<string, StorageJob> {
  const path = join(import.meta.dirname, '../../../.github/workflows', file);
  return parse(readFileSync(path, 'utf8')).jobs;
}

test.each(workflowFiles)(
  '%s permits only the bounded Inbox artifact upload',
  (file) => {
    // Storage is billed on every runner. An unfamiliar action needs an explicit
    // check here too, since matching one upload action by name misses wrappers.
    const uploads = [];
    for (const [name, job] of Object.entries(storageJobs(file))) {
      expect(job.uses, name).toBeUndefined();
      for (const step of job.steps ?? []) {
        if (!step.uses) continue;
        if (step.uses.startsWith('actions/upload-artifact@')) {
          uploads.push({ name, step });
        } else {
          expect(step.uses, name).toMatch(
            /^(actions\/(checkout|setup-node)|pnpm\/action-setup)@[a-f0-9]{40}$/,
          );
        }
      }
    }
    if (file !== 'capture.yml') {
      expect(uploads).toEqual([]);
      return;
    }
    expect(uploads).toEqual([
      {
        name: 'capture',
        step: {
          uses: expect.stringMatching(
            /^actions\/upload-artifact@[a-f0-9]{40}$/,
          ),
          if: "${{ !cancelled() && steps.sanitize.outcome == 'success' && steps.limit.outcome == 'success' }}",
          with: {
            name: 'inbox-${{ matrix.side }}-${{ github.run_attempt }}',
            path: 'downloads/',
            'if-no-files-found': 'error',
            'retention-days': 7,
          },
        },
      },
    ]);
  },
);

test('the final download gate rejects partial, oversized and unsafe evidence', () => {
  const job = storageJobs('capture.yml').capture!;
  expect(job.strategy?.matrix).toEqual({ side: ['base', 'head'] });
  const steps = job.steps!;
  const [sanitize, limit, upload] = steps.slice(-3);
  expect(sanitize?.id).toBe('sanitize');
  expect(sanitize?.run?.trim().split('\n').at(-1)).toBe(
    '/usr/bin/python3 scripts/ci/capture-clean.py',
  );
  expect(limit).toMatchObject({
    id: 'limit',
    if: '${{ !cancelled() }}',
    env: { SANITIZER_OUTCOME: '${{ steps.sanitize.outcome }}' },
  });
  expect(upload?.uses).toMatch(/^actions\/upload-artifact@/);
  const root = testTempDir('download-limit-');
  const dir = join(root, 'downloads');
  const image = join(dir, 'inbox.png');
  const result = join(dir, 'result.txt');
  function accepts(outcome = 'success') {
    const run = spawnSync('bash', ['-e', '-c', limit!.run!], {
      cwd: root,
      env: { ...process.env, SANITIZER_OUTCOME: outcome },
      encoding: 'utf8',
    });
    if (run.error) throw run.error;
    return run.status === 0;
  }
  mkdirSync(dir);
  expect(accepts()).toBe(false);
  writeFileSync(result, 'x');
  expect(accepts('failure')).toBe(false);
  expect(accepts()).toBe(true);
  writeFileSync(image, 'x');
  truncateSync(image, 8 * 1024 * 1024 - 1);
  expect(accepts()).toBe(true);
  truncateSync(image, 8 * 1024 * 1024);
  expect(accepts()).toBe(false);
  unlinkSync(image);
  symlinkSync(result, image);
  expect(accepts()).toBe(false);
  unlinkSync(image);
  linkSync(result, image);
  expect(accepts()).toBe(false);
  unlinkSync(image);
  mkdirSync(image);
  expect(accepts()).toBe(false);
  chmodSync(dir, 0);
  try {
    expect(accepts()).toBe(false);
  } finally {
    chmodSync(dir, 0o700);
  }
});

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string | number | boolean>;
}
const jobs = workflow.jobs as unknown as Record<
  string,
  {
    if?: string;
    needs?: string | string[];
    permissions?: Record<string, string>;
    steps: Step[];
  }
>;

// The required check: what update.sh and the factory merge job read.
const requireChecks = jobs.result!.steps.find(
  ({ name }) => name === 'Require the checks',
)!;

// With the shell GitHub runs a step's script in when it names none.
const result = (env: Record<string, string>) =>
  spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', requireChecks.run!], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  }).status;

test('Factory CI result requires every other job to succeed', () => {
  expect(Object.keys(jobs).sort()).toEqual(['checks', 'linux-setup', 'result']);
  expect(jobs.checks!.if).toBeUndefined();
  expect(jobs['linux-setup']!.if).toBeUndefined();
  expect(requireChecks.if).toBeUndefined();
  expect(jobs.result!.if).toBe('always()');
  expect(jobs.result!.needs).toEqual(['checks', 'linux-setup']);
  expect(requireChecks.env).toEqual({
    CHECKS: '${{ needs.checks.result }}',
    LINUX_SETUP: '${{ needs.linux-setup.result }}',
  });
  const passed = { CHECKS: 'success', LINUX_SETUP: 'success' };
  expect(result(passed)).toBe(0);
  for (const state of ['failure', 'cancelled', 'skipped']) {
    expect(result({ ...passed, CHECKS: state })).not.toBe(0);
    expect(result({ ...passed, LINUX_SETUP: state })).not.toBe(0);
  }
});

test('both queue rules require the installation status', () => {
  const mergify = readFileSync(
    join(import.meta.dirname, '../../../.mergify.yml'),
    'utf8',
  );
  expect(mergify).toContain('- check-success = Contract runs');
  const { queue_rules } = parse(mergify) as {
    queue_rules: { merge_conditions: unknown[] }[];
  };
  for (const rule of queue_rules)
    expect(rule.merge_conditions).toContain('check-success = Contract runs');
});

test('the settings declare no runner fleet, so the fleet watchdog stays off, and declare the spend report', () => {
  const project = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.factory/project.yml'),
      'utf8',
    ),
  ) as {
    runner?: unknown;
    ops: { fleetSpendReport?: string };
  };
  // Crewmill runs no fleet: with no runner settings the fleet label is empty
  // (NO_RUNNER_FLEET), and the watchdog reads no run for it.
  expect(project.runner).toBeUndefined();
  expect(NO_RUNNER_FLEET.fleetLabels.train).toBe('');
  expect(workflowText).not.toMatch(/fleet/i);
  expect(project.ops.fleetSpendReport).toBe('fleet/spend.json');
});

test('every pull request checks its title, body and commit messages for project names again on each edit, with no secret, and the queue and the merge job require it', () => {
  const text = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.github/workflows/public-text.yml'),
      'utf8',
    ),
  ) as {
    on: { pull_request: { types: string[] } };
    permissions: Record<string, string>;
    jobs: Record<string, { name: string; 'runs-on': string; steps: Step[] }>;
  };
  expect(text.on).toEqual({
    pull_request: { types: ['opened', 'edited', 'synchronize', 'reopened'] },
  });
  expect(text.permissions).toEqual({
    contents: 'read',
    'pull-requests': 'read',
  });
  const job = text.jobs['public-text']!;
  expect(job.name).toBe('Public text');
  expect(job['runs-on']).toBe('ubuntu-24.04');
  const step = job.steps.find(
    ({ run }) => run === 'node scripts/ci/check-public-text.ts',
  );
  expect(step?.env).toEqual({
    PULL_REQUEST: '${{ github.event.pull_request.number }}',
    GITHUB_TOKEN: '${{ github.token }}',
  });
  // It runs the base's checker, never the pull request's copy.
  const checkout = job.steps.find(({ uses }) =>
    uses?.startsWith('actions/checkout@'),
  );
  expect(checkout?.with?.ref).toBe('${{ github.event.pull_request.base.sha }}');
  expect(JSON.stringify(text)).not.toContain('secrets');
  const mergify = parse(
    readFileSync(join(import.meta.dirname, '../../../.mergify.yml'), 'utf8'),
  ) as { queue_rules: { queue_conditions: string[] }[] };
  expect(mergify.queue_rules[0]!.queue_conditions).toContain(
    'check-success = @github-actions/Public text',
  );
  const project = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.factory/project.yml'),
      'utf8',
    ),
  ) as { factory: { requiredChecks: { name: string }[] } };
  expect(project.factory.requiredChecks.map(({ name }) => name)).toContain(
    'Public text',
  );
  // Only there: Factory CI does not run it a second time.
  expect(
    Object.values(jobs).flatMap(({ steps }) =>
      steps.filter(({ run }) => run === 'node scripts/ci/check-public-text.ts'),
    ),
  ).toEqual([]);
});

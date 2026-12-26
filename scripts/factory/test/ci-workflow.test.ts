import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { NO_RUNNER_FLEET } from '../project-defaults.ts';

// The factory's own CI: a commit of main runs on the factory Mac only once it
// passed (update.sh). In a public repository every job but the project
// contract suites runs on a GitHub-hosted runner without a secret; in a private
// one, which pays for hosted minutes, they run on the factory slots. A job on a
// slot proves the slot fresh first.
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

const BY_VISIBILITY = new Set(['checks', 'contract-projects', 'result']);
const SLOT_JOBS = new Set(['contract']);
// Jobs that need a whole machine (systemd's user manager), which a factory
// slot's container is not, so they run on a hosted image in either repository.
const HOSTED_JOBS = new Set(['linux-setup']);
const BY_VISIBILITY_RUNNER =
  "${{ github.event.repository.private && 'crewmill' || 'ubuntu-24.04' }}";
const SLOT = "${{ github.event.repository.private && 'true' || 'false' }}";
const CONTRACT_IF =
  "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && vars.FACTORY_CONTRACT_CI != 'off' && vars.FACTORY_CONTRACT_PROJECTS != '[]'";

test.each(Object.keys(workflow.jobs).filter((name) => !HOSTED_JOBS.has(name)))(
  '%s runs on a hosted image only when public, and proves a factory slot fresh first',
  (name) => {
    const job = workflow.jobs[name]!;
    expect(BY_VISIBILITY.has(name) || SLOT_JOBS.has(name)).toBe(true);
    expect(typeof job['timeout-minutes']).toBe('number');
    const [first] = job.steps as {
      name?: string;
      if?: string;
      env?: Record<string, string>;
    }[];
    expect(first?.name).toBe('Verify fresh factory slot state');
    // Unconditional: no job runs anything before this step.
    expect(first?.if).toBeUndefined();
    if (BY_VISIBILITY.has(name)) {
      expect(job['runs-on']).toBe(BY_VISIBILITY_RUNNER);
      // The step skips the slot checks exactly when runs-on chose a hosted image.
      expect(first?.env).toEqual({ SLOT });
      expect(JSON.stringify(job)).not.toContain('secrets');
    } else {
      expect(job['runs-on']).toEqual(['crewmill']);
      expect(first?.env).toBeUndefined();
    }
  },
);

test.each([...HOSTED_JOBS])(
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

describe('the slot freshness step', () => {
  const step = (
    workflow.jobs.checks!.steps as { name?: string; run?: string }[]
  ).find(({ name }) => name === 'Verify fresh factory slot state')!;
  const check = (SLOT: string) => {
    const dir = testTempDir('slot-check-');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // stat answers "not tmpfs", as on a runner that kept an earlier job's disk.
    standIn(join(bin, 'stat'), '#!/bin/sh\necho apfs\n');
    return spawnSync(
      '/bin/bash',
      ['--noprofile', '--norc', '-e', '-c', step.run!],
      {
        env: { PATH: `${bin}:/usr/bin:/bin`, SLOT, RUNNER_TEMP: dir },
        encoding: 'utf8',
      },
    );
  };

  test('checks the slot for any SLOT but false, and fails one that did not start fresh', () => {
    for (const value of ['true', '', 'yes']) {
      const out = check(value);
      expect(out.status, value).toBe(1);
      expect(out.stdout).toContain(
        '::error::Factory runner did not start with fresh tmpfs at /runner-work.',
      );
    }
  });

  test('skips the slot checks only on a hosted runner', () => {
    const out = check('false');
    expect(out.status).toBe(0);
    expect(out.stdout).toBe(
      'GitHub-hosted runner: nothing left by an earlier job.\n',
    );
  });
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

test('the contract suites skip a fork and a repository that switched them off', () => {
  // A fork gets no secret, so its suites could only fail, and
  // FACTORY_CONTRACT_CI=off turns them off for the whole repository. This is
  // not what keeps a fork off a factory slot: a fork's run uses its own copy of
  // this file, so only a repository with no slot registered is safe for forks.
  expect(jobs['contract-projects']!.if).toBe(CONTRACT_IF);
});

test('the slot report runs after a failure too', () => {
  const reports = Object.values(workflow.jobs).flatMap(({ steps }) =>
    steps.filter(({ name }) => name === 'Report factory slot resource use'),
  );
  expect(reports.map((step) => step.if)).toEqual([
    'always() && github.event.repository.private',
    'always() && github.event.repository.private',
    'always()',
    'always() && github.event.repository.private',
  ]);
});

const workflowFiles = readdirSync(
  join(import.meta.dirname, '../../../.github/workflows'),
).filter((file) => /\.ya?ml$/.test(file));

test.each(workflowFiles)('%s uploads no artifact', (file) => {
  // Artifact storage is billed whatever runner uploads it.
  expect(
    readFileSync(
      join(import.meta.dirname, '../../../.github/workflows', file),
      'utf8',
    ),
  ).not.toMatch(/actions\/upload-artifact@/);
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

test("a pull request's result needs every listed project's contract suite", () => {
  expect(jobs.result!.needs).toEqual([
    'checks',
    'linux-setup',
    'contract-projects',
    'contract',
  ]);
  const pull = {
    CONTRACT_REQUIRED: 'true',
    CHECKS: 'success',
    LINUX_SETUP: 'success',
    PROJECTS: 'success',
    MATRIX: '[{"repo":"example-owner/project","key":"KEY"}]',
    CONTRACT: 'success',
  };
  expect(result(pull)).toBe(0);
  // The replay of a change that broke a project's suite.
  for (const CONTRACT of ['failure', 'cancelled', 'skipped'])
    expect(result({ ...pull, CONTRACT })).not.toBe(0);
  // An unset or malformed list fails the listing, and the suites skip.
  for (const PROJECTS of ['failure', 'cancelled', 'skipped'])
    expect(
      result({ ...pull, PROJECTS, MATRIX: '', CONTRACT: 'skipped' }),
    ).not.toBe(0);
  expect(result({ ...pull, CHECKS: 'failure' })).not.toBe(0);
  for (const LINUX_SETUP of ['failure', 'cancelled', 'skipped'])
    expect(result({ ...pull, LINUX_SETUP })).not.toBe(0);
  // A list of no projects runs no suite.
  expect(result({ ...pull, MATRIX: '[]', CONTRACT: 'skipped' })).toBe(0);
});

test('exactly [] skips the contract jobs, and the result then needs the checks alone', () => {
  // The merge queue takes Contract projects' success in place of the
  // installation's Contract runs (.mergify.yml), so switching the suites off
  // must skip the job, never pass it empty: the job and the result's
  // requirement both test the same switches.
  expect(jobs['contract-projects']!.if).toContain(
    "vars.FACTORY_CONTRACT_PROJECTS != '[]'",
  );
  expect(requireChecks.env!.CONTRACT_REQUIRED).toBe(
    `\${{ ${CONTRACT_IF} && 'true' || 'false' }}`,
  );
  const off = {
    CONTRACT_REQUIRED: 'false',
    CHECKS: 'success',
    LINUX_SETUP: 'success',
    PROJECTS: 'skipped',
    MATRIX: '',
    CONTRACT: 'skipped',
  };
  expect(result(off)).toBe(0);
  expect(result({ ...off, CHECKS: 'failure' })).not.toBe(0);
  // The .mergify.yml fallback names this job and the installation's status.
  const mergify = readFileSync(
    join(import.meta.dirname, '../../../.mergify.yml'),
    'utf8',
  );
  expect(mergify).toContain('- check-success = Contract runs');
  expect(mergify).toContain(
    '- check-success = @github-actions/Contract projects',
  );
});

test("main's result does not wait for a project's suite", () => {
  // update.sh installs a commit of main once this workflow passed on it, so a
  // project's own change must not hold the factory's update.
  expect(jobs['contract-projects']!.if).toBe(CONTRACT_IF);
  expect(jobs.contract!.needs).toBe('contract-projects');
  const push = {
    CONTRACT_REQUIRED: 'false',
    CHECKS: 'success',
    LINUX_SETUP: 'success',
    PROJECTS: 'skipped',
    MATRIX: '',
    CONTRACT: 'skipped',
  };
  expect(result(push)).toBe(0);
  expect(result({ ...push, CHECKS: 'failure' })).not.toBe(0);
  // Setup on Linux gates main as it gates a pull request.
  for (const LINUX_SETUP of ['failure', 'cancelled', 'skipped'])
    expect(result({ ...push, LINUX_SETUP })).not.toBe(0);
});

test("a fork's pull request, or a repository with the suites off, needs the checks alone", () => {
  const requiredWhen = (
    requireChecks as unknown as { env: Record<string, string> }
  ).env.CONTRACT_REQUIRED;
  expect(requiredWhen).toBe(`\${{ ${CONTRACT_IF} && 'true' || 'false' }}`);
  const skipped = {
    CONTRACT_REQUIRED: 'false',
    CHECKS: 'success',
    LINUX_SETUP: 'success',
    PROJECTS: 'skipped',
    MATRIX: '',
    CONTRACT: 'skipped',
  };
  expect(result(skipped)).toBe(0);
  expect(result({ ...skipped, CHECKS: 'failure' })).not.toBe(0);
  expect(result({ ...skipped, CHECKS: 'cancelled' })).not.toBe(0);
});

const CHECKOUT = 'Check out the project with its deploy key';

test("only the project checkout gets a project's deploy key", () => {
  const withKey = jobs.contract!.steps.filter((step) =>
    JSON.stringify(step).includes('secrets['),
  );
  expect(withKey.map(({ name }) => name)).toEqual([CHECKOUT]);
  expect(withKey[0]!.env).toMatchObject({
    KEY: '${{ secrets[matrix.project.key] }}',
    PROJECT: '${{ matrix.project.repo }}',
  });
  const mentions = JSON.stringify(workflow).match(/secrets\[[^\]]*\][^"]*/g);
  expect(mentions).toEqual(['secrets[matrix.project.key] }}']);
});

test('no code from the merge tree or the project runs before the deploy key is used', () => {
  // A step before the keyed checkout could put a git or ssh of its own on the
  // PATH (GITHUB_PATH) and receive the key file the checkout writes.
  const { steps } = jobs.contract!;
  const keyed = steps.findIndex(({ name }) => name === CHECKOUT);
  // Only the inline slot check comes first, while the workspace holds nothing.
  expect(steps.slice(0, keyed + 1).map(({ name }) => name)).toEqual([
    'Verify fresh factory slot state',
    CHECKOUT,
  ]);
  expect(steps[keyed]!.uses).toBeUndefined();
  // The factory merge tree arrives only after the keyed checkout.
  expect(
    steps.findIndex(({ name }) => name === 'Check out the factory merge tree'),
  ).toBe(keyed + 1);
});

describe("the project's checkout and its modelled landing", () => {
  const steps = jobs.contract!.steps;
  const script = (name: string) => steps.find((step) => step.name === name)!;
  const checkout = script(CHECKOUT);
  const model = script("Model the project's landing");
  const URL = 'ssh://git@ssh.github.com:443/example-owner/project.git';

  test('uses SSH on port 443 with pinned GitHub host keys', () => {
    // The factory slots' firewall lets out only HTTP, HTTPS and DNS: port 22
    // timed out on the first provisioned run (run 10188286843).
    expect(checkout.run).toContain(
      'remote add origin "ssh://git@ssh.github.com:443/$PROJECT.git"',
    );
    expect(checkout.run).toContain('-o StrictHostKeyChecking=yes');
    const pinned = checkout.run!.match(/^\[ssh\.github\.com\]:443 (\S+) /gm);
    expect(pinned).toEqual([
      '[ssh.github.com]:443 ssh-ed25519 ',
      '[ssh.github.com]:443 ecdsa-sha2-nistp256 ',
      '[ssh.github.com]:443 ssh-rsa ',
    ]);
  });

  /** A project whose default branch is `trunk`, with pull request 7 open. */
  function project() {
    const root = testTempDir('contract-checkout-');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    git(root, 'init', '--quiet', '--initial-branch=trunk', work);
    const commit = (message: string) =>
      git(work, 'commit', '--quiet', '--allow-empty', '-m', message);
    commit('first');
    commit('base');
    git(work, 'checkout', '--quiet', '-b', 'feature');
    commit('feature');
    git(work, 'checkout', '--quiet', 'trunk');
    git(work, 'merge', '--quiet', '--no-ff', '-m', 'merge', 'feature');
    git(root, 'clone', '--quiet', '--bare', work, remote);
    git(remote, 'update-ref', 'refs/pull/7/merge', 'trunk');
    git(remote, 'update-ref', 'refs/heads/trunk', 'trunk^1');
    const runner = join(root, 'runner');
    mkdirSync(runner);
    const job = join(root, 'job');
    mkdirSync(job);
    const rev = (ref: string) => git(remote, 'rev-parse', ref);
    return { root, remote, runner, job, git, rev };
  }

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  /** Runs a step's script as GitHub does, with the project's URL mapped to the local one. */
  function step(
    run: string,
    at: ReturnType<typeof project>,
    env: Record<string, string>,
  ) {
    return spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', run], {
      cwd: at.job,
      env: {
        ...gitEnv,
        RUNNER_TEMP: at.runner,
        KEY_NAME: 'CONTRACT_KEY_EXAMPLE',
        PROJECT: 'example-owner/project',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.file://${at.remote}.insteadOf`,
        GIT_CONFIG_VALUE_0: URL,
        ...env,
      },
      encoding: 'utf8',
    });
  }

  test('checks out the default branch, shallow, and keeps no key', () => {
    const at = project();
    const out = step(checkout.run!, at, { KEY: 'fake key\n', PAIR: '' });
    expect(out.stderr).toBe('');
    expect(out.status).toBe(0);
    const product = join(at.job, 'product');
    expect(at.git(product, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
    expect(at.git(product, 'rev-parse', 'HEAD')).toBe(at.rev('trunk'));
    expect(at.git(product, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(readdirSync(at.runner)).toEqual([]);

    const landed = step(model.run!, at, { PAIR: '' });
    expect(landed.status).toBe(0);
    expect(at.git(product, 'rev-parse', 'HEAD')).toBe(at.rev('trunk'));
    expect(at.git(product, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe(
      'refs/remotes/origin/trunk',
    );
  });

  test("models a paired pull request's merge as the landed default branch", () => {
    const at = project();
    const PAIR = 'refs/pull/7/merge';
    expect(step(checkout.run!, at, { KEY: 'fake key', PAIR }).status).toBe(0);
    const landed = step(model.run!, at, { PAIR });
    expect(landed.status).toBe(0);
    const product = join(at.job, 'product');
    expect(at.git(product, 'rev-parse', 'HEAD')).toBe(at.rev(PAIR));
    expect(landed.stdout).toContain(
      `Paired head: ${at.rev(`${PAIR}^2`)}, merged onto ${at.rev('trunk')}`,
    );
    expect(landed.stdout).not.toContain('::warning::');
    expect(at.git(product, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe(
      'refs/remotes/origin/trunk',
    );
  });

  test('warns when GitHub merged the pair onto an older default branch', () => {
    const at = project();
    const PAIR = 'refs/pull/7/merge';
    const later = join(at.root, 'later');
    at.git(at.root, 'clone', '--quiet', at.remote, later);
    at.git(later, 'commit', '--quiet', '--allow-empty', '-m', 'later');
    at.git(later, 'push', '--quiet', 'origin', 'trunk');
    expect(step(checkout.run!, at, { KEY: 'fake key', PAIR }).status).toBe(0);
    const landed = step(model.run!, at, { PAIR });
    expect(landed.status).toBe(0);
    expect(landed.stdout).toContain(
      `::warning::GitHub's ${PAIR} is merged onto ${at.rev(`${PAIR}^1`)}, not the current trunk`,
    );
  });

  test('names a closed or merged paired pull request', () => {
    // GitHub drops refs/pull/<n>/merge once the pull request closes.
    const at = project();
    const out = step(checkout.run!, at, {
      KEY: 'fake key',
      PAIR: 'refs/pull/8/merge',
    });
    expect(out.status).toBe(1);
    expect(out.stdout).toBe(
      "::error::example-owner/project has no refs/pull/8/merge: GitHub keeps a pull request's merge ref only while it is open. Change or drop the Contract pair: line and re-run all jobs.\n",
    );
    expect(readdirSync(at.runner)).toEqual([]);
  });

  test("reports a failed connection with git's own error, not a missing default branch", () => {
    // A deploy key not yet added, revoked or rotated, or a network failure:
    // the first thing an operator reads must name it (G6, review 4).
    const at = project();
    const out = step(checkout.run!, at, {
      KEY: 'fake key',
      PAIR: '',
      GIT_CONFIG_KEY_0: `url.file://${join(at.root, 'missing.git')}.insteadOf`,
    });
    expect(out.status).toBe(128);
    expect(out.stdout).toBe('');
    expect(out.stderr).toMatch(/^fatal: /m);
    expect(readdirSync(at.runner)).toEqual([]);
  });

  test('names a project whose HEAD names no branch', () => {
    const at = project();
    at.git(at.remote, 'symbolic-ref', 'HEAD', 'refs/heads/unborn');
    const out = step(checkout.run!, at, { KEY: 'fake key', PAIR: '' });
    expect(out.status).toBe(1);
    expect(out.stdout).toBe(
      '::error::example-owner/project names no default branch.\n',
    );
    expect(readdirSync(at.runner)).toEqual([]);
  });

  test('fails before any fetch without the key', () => {
    const at = project();
    const out = step(checkout.run!, at, { KEY: '', PAIR: '' });
    expect(out.status).toBe(1);
    expect(out.stdout).toBe(
      '::error::The secret CONTRACT_KEY_EXAMPLE, the deploy key of example-owner/project, is not set.\n',
    );
    expect(readdirSync(at.job)).toEqual([]);
  });
});

test('the secret-bearing job reads nothing it does not need, and the body is read without a secret', () => {
  expect(jobs.contract!.permissions).toEqual({ contents: 'read' });
  expect(jobs['contract-projects']!.permissions).toEqual({
    contents: 'read',
    'pull-requests': 'read',
  });
  expect(JSON.stringify(jobs['contract-projects'])).not.toContain('secrets');
});

test('the contract typecheck runs after failed contract tests too', () => {
  // A factory change can break a project's suite on types alone (#264: 19
  // errors from optional settings).
  const { steps } = jobs.contract!;
  const tests = steps.findIndex(
    ({ name }) => name === 'Run the contract tests',
  );
  expect(steps[tests]).toMatchObject({
    id: 'tests',
    run: 'pnpm test:contract',
  });
  expect(steps[tests + 1]).toMatchObject({
    name: 'Typecheck the contract suite',
    if: "${{ !cancelled() && steps.tests.outcome != 'skipped' }}",
    run: 'pnpm typecheck:contract',
  });
});

test('both installs keep their store beside the trees they link into, off the small cache and temp tmpfs', () => {
  // On a factory slot the cache tmpfs is 1 GiB (ENOSPC, run 10208147929).
  // Beside factory/ and product/ the store avoids that limit and lets pnpm
  // hard-link instead of copying each file.
  const installs = jobs.contract!.steps.filter(({ run }) =>
    run?.startsWith('pnpm install'),
  );
  expect(installs.map(({ name }) => name)).toEqual([
    'Install the factory dependencies',
    'Install the project dependencies',
  ]);
  for (const { run } of installs)
    expect(run).toBe(
      'pnpm install --frozen-lockfile --store-dir "$GITHUB_WORKSPACE/pnpm-store"',
    );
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
  // As Factory CI's jobs, and on a slot it first proves it fresh, with the
  // same step as theirs.
  expect(job['runs-on']).toBe(BY_VISIBILITY_RUNNER);
  expect(job.steps[0]).toEqual(
    jobs.checks!.steps.find(
      ({ name }) => name === 'Verify fresh factory slot state',
    ),
  );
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

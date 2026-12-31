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

import { firstApp } from '../setup/first-app.ts';
import {
  manifestForm,
  callbackCode,
  register,
  convert,
} from '../setup/manifest.ts';
import { missingProtection, preflight } from '../setup/publisher-preflight.ts';

function fresh(onRead?: (path: string) => void, type = 'Organization') {
  const f = fixture();
  const org = f.repo.split('/')[0]!;
  const owner = { id: 91, login: org, type };
  const viewer = { ...owner };
  const repository = {
    ...f.repository,
    owner,
    id: 97,
    permissions: { admin: true },
    full_name: f.repo,
  };
  f.project.review.policy = {
    maxRounds: 2,
    default: ['g6'],
    defaultRisk: ['g6'],
    classes: [],
  };
  f.project.factory.gateCheck.app.id = 1;
  let registered = false;
  let installed = false;
  const answers = [
    'register ' + f.repo,
    'verified 42',
    'upload ' + f.repo,
    'verify',
  ];
  const material = Buffer.from('sensitive-material');
  const appData = { ...app, owner: { ...owner }, pem: material };
  const install = {
    app_id: 42,
    account: { ...owner },
    target_type: type,
    id: 31,
    repository_selection: 'selected',
    suspended_at: null,
    permissions: app.permissions,
    events: [],
  };
  const selected = {
    total_count: 1,
    repositories: [{ id: 97, full_name: f.repo }],
  };
  const writes: string[][] = [];
  const lines: string[] = [];
  let uploaded = false;
  let id = false;
  const stages: string[] = [];
  const revoked: string[] = [];
  const tree = {
    truncated: false,
    tree: [
      { path: '.github/workflows/review-gates.yml' },
      { path: 'scripts/factory/queue.ts' },
      { path: 'scripts/train/fixed-issues.ts' },
    ],
  };
  const cancel = new AbortController();
  const state = {
    interrupt: '',
    keyReads: 0,
    failKey: false,
    configured: false,
    existing: false,
    moveTip: false,
    wrongVariable: false,
    afterApproval: () => {},
    afterUpload: () => {},
    afterInstall: () => {},
  };
  const run: Runner = (cmd, args) => {
    if (args.includes('POST')) {
      writes.push(args);
      id = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    const path = args.at(-1)!;
    onRead?.(path);
    function read() {
      if (path === 'user') return viewer;
      if (path === 'repos/' + f.repo) return repository;
      if (path.endsWith('/commits/main') && state.moveTip)
        return { sha: passing };
      if (
        path.endsWith('/variables/REVIEW_GATES_APP_ID') &&
        state.wrongVariable
      )
        return { ...f.variable, value: '17' };
      if (path.includes('/git/trees/')) return tree;
      if (path.endsWith('/secrets')) {
        if (writes.length) state.keyReads++;
        const present = uploaded || state.configured;
        return { total_count: +present, secrets: present ? [f.secret] : [] };
      }
      if (path.endsWith('/variables'))
        return {
          total_count: +id,
          variables: id ? [{ ...f.variable, name: 'REVIEW_GATES_APP_ID' }] : [],
        };
      if (path.includes('/installations?'))
        return {
          total_count: +(installed || state.existing),
          installations:
            installed || state.existing
              ? [{ app_slug: app.slug, app_id: 42 }]
              : [],
        };
      if (path.includes('/deployment-branch-policies?'))
        return { total_count: 1, branch_policies: [f.branch] };
      if (path.endsWith('/variables/REVIEW_GATES_APP_ID') && !id) return {};
      return JSON.parse(f.run(cmd, ['api', path]).stdout);
    }
    return { code: 0, stdout: JSON.stringify(read()), stderr: '' };
  };
  // Resume from poll as the real network and child-process replies can.
  // An already settled mock can give even a single immediate a fresh poll.
  const poll = () => readFile(import.meta.filename);
  const flow = {
    uploadKey: async (args: string[], key: Buffer, signal?: AbortSignal) => {
      writes.push(args);
      uploaded =
        !state.failKey && key.equals(Buffer.from('sensitive-material'));
      if (state.interrupt === 'during') {
        cancel.abort();
        expect(signal?.aborted).toBe(true);
      }
      await poll();
      return uploaded;
    },
    register: async () => 'temporary-code',
    convert: async () => appData,
    jwt: () => 'ephemeral',
    github: async (path: string, token: string, method?: string) => {
      if (path === 'app') return appData;
      if (path.startsWith('app/installations?')) return [install];
      if (path.endsWith('/access_tokens')) return { token: 'temporary-token' };
      if (path === 'installation/token') {
        if (method === 'DELETE' && token === 'temporary-token')
          revoked.push(path);
        state.afterInstall();
        await poll();
        return null;
      }
      if (path.startsWith('installation/repositories?')) return selected;
      throw new Error(path);
    },
  };
  const start = () =>
    firstApp(
      run,
      [f.repo, passing, failing],
      async (prompt) => {
        if (prompt.startsWith('Type upload') && state.interrupt === 'before') {
          cancel.abort();
          cancel.signal.throwIfAborted();
        }
        const answer = answers.shift()!;
        if (prompt.startsWith('Confirm no prior')) state.afterApproval();
        if (prompt.startsWith('Type upload') && answer === 'upload ' + f.repo)
          installed = true;
        if (prompt.startsWith('Type verify') && answer === 'verify')
          f.project.factory.gateCheck.app.id = 42;
        if (prompt.startsWith('Type verify')) state.afterUpload();
        return answer;
      },
      (line) => lines.push(line),
      flow,
      (_, stage) => {
        stages.push(stage);
        if (stage === 'registration') {
          if (registered) throw new Error('duplicate');
          registered = true;
        }
      },
      cancel.signal,
    );
  return {
    f,
    run,
    tree,
    material,
    cancel,
    viewer,
    repository,
    state,
    stages,
    revoked,
    flow,
    appData,
    answers,
    install,
    selected,
    lines,
    writes,
    start,
  };
}

test.each(['User', 'Organization'])(
  'registration and settings for %s',
  async (type) => {
    const reads: string[] = [];
    const t = fresh((path) => reads.push(path), type);
    const login = t.repository.owner.login;
    const base =
      'https://github.com' +
      (type === 'User' ? '' : '/organizations/' + login) +
      '/settings/apps/';
    const html = manifestForm(
      t.repository.owner,
      'example-review',
      'http://127.0.0.1:3000/return',
      'once',
    );
    expect(html).toContain('action="' + base + 'new?state=once"');
    expect(await t.start()).toBe(0);
    expect(t.lines.join(' ')).toContain(base + t.appData.slug);
    expect(
      reads.includes('orgs/' + login + '/installations?per_page=100'),
    ).toBe(type === 'Organization');
    expect(t.writes).toHaveLength(2);
  },
);

test.each(['collaborator', 'switch'])(
  'refuse personal registration for %s',
  async (reason) => {
    const t = fresh(undefined, 'User');
    if (reason === 'switch')
      t.state.afterApproval = () => {
        t.viewer.id++;
      };
    else t.viewer.id++;
    expect(await t.start()).toBe(1);
    expect(t.stages).toEqual([]);
    expect(t.writes).toEqual([]);
  },
);

test('a different browser account cannot supply the personal App', async () => {
  const t = fresh(undefined, 'User');
  t.appData.owner.id++;
  expect(await t.start()).toBe(1);
  expect(t.stages).toEqual(['registration']);
  expect(t.writes).toEqual([]);
});

test.each(['User', 'Organization'])(
  'bind App and installation to %s',
  async (type) => {
    for (const field of [
      'owner type',
      'account id',
      'account type',
      'target type',
    ]) {
      const t = fresh(undefined, type);
      const other = type === 'User' ? 'Organization' : 'User';
      if (field === 'owner type') t.appData.owner.type = other;
      if (field === 'account id') t.install.account.id++;
      if (field === 'account type') t.install.account.type = other;
      if (field === 'target type') t.install.target_type = other;
      expect(await t.start()).toBe(1);
      expect(t.stages).toEqual(['registration']);
      expect(t.writes).toEqual([]);
    }
  },
);

test('register once, verify after upload and resume read only', async () => {
  const t = fresh();
  expect(preflight(t.run, t.f.repo).placeholder).toBe(1);
  expect(await t.start()).toBe(0);
  expect(t.writes).toHaveLength(2);
  expect(t.appData.pem).toBe('');
  expect(t.material.every((byte) => byte === 0)).toBe(true);
  expect(t.revoked).toEqual(['installation/token']);
  expect(t.stages).toEqual(['registration', 'uploaded']);
  expect(await t.start()).toBe(0);
  expect(t.writes).toHaveLength(2);
  expect(t.lines.join(' ') + JSON.stringify(t.writes)).not.toMatch(
    /sensitive-material|temporary-code|temporary-token/,
  );
});

test('keep the generated client secret and discard the local copy', async () => {
  const t = fresh();
  Object.assign(t.appData, { client_secrets: [{ id: 1 }] });
  expect(await t.start()).toBe(0);
  const instructions = t.lines.join(' ');
  expect(instructions).toContain('Leave the generated client secret in place');
  expect(instructions).toContain('discards its copy');
  expect(instructions).toContain(
    'Stop if you see a second or unrecognized client secret',
  );
});

test.each([
  'extra secrets',
  'unknown secret',
  'owner',
  'public',
  'client_secrets',
  'request_oauth_on_install',
  'device_flow_enabled',
  'callback_urls',
  'webhook_active',
  'all',
  'second',
  'wrong',
  'permission',
  'drift',
  'refusal',
  'expired',
  'interrupted',
  'unreadable',
])('stop before upload for %s', async (reason) => {
  const t = fresh();
  if (reason === 'extra secrets')
    Object.assign(t.appData, { client_secrets: [{ id: 1 }, { id: 2 }] });
  if (reason === 'unknown secret')
    Object.assign(t.appData, { client_secrets: [null] });
  if (reason === 'owner') t.appData.owner.id++;
  if (
    [
      'public',
      'client_secrets',
      'request_oauth_on_install',
      'device_flow_enabled',
      'callback_urls',
      'webhook_active',
    ].includes(reason)
  )
    Object.assign(t.appData, { [reason]: true });
  if (reason === 'all') t.install.repository_selection = 'all';
  if (reason === 'second') t.selected.total_count++;
  if (reason === 'wrong') t.selected.repositories[0]!.id++;
  if (reason === 'permission')
    t.appData.permissions = { ...app.permissions, checks: 'admin' };
  if (reason === 'drift')
    t.flow.jwt = () => {
      t.f.environment.can_admins_bypass = true;
      return 'auth';
    };
  if (reason === 'refusal') t.answers[0] = 'no';
  if (reason === 'expired')
    t.flow.convert = async () => {
      throw new Error('temporary-code');
    };
  if (reason === 'interrupted') t.answers[2] = 'stop';
  if (reason === 'unreadable') t.answers[1] = '';
  expect(await t.start()).toBe(1);
  if (reason === 'unreadable') {
    expect(t.lines.at(-2)).toContain(
      'single generated client secret were not confirmed',
    );
    expect(t.lines.at(-1)).toContain(
      'Leave the generated client secret in place',
    );
  }
  expect(t.writes).toEqual([]);
  expect(t.lines.join(' ')).not.toMatch(/temporary-code|sensitive-material/);
  expect(t.lines.at(-1)).toContain(
    reason === 'refusal' ? 'existing' : 'missing',
  );
});

test('report every unprotected control and leave settings alone', () => {
  const t = fresh();
  const review = t.f.project.review;
  review.policy.defaultRisk = [];
  const before = JSON.stringify(review);
  expect(
    missingProtection(review, ['.github/workflows/probe.yml', 'proof/run.ts']),
  ).toEqual(
    expect.arrayContaining([
      '.factory/project.yml',
      '.mergify.yml',
      'scripts/ci/review-gates-publish.ts',
      'scripts/factory/entry-point.ts',
      'scripts/factory/review-gates-check.ts',
      'package.json',
      'pnpm-lock.yaml',
      '.nvmrc',
      'CODEOWNERS',
      '.github/CODEOWNERS',
      'docs/CODEOWNERS',
      '.github/workflows/probe.yml',
      'proof/run.ts',
    ]),
  );
  expect(JSON.stringify(review)).toBe(before);
});

const exampleOwner = { type: 'Organization', login: 'example', id: 91 };

test('manifest disables user authorization and validates the exact callback', () => {
  const callback = 'http://127.0.0.1:4000/finish';
  const form = manifestForm(exampleOwner, 'example-review', callback, 'nonce');
  expect(form).toContain('request_oauth_on_install&quot;:false');
  expect(form).toContain('callback_urls&quot;:[]');
  expect(
    callbackCode(callback + '?state=nonce&code=value', callback, 'nonce'),
  ).toBe('value');
  for (const query of [
    '?state=bad&code=value',
    '?state=nonce&code=one&code=two',
    '?state=nonce&code=%2F',
    '?state=nonce&code=' + 'x'.repeat(257),
    '/other?state=nonce&code=value',
  ])
    expect(callbackCode(callback + query, callback, 'nonce')).toBeNull();
});

test('loopback consumes one callback and closes before exchange', async () => {
  let replay = '';
  const code = await register(exampleOwner, 'example-review', (url) => {
    void (async () => {
      const html = await (await fetch(url)).text();
      const state = html.match(/state=([a-f0-9]+)/)![1];
      const callback = html.match(/redirect_url&quot;:&quot;([^&]+)/)![1];
      replay = callback + '?code=one&state=' + state;
      await fetch(replay);
    })();
  });
  expect(code).toBe('one');
  await expect(fetch(replay)).rejects.toThrow();
  await expect(convert('bad/path')).rejects.toThrow();
});

test('an expired conversion cannot start a second registration', async () => {
  const t = fresh();
  let attempts = 0;
  t.flow.register = async () => {
    attempts++;
    throw new Error('registration refused');
  };
  const approval = t.answers[0]!;
  expect(await t.start()).toBe(1);
  t.answers.unshift(approval);
  expect(await t.start()).toBe(1);
  expect(attempts).toBe(1);
  expect(t.writes).toEqual([]);
});

test('after key upload a missing pin leaves the key alone on retry', async () => {
  const t = fresh();
  t.answers[3] = 'stop';
  expect(await t.start()).toBe(1);
  expect(t.lines.at(-1)).toContain('resume');
  expect(t.writes).toHaveLength(2);
  expect(await t.start()).toBe(1);
  expect(t.writes).toHaveLength(2);
});

test('a settings exemption on the project wins even when a later class asks for G6', () => {
  const { f } = fresh();
  const policy = f.project.review.policy;
  policy.classes = [
    {
      name: 'settings',
      paths: [{ source: '^\\.factory/', flags: '' }],
      gates: [],
      risk: ['g6'],
    },
    {
      name: 'controls',
      paths: [{ source: 'project', flags: '' }],
      gates: ['g6'],
      risk: ['g6'],
    },
  ];
  expect(missingProtection(f.project.review, [])).toContain(
    '.factory/project.yml',
  );
});

test('the owner registration form names only the intended grants', () => {
  const html = manifestForm(
    exampleOwner,
    'example-review',
    'http://127.0.0.1:3000/return',
    'once',
  );
  const raw = html.match(/name="manifest" value="([^"]+)"/)![1]!;
  const fields = JSON.parse(raw.replaceAll('&quot;', '"'));
  expect(fields.default_permissions).toEqual({
    checks: 'write',
    metadata: 'read',
  });
  expect(fields.default_events).toEqual([]);
  expect(fields.hook_attributes.active).toBe(false);
  expect(fields.public).toBe(false);
});

test('no user or webhook secret survives exchange and the code never follows a redirect', async () => {
  const requests: Request[] = [];
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json(
        {
          client_secret: 'discarded',
          webhook_secret: 'discarded',
          id: 42,
          pem: 'key',
        },
        { status: 201 },
      );
    };
    const result = await convert('single-use');
    expect(result).not.toHaveProperty('client_secret');
    expect(result).not.toHaveProperty('webhook_secret');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.has('authorization')).toBe(false);
    expect(requests[0]?.redirect).toBe('error');
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.url).toBe(
      'https://api.github.com/app-manifests/single-use/conversions',
    );
  } finally {
    globalThis.fetch = original;
  }
});
import { ownerTerminal, publisherCheckpoint } from '../commands/doctor.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { standIn } from '../../testing/stand-in.ts';
import { join } from 'node:path';

type Trial = ReturnType<typeof fresh>;
const beforeRegistration: [string, (t: Trial) => void][] = [
  [
    'existing App ID',
    (t) => {
      t.f.project.factory.gateCheck.app.id = 123;
    },
  ],
  [
    'queue',
    (t) => {
      t.f.queue.queue_rules[0]!.queue_conditions = [];
    },
  ],
  [
    'workflow',
    (t) => {
      t.f.step.env.BASE = 'wrong';
    },
  ],
  [
    'environment',
    (t) => {
      t.state.configured = true;
    },
  ],
  [
    'already installed',
    (t) => {
      t.state.existing = true;
    },
  ],
  [
    'admin',
    (t) => {
      t.repository.permissions.admin = false;
    },
  ],
  [
    'collaborator on a personal account',
    (t) => {
      t.repository.owner.type = 'User';
    },
  ],
  [
    'truncated tree',
    (t) => {
      t.tree.truncated = true;
    },
  ],
  [
    'after approval',
    (t) => {
      t.state.afterApproval = () => {
        t.f.ruleset.bypass_actors.push({ actor_id: 1 });
      };
    },
  ],
  [
    'unprotected code',
    (t) => {
      t.f.project.review.policy.classes = [
        {
          name: 'unsafe',
          paths: [{ source: '^scripts/factory/', flags: '' }],
          gates: [],
        },
        {
          name: 'unguarded-train',
          paths: [{ source: '^scripts/train/', flags: '' }],
          gates: [],
        },
      ];
    },
  ],
];
test.each(beforeRegistration)(
  'refuse %s before reserving registration',
  async (reason, change) => {
    const t = fresh();
    change(t);
    expect(await t.start()).toBe(1);
    expect(t.stages).toEqual([]);
    expect(t.writes).toEqual([]);
    expect(t.lines.at(-1)).toContain('existing');
    if (reason === 'unprotected code') {
      for (const path of [
        'scripts/factory/entry-point.ts',
        'scripts/factory/review-gates-check.ts',
        'scripts/factory/queue.ts',
        'scripts/train/fixed-issues.ts',
      ]) {
        expect(t.lines.join(' ')).toContain(path);
        expect(t.lines.join('\n').split('\n')).toContain(JSON.stringify(path));
      }
    }
  },
);

test.each([
  'wrong account',
  'wrong App',
  'extra grant',
  'suspended',
  'moved main',
  'failed upload',
])('refuse installation or upload: %s', async (reason) => {
  const t = fresh();
  if (reason === 'wrong account')
    t.install.account = { ...t.install.account, id: 77 };
  if (reason === 'wrong App') t.install.app_id++;
  if (reason === 'extra grant')
    t.install.permissions = { ...t.install.permissions, checks: 'admin' };
  if (reason === 'suspended')
    Object.assign(t.install, { suspended_at: '2026-01-01T00:00:00Z' });
  if (reason === 'moved main')
    t.state.afterInstall = () => {
      t.state.moveTip = true;
    };
  if (reason === 'failed upload') t.state.failKey = true;
  expect(await t.start()).toBe(1);
  expect(t.stages).toEqual(['registration']);
  expect(t.writes.map((args) => args[0])).toEqual(
    reason === 'failed upload' ? ['secret'] : [],
  );
  const why =
    reason === 'moved main'
      ? 'Main moved'
      : reason === 'failed upload'
        ? 'key upload failed'
        : 'Installation identity';
  expect(t.lines.at(-2)).toContain(why);
  expect(t.lines.at(-1)).toContain('missing');
});

test('the probe token is revoked even when the repository differs', async () => {
  const t = fresh();
  t.selected.repositories[0]!.id++;
  expect(await t.start()).toBe(1);
  expect(t.revoked).toEqual(['installation/token']);
  expect(t.writes).toEqual([]);
});

test.each(['variable', 'source', 'identity'])(
  'stop after upload for %s mismatch',
  async (reason) => {
    const t = fresh();
    if (reason === 'variable') t.state.wrongVariable = true;
    if (reason === 'source')
      t.state.afterUpload = () => {
        t.f.failure.conclusion = 'success';
      };
    if (reason === 'identity')
      t.state.afterUpload = () => {
        t.repository.id++;
      };
    expect(await t.start()).toBe(1);
    expect(t.stages).toEqual(['registration', 'uploaded']);
    expect(t.writes).toHaveLength(2);
    expect(t.lines.at(-2)).toContain(
      (
        {
          variable: 'environment variable',
          source: 'check sources',
          identity: 'App pin',
        } as Record<string, string>
      )[reason]!,
    );
    expect(t.lines.at(-1)).toContain('resume');
  },
);

test('registration reserves an exclusive file with only a stage', () => {
  const home = testTempDir('publisher-');
  publisherCheckpoint(71, 'registration', home);
  expect(() => publisherCheckpoint(71, 'registration', home)).toThrow(/EEXIST/);
  expect(
    readFileSync(
      join(home, '.local', 'state', 'crewmill', 'publisher', '71.registration'),
      'utf8',
    ),
  ).toBe('registration');
  publisherCheckpoint(71, 'uploaded', home);
});

test('only the owner terminal can start registration', async () => {
  expect(await ownerTerminal({}, true, true)).toBe(true);
  expect(await ownerTerminal({ PASEO_AGENT_ID: 'agent' }, true, true)).toBe(
    false,
  );
  expect(await ownerTerminal({ FACTORY_AGENT_ROLE: 'lead' }, true, true)).toBe(
    false,
  );
  expect(await ownerTerminal({}, false, true)).toBe(false);
  expect(await ownerTerminal({}, true, false)).toBe(false);
});

test('reject a foreign Host and retire the start link after one read', async () => {
  const controller = new AbortController();
  let show!: (url: string) => void;
  const link = new Promise<string>((resolve) => {
    show = resolve;
  });
  const pending = register(
    exampleOwner,
    'example-review',
    show,
    controller.signal,
  );
  const url = await link;
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(url, { headers: { Host: 'other.invalid' } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(404);
    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(url)).status).toBe(404);
  } finally {
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
  }
  await expect(fetch(url)).rejects.toThrow();
});

test('browser cancellation gives registration recovery without conversion', async () => {
  const t = fresh();
  const abort = new AbortController();
  const result = await firstApp(
    t.run,
    [t.f.repo, passing, failing],
    async () => t.answers.shift()!,
    (line) => {
      if (line.includes('127.0.0.1')) abort.abort();
      else t.lines.push(line);
    },
    { ...t.flow, register },
    () => {},
    abort.signal,
  );
  expect(result).toBe(1);
  expect(t.writes).toEqual([]);
  expect(t.appData.pem).toEqual(Buffer.from('sensitive-material'));
  expect(t.lines.at(-1)).toContain('missing');
});

test('a 200 response cannot complete a manifest exchange', async () => {
  const saved = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ id: 42 }, { status: 200 });
    await expect(convert('one')).rejects.toThrow();
  } finally {
    globalThis.fetch = saved;
  }
});

test.each(['before', 'after', 'during', 'during-missing'])(
  'Ctrl-C %s key upload clears the signing buffer and stops subsequent writes',
  async (when) => {
    const t = fresh();
    t.state.interrupt = when;
    if (when === 'after') t.state.afterInstall = () => t.cancel.abort();
    if (when === 'during-missing') {
      t.state.interrupt = 'during';
      t.state.failKey = true;
    }
    expect(await t.start()).toBe(1);
    expect(t.cancel.signal.aborted).toBe(true);
    expect(t.material.byteLength).toBeGreaterThan(0);
    expect(t.material.every((byte) => byte === 0)).toBe(true);
    expect(t.appData.pem).toBe('');
    expect(t.stages).toEqual(['registration']);
    const started = when.startsWith('during');
    expect(t.writes.map((args) => args[0])).toEqual(started ? ['secret'] : []);
    expect(t.state.keyReads).toBe(Number(started));
    const next = t.lines.at(-1)!;
    if (when === 'during') expect(next).toContain('GitHub now lists the key');
    else if (when === 'during-missing')
      expect(next).toContain('missing on readback');
    else {
      expect(next).toContain('App is registered');
      expect(next).toContain('key was not written');
      expect(next).toContain('remove the unused App');
    }
    expect(t.lines.join(' ')).not.toContain('sensitive-material');
  },
);

test.each(['main tip', 'key metadata'])(
  'deliver a real SIGINT inside the synchronous %s read before the next write',
  async (point) => {
    let sent = false;
    const t = fresh((path) => {
      if (sent) return;
      const finalTip = t.revoked.length === 1 && path.endsWith('/commits/main');
      const readback =
        t.writes.length === 1 && path.endsWith('/secrets/REVIEW_GATES_APP_KEY');
      if (point === 'main tip' ? finalTip : readback) {
        sent = true;
        process.kill(process.pid, 'SIGINT');
      }
    });
    const abort = () => t.cancel.abort();
    process.once('SIGINT', abort);
    try {
      expect(await t.start()).toBe(1);
      expect(sent).toBe(true);
      expect(t.cancel.signal.aborted).toBe(true);
      expect(t.material.every((byte) => byte === 0)).toBe(true);
      expect(t.writes.map((args) => args[0])).toEqual(
        point === 'main tip' ? [] : ['secret'],
      );
      expect(t.lines.at(-1)).toContain(
        point === 'main tip' ? 'key was not written' : 'Never replace',
      );
    } finally {
      process.off('SIGINT', abort);
    }
  },
);

// Capture the uploader's stdout and stderr in a separate process. Its gh
// stand-in sees only synthetic bytes, including a NUL and invalid UTF-8.
test.each(['success', 'failure', 'interrupt'])('gh transport: %s', (mode) => {
  const bin = testTempDir('publisher-gh-');
  standIn(
    join(bin, 'gh'),
    `#!/bin/sh
exec "$TRIAL_NODE" --input-type=commonjs -e '
 const assert=require("node:assert/strict");
 assert.deepEqual(process.argv.slice(1),["secret","set","REVIEW_GATES_APP_KEY"]);
 const bytes=require("node:fs").readFileSync(0);
 assert.deepEqual(bytes,Buffer.from([0,10,13,255,128,65,10]));
 process.stdout.write("discard stdout");
 process.stderr.write("discard stderr");
 require("node:fs").writeFileSync(process.env.TRIAL_READY,"consumed");
 if(process.env.TRIAL_MODE==="interrupt"){
   process.kill(process.ppid,"SIGUSR2");
   setTimeout(()=>process.exit(0),4000);
 }else process.exitCode=process.env.TRIAL_MODE==="success"?0:7;
' "$@"
`,
  );
  const source = new URL('../setup/first-app.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--input-type=module',
      '-e',
      `
   import {uploadKey} from ${JSON.stringify(source)};
   const cancel=new AbortController();
   process.once('SIGUSR2',()=>cancel.abort());
   const ok=await uploadKey(['secret','set','REVIEW_GATES_APP_KEY'],Buffer.from([0,10,13,255,128,65,10]),cancel.signal);
   if(cancel.signal.aborted!==(process.env.TRIAL_MODE==='interrupt'))process.exitCode=3;
   else process.exitCode=ok?0:1;
 `,
    ],
    {
      env: {
        TRIAL_NODE: process.execPath,
        TRIAL_MODE: mode,
        TRIAL_READY: join(bin, 'ready'),
        PATH: bin,
      },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
  expect(result.status).toBe(mode === 'success' ? 0 : 1);
  expect(readFileSync(join(bin, 'ready'), 'utf8')).toBe('consumed');
});

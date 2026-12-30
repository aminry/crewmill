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

function fresh() {
  const f = fixture();
  const org = f.repo.split('/')[0]!;
  const owner = { id: 91, login: org, type: 'Organization' };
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
  const appData = { ...app, owner: { ...owner }, pem: 'sensitive-material' };
  const install = {
    app_id: 42,
    account: owner,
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
  const run: Runner = (cmd, args, options) => {
    if (args[0] === 'secret') {
      writes.push(args);
      uploaded = options?.input === 'sensitive-material';
      return { code: uploaded ? 0 : 1, stdout: '', stderr: '' };
    }
    if (args.includes('POST')) {
      writes.push(args);
      id = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    const path = args.at(-1)!;
    function read() {
      if (path === 'repos/' + f.repo) return repository;
      if (path.includes('/git/trees/'))
        return {
          truncated: false,
          tree: [{ path: '.github/workflows/review-gates.yml' }],
        };
      if (path.endsWith('/secrets'))
        return { total_count: +uploaded, secrets: uploaded ? [f.secret] : [] };
      if (path.endsWith('/variables'))
        return {
          total_count: +id,
          variables: id ? [{ ...f.variable, name: 'REVIEW_GATES_APP_ID' }] : [],
        };
      if (path.includes('/installations?'))
        return {
          total_count: +installed,
          installations: installed ? [{ app_slug: app.slug, app_id: 42 }] : [],
        };
      if (path.includes('/deployment-branch-policies?'))
        return { total_count: 1, branch_policies: [f.branch] };
      if (path.endsWith('/variables/REVIEW_GATES_APP_ID') && !id) return {};
      return JSON.parse(f.run(cmd, ['api', path]).stdout);
    }
    return { code: 0, stdout: JSON.stringify(read()), stderr: '' };
  };
  const flow = {
    register: async () => 'temporary-code',
    convert: async () => appData,
    jwt: () => 'ephemeral',
    github: async (path: string) => {
      if (path === 'app') return appData;
      if (path.startsWith('app/installations?')) return [install];
      if (path.endsWith('/access_tokens')) return { token: 'temporary-token' };
      if (path === 'installation/token') return null;
      if (path.startsWith('installation/repositories?')) return selected;
      throw new Error(path);
    },
  };
  const start = () =>
    firstApp(
      run,
      [f.repo, passing, failing],
      async (prompt) => {
        const answer = answers.shift()!;
        if (prompt.startsWith('Type upload') && answer === 'upload ' + f.repo)
          installed = true;
        if (prompt.startsWith('Type verify') && answer === 'verify')
          f.project.factory.gateCheck.app.id = 42;
        return answer;
      },
      (line) => lines.push(line),
      flow,
      (_, stage) => {
        if (stage === 'registration') {
          if (registered) throw new Error('duplicate');
          registered = true;
        }
      },
    );
  return {
    f,
    run,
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

test('register once, verify after upload and resume read only', async () => {
  const t = fresh();
  expect(preflight(t.run, t.f.repo).placeholder).toBe(1);
  expect(await t.start()).toBe(0);
  expect(t.writes).toHaveLength(2);
  expect(t.appData.pem).toBe('');
  expect(await t.start()).toBe(0);
  expect(t.writes).toHaveLength(2);
  expect(t.lines.join(' ') + JSON.stringify(t.writes)).not.toMatch(
    /sensitive-material|temporary-code|temporary-token/,
  );
});

test.each([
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
      'CODEOWNERS',
      '.github/CODEOWNERS',
      'docs/CODEOWNERS',
      '.github/workflows/probe.yml',
      'proof/run.ts',
    ]),
  );
  expect(JSON.stringify(review)).toBe(before);
});

test('manifest disables user authorization and validates the exact callback', () => {
  const callback = 'http://127.0.0.1:4000/finish';
  const form = manifestForm('example', 'example-review', callback, 'nonce');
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
  const code = await register('example', 'example-review', (url) => {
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
    'example',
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

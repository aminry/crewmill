import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryInit } from '../init.ts';
import type { ProjectFile } from '../project-types.ts';
import { realRunner, type Runner } from '../runner.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
  writeProjectYaml,
} from './project-fixture.ts';

const repo = 'example/seed';
const base = 'trunk';
const branch = 'factory/onboard';
const url = `https://github.com/${repo}.git`;
const agent = '12345678-1234-1234-1234-123456789abc';

function setup(edit: (config: ProjectFile) => void = () => {}) {
  const scratch = testTempDir('factory-init-');
  const config = parse(defaultProjectYaml()) as ProjectFile;
  Object.assign(config.product, { base, repo, owner: 'example' });
  edit(config);
  const remote = projectFixture(
    join(scratch, 'remote'),
    stringify(config),
    base,
  );
  const sha = fixtureGit(remote, 'rev-parse', 'HEAD');
  fixtureGit(remote, 'update-ref', 'refs/pull/3/head', sha);
  rmSync(join(remote, '.factory'), { recursive: true });
  fixtureGit(remote, 'add', '-u');
  fixtureGit(remote, 'commit', '-qm', 'Base has no factory settings');
  const baseHead = fixtureGit(remote, 'rev-parse', 'HEAD');
  const pr = { number: 3, head: sha, base, repo, draft: true };
  const metadata = { repo, branch: base, archived: false };
  const state = {
    draft: false,
    existingSession: false,
    multipleDrafts: false,
    malformedSessions: false,
    /** Runs after each real Git command, with its arguments. */
    afterGit: (() => {}) as (args: string[]) => void,
  };
  const calls: { command: string; args: string[] }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const success = (json: unknown) => ({
    code: 0,
    stdout: JSON.stringify(json),
    stderr: '',
  });
  const run: Runner = (command, args, options) => {
    calls.push({ command, args });
    if (command === 'git') {
      const result = realRunner(
        command,
        args.map((arg) => (arg === url ? `file://${remote}` : arg)),
        options,
      );
      state.afterGit(args);
      return result;
    }
    if (command === 'gh')
      return success(
        args.some((arg) => arg.startsWith(`repos/${repo}/pulls?`))
          ? state.draft
            ? state.multipleDrafts
              ? [pr, { ...pr, number: 4 }]
              : [pr]
            : []
          : metadata,
      );
    if (command !== 'paseo') throw new Error(`Unexpected command ${command}`);
    if (args[0] === 'ls') {
      if (state.malformedSessions) return success({});
      return success(
        state.existingSession && args.includes('--background')
          ? [{ id: agent }]
          : [],
      );
    }
    if (args[0] === 'run') {
      const checkout = args[args.indexOf('--cwd') + 1];
      expect(fixtureGit(checkout, 'branch', '--show-current')).toBe(branch);
      expect(fixtureGit(checkout, 'rev-parse', 'HEAD')).toBe(baseHead);
      expect(options?.env).not.toHaveProperty('PASEO_AGENT_ID');
    }
    state.draft = true;
    return success({ id: agent });
  };
  const deps = {
    run,
    scratch,
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
  };
  return { deps, calls, out, err, pr, metadata, remote, baseHead, state };
}

test('launches one scoped session, then verifies the draft and reuses it on repeat', () => {
  const t = setup();
  expect(factoryInit([repo], t.deps), t.err.join('\n')).toBe(0);
  expect(factoryInit([repo], t.deps), t.err.join('\n')).toBe(0);
  const launches = t.calls.filter(
    ({ command, args }) => command === 'paseo' && args[0] === 'run',
  );
  expect(launches).toHaveLength(1);
  expect(launches[0].args).toEqual(
    expect.arrayContaining([
      '--new-workspace',
      'local',
      '--mode',
      'auto-review',
      '--label',
      `factory-init=${repo}`,
    ]),
  );
  const prompt = launches[0].args.at(-1);
  for (const subject of [
    repo,
    base,
    branch,
    '.factory/project.yml',
    'AGENTS.md',
    'docs/agents/README.md',
    'light path',
    'label definitions',
    'review and merge policy',
  ])
    expect(prompt).toContain(subject);
  expect(
    t.out.filter((line) =>
      line.includes('Committed project configuration is valid.'),
    ),
  ).toHaveLength(2);
  expect(fixtureGit(t.remote, 'rev-parse', 'HEAD')).toBe(t.baseHead);
});

test('waits for a background onboarding session if no draft exists yet', () => {
  const t = setup();
  t.state.existingSession = true;
  expect(factoryInit([repo], t.deps), t.err.join('\n')).toBe(0);
  const paseo = t.calls
    .filter(({ command }) => command === 'paseo')
    .map(({ args }) => args);
  expect(paseo).toHaveLength(2);
  expect(paseo[0]).toContain('--background');
  expect(paseo[1]).toEqual(['wait', agent, '--timeout', '1200']);
});

test('does not start a session if Paseo returns a non-array session list', () => {
  const t = setup();
  t.state.malformedSessions = true;
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err.join('\n')).toContain(
    'Could not read the Paseo onboarding session list',
  );
  expect(
    t.calls
      .filter(({ command }) => command === 'paseo')
      .map(({ args }) => args[0]),
  ).toEqual(['ls']);
});

test.each([
  ['a fork', { repo: 'example/fork' }],
  ['a ready PR', { draft: false }],
  ['the wrong base', { base: 'main' }],
] as const)('refuses %s before fetching or launching', (_name, fields) => {
  const t = setup();
  t.state.draft = true;
  Object.assign(t.pr, fields);
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err.join('\n')).toContain(
    'Expected one same-repository draft onboarding PR',
  );
  expect(t.calls.map(({ command }) => command)).toEqual(['gh', 'gh']);
});

test('refuses two open PRs on the onboarding branch before fetching or launching', () => {
  const t = setup();
  t.state.draft = true;
  t.state.multipleDrafts = true;
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err.join('\n')).toContain(
    'Expected one same-repository draft onboarding PR',
  );
  expect(t.calls.map(({ command }) => command)).toEqual(['gh', 'gh']);
});

test.each([
  ['an archived repository', { archived: true }],
  ['a redirected repository', { repo: 'example/renamed' }],
] as const)('refuses %s before checking PRs', (_name, fields) => {
  const t = setup();
  Object.assign(t.metadata, fields);
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err.join('\n')).toContain('Expected a writable GitHub repository');
  expect(t.calls.map(({ command }) => command)).toEqual(['gh']);
  expect(existsSync(join(t.deps.scratch, 'onboarding'))).toBe(false);
});

test('removes the temporary checkout when the default branch has invalid configuration', () => {
  const t = setup();
  writeProjectYaml(t.remote, 'invalid: config\n');
  fixtureGit(t.remote, 'add', '.factory/project.yml');
  fixtureGit(
    t.remote,
    'commit',
    '-qm',
    'Invalid configuration on the default branch',
  );
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err.join('\n')).toContain('project.version is required');
  expect(readdirSync(join(t.deps.scratch, 'onboarding', repo))).toEqual([]);
});

test.each([
  [
    'a malformed regex',
    (config: ProjectFile) => {
      config.planId.title.source = '[';
    },
    'valid regular expression',
  ],
  [
    'a field this factory version does not know',
    (config: ProjectFile) => {
      Object.assign(config.task, { misspeltField: true });
    },
    'project.task contains an unknown field',
  ],
  [
    'a different product repo',
    (config: ProjectFile) => {
      config.product.repo = 'example/other';
    },
    'must match the target repository',
  ],
  [
    'a reference to the wrong base',
    (config: ProjectFile) => {
      config.product.base = 'main';
    },
    'must match the default branch trunk',
  ],
] as const)(
  'rejects a committed candidate with %s',
  (_name, edit, diagnostic) => {
    const t = setup(edit);
    t.state.draft = true;
    expect(factoryInit([repo], t.deps)).toBe(1);
    expect(t.err.join('\n')).toContain(diagnostic);
    expect(t.calls.some(({ command }) => command === 'paseo')).toBe(false);
  },
);

test('refuses if the fetched head differs from the reported draft head', () => {
  const t = setup();
  t.state.draft = true;
  t.pr.head = 'a'.repeat(40);
  expect(factoryInit([repo], t.deps), t.err.join('\n')).toBe(1);
  expect(t.err.join('\n')).toContain('head moved during validation');
});

test('says why Git could not fetch the onboarding PR head', () => {
  const t = setup();
  t.state.draft = true;
  fixtureGit(t.remote, 'update-ref', '-d', 'refs/pull/3/head');
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err).toEqual([
    "crewmill init: Could not fetch the onboarding PR head. Git said: fatal: couldn't find remote ref refs/pull/3/head",
  ]);
});

// A folder whose entries cannot be removed: what a child process still
// writing in the validation repository can leave rmSync with.
function stickAfterFetch(t: ReturnType<typeof setup>) {
  t.state.afterGit = (args) => {
    if (!args.includes('fetch')) return;
    const stuck = join(args[args.indexOf('-C') + 1], 'stuck');
    mkdirSync(stuck);
    writeFileSync(join(stuck, 'entry'), '');
    chmodSync(stuck, 0o500);
  };
}

test('reports the validation error, not a failed removal of the validation repository', () => {
  const t = setup();
  t.state.draft = true;
  t.pr.head = 'a'.repeat(40);
  stickAfterFetch(t);
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.err).toHaveLength(1);
  expect(t.err[0]).toMatch(
    /^crewmill init: The onboarding PR head moved during validation\. Run init again\. \(left \/\S+\/validate-\w+ behind\)$/,
  );
});

test('fails a valid draft whose validation repository cannot be removed', () => {
  const t = setup();
  t.state.draft = true;
  stickAfterFetch(t);
  expect(factoryInit([repo], t.deps)).toBe(1);
  expect(t.out.at(-1)).toMatch(/^Onboarding draft /);
  expect(t.err).toHaveLength(1);
  expect(t.err[0]).toMatch(
    /^crewmill init: Could not remove the scratch folder \/\S+\/validate-\w+: E[A-Z]+$/,
  );
});

test('validates the argument before loading installed project settings or running child commands', () => {
  const t = setup();
  expect(factoryInit(['example/..'], t.deps)).toBe(2);
  expect(t.calls).toHaveLength(0);
  const entry = resolve(import.meta.dirname, '../factory.ts');
  const child = spawnSync(process.execPath, [entry, 'init', 'example/seed\n'], {
    env: {
      ...process.env,
      FACTORY_PRODUCT_DIR: join(t.deps.scratch, 'missing'),
    },
    encoding: 'utf8',
  });
  expect(child.status).toBe(2);
  expect(child.stderr).toBe('usage: crewmill init <owner/repo>\n');
});

test.each(['', 'relative-root'])(
  'refuses scratch path %j before running child commands',
  (scratch) => {
    const t = setup();
    expect(factoryInit([repo], { ...t.deps, scratch })).toBe(2);
    expect(t.err.join('\n')).toContain(
      'FACTORY_SCRATCH must be an absolute directory',
    );
    expect(t.calls).toHaveLength(0);
  },
);

test.each([
  [
    'an explicitly selected real scratch root',
    join(userInfo().homedir, '.cache/crewmill'),
  ],
  ['an empty override that falls back to the home scratch root', ''],
])(
  'refuses %s under VITEST before writing or querying GitHub',
  (_name, scratch) => {
    const cwd = testTempDir('factory-init-cwd-');
    const child = spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../factory.ts'), 'init', repo],
      {
        cwd,
        env: {
          ...process.env,
          HOME: cwd,
          VITEST: 'true',
          FACTORY_SCRATCH: scratch,
          FACTORY_PRODUCT_DIR: join(cwd, 'missing'),
        },
        encoding: 'utf8',
      },
    );
    expect(child.status).toBe(2);
    expect(child.stderr).toBe(
      'crewmill init: refusing the real scratch root because VITEST is set.\n',
    );
    expect(existsSync(join(cwd, 'onboarding'))).toBe(false);
  },
);

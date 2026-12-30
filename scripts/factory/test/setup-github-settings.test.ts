import { projectFixture } from './project-fixture.ts';
import { starterProjectFile } from '../setup/steps/project-file.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  GITHUB_ACTIONS_APP_ID,
  withProjectDefaults,
  type ProjectFileInput,
} from '../project-defaults.ts';
import type { ProjectFile } from '../project-types.ts';
import { FORK_APPROVAL } from '../runner-exposure.ts';
import type { Runner } from '../runner.ts';
import { readsOnly } from '../setup/changes.ts';
import {
  runAutoRepairs,
  runDoctorSteps,
  runSetup,
  type EngineDeps,
  type SetupIo,
  type SetupOptions,
} from '../setup/engine.ts';
import { loadSetupState, setupStatePath } from '../setup/state-file.ts';
import {
  createGithubSettingsStep,
  desiredLabels,
  desiredMergeSettings,
  desiredRequiredChecks,
  desiredVariables,
  matchesRefPattern,
  planRulesetMerge,
  type GitHubRuleset,
  type GithubSettingsStepOptions,
} from '../setup/steps/github-settings.ts';
import type { SetupCaller } from '../setup/approval.ts';
import { expectPlanSchema } from './setup-plan-schema.ts';
import {
  ORIGIN,
  ownerProof,
  passkeyApply,
  withDashboard,
} from './setup-passkey.ts';

interface MockLabel {
  name: string;
  color: string;
  description: string;
}

interface MockGitHubState {
  repo: string;
  defaultBranch: string;
  admin: boolean | 'omit';
  allow_squash_merge: boolean;
  allow_merge_commit: boolean;
  allow_rebase_merge: boolean;
  /** Defaults to true: a private repository needs no fork approval policy. */
  private: boolean;
  /** The fork pull request approval policy of a public repository. */
  forkApproval: string;
  retention?: unknown;
  labels: MockLabel[];
  rulesets: GitHubRuleset[];
  variables: Record<string, string>;
  classicProtection?: Record<string, unknown> | null;
  projectYaml?: string;
  paginateLabels?: boolean;
  paginateVariables?: boolean;
  failEndpoints?: Record<string, { status: number; message: string }>;
}

interface RecordedCall {
  method: string;
  path: string;
  body?: unknown;
}

function soloProject(overrides: Partial<ProjectFileInput> = {}): ProjectFile {
  return withProjectDefaults({
    version: 1,
    preset: 'solo',
    product: {
      repo: 'acme/widgets',
      base: 'main',
      queueChecks: ['CI result'],
    },
    builderSeats: [{ role: 'platform', slots: 2 }],
    ...overrides,
  });
}

function factoryQueueProject(): ProjectFile {
  const base = soloProject({
    product: {
      repo: 'acme/factory',
      base: 'main',
      queueChecks: ['Factory CI result'],
    },
    builderSeats: [
      { role: 'platform', slots: 2 },
      { role: 'backend', slots: 1 },
    ],
    task: {
      waveOrder: ['factory'],
      capabilities: [
        { name: 'host-access', label: 'needs:host', slots: ['platform-a'] },
      ],
    },
  });
  return {
    ...base,
    factory: {
      ...base.factory,
      mergeQueue: {
        bot: 'mergify[bot]',
        branchPrefix: 'mergify/merge-queue/',
        variable: 'FACTORY_MERGE_QUEUE',
        value: 'mergify',
        freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
      },
    },
  };
}

function createMockGitHub(initial: Partial<MockGitHubState> = {}) {
  const state: MockGitHubState = {
    repo: 'acme/widgets',
    defaultBranch: 'main',
    admin: true,
    allow_squash_merge: true,
    allow_merge_commit: true,
    allow_rebase_merge: true,
    private: true,
    forkApproval: 'first_time_contributors',
    labels: [],
    rulesets: [],
    variables: {},
    classicProtection: null,
    ...initial,
  };
  let nextRulesetId =
    Math.max(0, ...state.rulesets.map((ruleset) => ruleset.id)) + 100;
  const writes: RecordedCall[] = [];
  const reads: RecordedCall[] = [];

  const fail = (status: number, message: string) => ({
    code: 1,
    stdout: '',
    stderr: `gh: ${message} (HTTP ${status})\n`,
  });

  const okJson = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify(value),
    stderr: '',
  });

  const run: Runner = (command, args, runOptions) => {
    if (command !== 'gh' || args[0] !== 'api')
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    let method = 'GET';
    let path = '';
    let slurp = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === '--method' || arg === '-X') {
        method = (args[++i] ?? 'GET').toUpperCase();
      } else if (arg === '--input') {
        i++;
      } else if (arg === '--slurp') {
        slurp = true;
      } else if (arg === '--paginate') {
        // handled via slurp
      } else if (!arg.startsWith('-')) {
        path = arg;
      }
    }
    const body =
      runOptions?.input !== undefined
        ? (JSON.parse(runOptions.input) as Record<string, unknown>)
        : undefined;
    if (method === 'GET') reads.push({ method, path });
    else writes.push({ method, path, body });

    const barePath = path.split('?')[0]!;
    const configuredFail = state.failEndpoints?.[`${method} ${barePath}`];
    if (configuredFail)
      return fail(configuredFail.status, configuredFail.message);

    const repoPrefix = `repos/${state.repo}`;
    if (!barePath.startsWith(repoPrefix))
      return fail(404, `Not Found (${barePath})`);
    const rest = barePath.slice(repoPrefix.length);

    if (rest === '/actions/permissions/artifact-and-log-retention')
      return okJson(state.retention ?? { days: 90 });

    // Repository metadata & merge settings
    if (rest === '') {
      if (method === 'GET') {
        return okJson({
          full_name: state.repo,
          default_branch: state.defaultBranch,
          ...(state.admin === 'omit'
            ? {}
            : {
                permissions: {
                  admin: state.admin,
                  maintain: true,
                  push: true,
                  triage: true,
                  pull: true,
                },
              }),
          private: state.private,
          allow_squash_merge: state.allow_squash_merge,
          allow_merge_commit: state.allow_merge_commit,
          allow_rebase_merge: state.allow_rebase_merge,
        });
      }
      if (method === 'PATCH') {
        if (state.admin !== true) return fail(403, 'Must have admin rights');
        const nextSquash =
          typeof body?.allow_squash_merge === 'boolean'
            ? body.allow_squash_merge
            : state.allow_squash_merge;
        const nextMerge =
          typeof body?.allow_merge_commit === 'boolean'
            ? body.allow_merge_commit
            : state.allow_merge_commit;
        const nextRebase =
          typeof body?.allow_rebase_merge === 'boolean'
            ? body.allow_rebase_merge
            : state.allow_rebase_merge;
        if (!nextSquash && !nextMerge && !nextRebase)
          return fail(422, 'At least one merge method must be enabled');
        state.allow_squash_merge = nextSquash;
        state.allow_merge_commit = nextMerge;
        state.allow_rebase_merge = nextRebase;
        return okJson({
          allow_squash_merge: state.allow_squash_merge,
          allow_merge_commit: state.allow_merge_commit,
          allow_rebase_merge: state.allow_rebase_merge,
        });
      }
    }

    // Who GitHub asks before running a fork's pull request workflows
    if (rest === '/actions/permissions/fork-pr-contributor-approval') {
      if (method === 'GET')
        return okJson({ approval_policy: state.forkApproval });
      if (method === 'PUT') {
        if (state.admin !== true) return fail(403, 'Must have admin rights');
        state.forkApproval = String(body?.approval_policy ?? '');
        return { code: 0, stdout: '', stderr: '' };
      }
    }

    // Remote .factory/project.yml
    if (rest === '/contents/.factory/project.yml' && method === 'GET') {
      if (state.projectYaml === undefined) return fail(404, 'Not Found');
      return okJson({
        type: 'file',
        sha: '1'.repeat(40),
        encoding: 'base64',
        content: Buffer.from(state.projectYaml, 'utf8').toString('base64'),
      });
    }

    // Labels
    if (rest === '/labels') {
      if (method === 'GET') {
        if (slurp && state.paginateLabels) {
          const pages: MockLabel[][] = [];
          for (let i = 0; i < state.labels.length; i += 2)
            pages.push(state.labels.slice(i, i + 2));
          return okJson(pages);
        }
        return okJson(slurp ? [state.labels] : state.labels);
      }
      if (method === 'POST') {
        const name = String(body?.name ?? '');
        if (
          state.labels.some(
            (existing) => existing.name.toLowerCase() === name.toLowerCase(),
          )
        )
          return fail(422, 'Validation Failed: already_exists');
        const created: MockLabel = {
          name,
          color: String(body?.color ?? 'ededed'),
          description: String(body?.description ?? ''),
        };
        state.labels.push(created);
        return okJson(created);
      }
    }

    // Rulesets
    if (rest === '/rulesets') {
      if (method === 'GET') {
        // GitHub's list endpoint returns summaries without rules/conditions.
        const summaries = state.rulesets.map((ruleset) => ({
          id: ruleset.id,
          name: ruleset.name,
          target: ruleset.target,
          source_type: ruleset.source_type ?? 'Repository',
          enforcement: ruleset.enforcement,
        }));
        return okJson(slurp ? [summaries] : summaries);
      }
      if (method === 'POST') {
        if (state.admin !== true) return fail(403, 'Must have admin rights');
        const name = String(body?.name ?? '');
        if (state.rulesets.some((existing) => existing.name === name))
          return fail(422, 'Validation Failed: name already exists');
        const created: GitHubRuleset = {
          id: nextRulesetId++,
          name,
          target: String(body?.target ?? 'branch'),
          source_type: 'Repository',
          enforcement: String(body?.enforcement ?? 'active'),
          conditions: (body?.conditions ?? {}) as GitHubRuleset['conditions'],
          rules: (body?.rules ?? []) as GitHubRuleset['rules'],
          bypass_actors: (body?.bypass_actors ??
            []) as GitHubRuleset['bypass_actors'],
        };
        state.rulesets.push(created);
        return okJson(created);
      }
    }

    const rulesetMatch = /^\/rulesets\/(\d+)$/.exec(rest);
    if (rulesetMatch) {
      const id = Number(rulesetMatch[1]);
      const index = state.rulesets.findIndex((ruleset) => ruleset.id === id);
      if (index < 0) return fail(404, 'Not Found');
      if (method === 'GET') return okJson(state.rulesets[index]);
      if (method === 'PUT') {
        if (state.admin !== true) return fail(403, 'Must have admin rights');
        const current = state.rulesets[index]!;
        if (current.source_type === 'Organization')
          return fail(
            404,
            'Cannot edit organization ruleset at repository level',
          );
        const updated: GitHubRuleset = {
          id: current.id,
          name: String(body?.name ?? current.name),
          target: String(body?.target ?? current.target),
          source_type: 'Repository',
          enforcement: String(body?.enforcement ?? current.enforcement),
          conditions: (body?.conditions ??
            current.conditions) as GitHubRuleset['conditions'],
          rules: (body?.rules ?? current.rules) as GitHubRuleset['rules'],
          bypass_actors: (body?.bypass_actors ??
            current.bypass_actors ??
            []) as GitHubRuleset['bypass_actors'],
        };
        state.rulesets[index] = updated;
        return okJson(updated);
      }
    }

    // Classic branch protection
    if (
      rest ===
        `/branches/${encodeURIComponent(state.defaultBranch)}/protection` &&
      method === 'GET'
    ) {
      if (!state.classicProtection) return fail(404, 'Branch not protected');
      return okJson(state.classicProtection);
    }

    // Actions variables
    if (rest === '/actions/variables') {
      if (state.admin !== true) return fail(403, 'Must have admin rights');
      if (method === 'GET') {
        const entries = Object.entries(state.variables).map(
          ([name, value]) => ({
            name,
            value,
          }),
        );
        if (slurp && state.paginateVariables) {
          const pages = [];
          for (let i = 0; i < entries.length; i += 1)
            pages.push({
              total_count: entries.length,
              variables: [entries[i]],
            });
          return okJson(
            pages.length ? pages : [{ total_count: 0, variables: [] }],
          );
        }
        const page = { total_count: entries.length, variables: entries };
        return okJson(slurp ? [page] : page);
      }
      if (method === 'POST') {
        const name = String(body?.name ?? '');
        const value = String(body?.value ?? '');
        if (
          Object.keys(state.variables).some(
            (key) => key.toUpperCase() === name.toUpperCase(),
          )
        )
          return fail(409, 'Already exists');
        state.variables[name] = value;
        return okJson({});
      }
    }

    const varMatch = /^\/actions\/variables\/([^/]+)$/.exec(rest);
    if (varMatch && method === 'PATCH') {
      if (state.admin !== true) return fail(403, 'Must have admin rights');
      const name = decodeURIComponent(varMatch[1]!);
      const existingKey = Object.keys(state.variables).find(
        (key) => key.toUpperCase() === name.toUpperCase(),
      );
      if (!existingKey) return fail(404, 'Not Found');
      state.variables[existingKey] = String(body?.value ?? '');
      return okJson({});
    }

    return fail(404, `Unhandled ${method} ${path}`);
  };

  return { state, run, reads, writes };
}

function stepHarness(
  run: Runner,
  stepOptions: GithubSettingsStepOptions,
  home = testTempDir('setup-gh-settings-'),
) {
  const out: string[] = [];
  const err: string[] = [];
  // Isolate remote-config tests from any checkout sitting beside the repo root.
  const isolated: GithubSettingsStepOptions =
    stepOptions.projectFile || stepOptions.checkout !== undefined
      ? stepOptions
      : { ...stepOptions, checkout: join(home, 'no-checkout') };
  const step = createGithubSettingsStep(isolated);
  const io: SetupIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    interactive: false,
    ask: async () => {
      throw new Error('github-settings asks nothing');
    },
    confirm: async () => false,
    waitForPerson: async () => {},
    now: () => new Date('2026-12-25T05:30:00Z'),
  };
  const deps: EngineDeps = {
    caller: { kind: 'owner' },
    steps: [step],
    home,
    userHome: home,
    uid: 501,
    env: {
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: isolated.checkout ?? join(home, 'no-checkout'),
    },
    run,
    io,
  };
  return { deps, step, home, out, err };
}

const setupOptions = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  dryRun: false,
  yes: false,
  planJson: false,
  answers: {},
  ...overrides,
});

describe('github-settings setup step', () => {
  const retentionPath =
    'repos/acme/widgets/actions/permissions/artifact-and-log-retention';

  test.each([1, 13, 14, 90, 'refused', 'malformed'] as const)(
    'setup and doctor check Actions retention once each (%s)',
    async (value) => {
      const project = soloProject();
      const gh = createMockGitHub({
        retention: { days: value },
        failEndpoints:
          value === 'refused'
            ? {
                [`GET ${retentionPath}`]: { status: 403, message: 'Forbidden' },
              }
            : {},
      });
      const h = stepHarness(gh.run, { projectFile: project });
      for (const run of [
        () => runSetup(h.deps, setupOptions({ yes: true })),
        () => runDoctorSteps(h.deps),
      ]) {
        h.out.length = 0;
        gh.reads.length = 0;
        expect(await run()).toBe(0);
        expect(
          gh.reads.filter((call) => call.path === retentionPath),
        ).toHaveLength(1);
        expect(gh.writes.some((call) => call.path === retentionPath)).toBe(
          false,
        );
        const output = h.out.join('\n');
        if (typeof value !== 'number') {
          expect(output).toContain(
            'warning: acme/widgets Actions retention not checked',
          );
        } else if (value < 14) {
          expect(output).toContain(
            `warning: acme/widgets Actions retention is ${value} day`,
          );
          for (const detail of [
            'workflow runs',
            'checks',
            'commit statuses',
            '14 days',
            'does not restore',
            'storage',
            'retention-days',
          ])
            expect(output).toContain(detail);
        } else {
          expect(output).not.toContain(
            'warning: acme/widgets Actions retention',
          );
        }
      }
      gh.reads.length = 0;
      await runAutoRepairs(h.deps, 'dry');
      expect(gh.reads.some((call) => call.path === retentionPath)).toBe(false);
    },
  );

  test('--dry-run prints the exact method, path and body of every call and changes nothing', async () => {
    const project = factoryQueueProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      labels: [{ name: 'Bug', color: 'd73a4a', description: 'existing' }],
      variables: { EXISTING_OTHER: 'keep-me' },
    });
    const h = stepHarness(gh.run, { projectFile: project });

    expect(await runSetup(h.deps, setupOptions({ dryRun: true }))).toBe(0);
    expect(gh.writes).toEqual([]);
    expect(existsSync(setupStatePath(h.home))).toBe(false);

    const output = h.out.join('\n');
    expect(output).toContain(
      'setup --dry-run: previews only, nothing is changed',
    );
    expect(output).toContain(
      `GitHub POST repos/${project.product.repo}/labels: create label role:platform`,
    );
    expect(output).toContain(
      `GitHub POST repos/${project.product.repo}/labels: create label wave:factory`,
    );
    expect(output).toContain(
      `GitHub POST repos/${project.product.repo}/labels: create label needs:host`,
    );
    // Existing label matched case-insensitively (`Bug` vs `bug`) is not recreated.
    expect(output).not.toContain('create label bug');
    expect(output).toContain(
      `GitHub PATCH repos/${project.product.repo}: allow squash merges only`,
    );
    expect(output).toContain('"allow_squash_merge": true');
    expect(output).toContain('"allow_merge_commit": false');
    expect(output).toContain('"allow_rebase_merge": false');
    expect(output).toContain(
      `GitHub POST repos/${project.product.repo}/rulesets: create default branch ruleset protect-main`,
    );
    expect(output).toContain('"context": "Factory CI result"');
    expect(output).toContain(`"integration_id": ${GITHUB_ACTIONS_APP_ID}`);
    expect(output).toMatch(/"allowed_merge_methods": \[\n\s+"squash"\n\s+\]/);
    expect(output).toContain(
      `GitHub POST repos/${project.product.repo}/actions/variables: create repository variable FACTORY_MERGE_QUEUE`,
    );
    expect(output).toContain('"name": "FACTORY_MERGE_QUEUE"');
    expect(output).toContain('"value": "mergify"');
  });

  test('a public repository is set to ask before every outside contributor fork runs, which the runner exposure check needs', async () => {
    const project = soloProject();
    const gh = createMockGitHub({ repo: project.product.repo, private: false });
    const h = stepHarness(gh.run, { projectFile: project });

    expect(await runSetup(h.deps, setupOptions({ dryRun: true }))).toBe(0);
    expect(h.out).toContain(
      '    fork pull request approval: first_time_contributors, needs update to all_external_contributors (public repository)',
    );
    expect(h.out).toContain(
      `    2. GitHub PUT repos/${project.product.repo}/actions/permissions/fork-pr-contributor-approval: ask before running the workflows of every outside contributor's fork pull request (was first_time_contributors)`,
    );
    expect(gh.writes).toEqual([]);

    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.state.forkApproval).toBe(FORK_APPROVAL);
    expect(gh.writes).toContainEqual({
      method: 'PUT',
      path: `repos/${project.product.repo}/actions/permissions/fork-pr-contributor-approval`,
      body: { approval_policy: FORK_APPROVAL },
    });
    expect(h.out).toContain(
      '  fork pull request approval: all_external_contributors',
    );

    // Set: a second run plans nothing, and the runner exposure check passes.
    gh.writes.length = 0;
    const again = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(again.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toEqual([]);
    expect(again.out).toContain(
      '    fork pull request approval: all_external_contributors (ok)',
    );
  });

  test('a private repository needs no fork approval policy and is never asked for one', async () => {
    const project = soloProject();
    const gh = createMockGitHub({ repo: project.product.repo });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(h.out).toContain(
      '    fork pull request approval: not needed (private repository)',
    );
    expect(
      [...gh.reads, ...gh.writes].map((call) => call.path),
    ).not.toContainEqual(
      expect.stringContaining('fork-pr-contributor-approval'),
    );
  });

  test('an unreadable fork approval stops the plan and fails verify', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      private: false,
      failEndpoints: {
        [`GET repos/${project.product.repo}/actions/permissions/fork-pr-contributor-approval`]:
          { status: 403, message: 'Resource not accessible by integration' },
      },
    });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out).toContainEqual(
      expect.stringMatching(
        /^ {2}FAILED fork approval: Check admin access to the Actions settings of acme\/widgets/,
      ),
    );
  });

  test('applies every planned call, verifies cleanly, and a second run plans no change', async () => {
    const project = factoryQueueProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      labels: [{ name: 'bug', color: 'd73a4a', description: 'Defect' }],
      variables: { UNRELATED_VAR: 'preserve' },
    });
    const h = stepHarness(gh.run, { projectFile: project });

    // First run applies every planned API call and passes post-apply verify.
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(h.err).toEqual([]);
    expect(h.out).toContain('  github-settings: done');
    expect(loadSetupState(h.home).completed).toEqual(['github-settings']);

    // Verify exact mutations on mock GitHub.
    const expectedLabels = desiredLabels(project);
    for (const label of expectedLabels) {
      expect(
        gh.state.labels.some(
          (existing) =>
            existing.name.toLowerCase() === label.name.toLowerCase(),
        ),
      ).toBe(true);
    }
    expect(gh.state.allow_squash_merge).toBe(true);
    expect(gh.state.allow_merge_commit).toBe(false);
    expect(gh.state.allow_rebase_merge).toBe(false);
    expect(gh.state.rulesets).toHaveLength(1);
    expect(gh.state.rulesets[0]).toMatchObject({
      name: 'protect-main',
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      bypass_actors: [],
    });
    expect(gh.state.variables).toEqual({
      UNRELATED_VAR: 'preserve',
      FACTORY_MERGE_QUEUE: 'mergify',
    });

    // Second run plans zero changes and makes zero writes.
    gh.writes.length = 0;
    const secondDry = stepHarness(gh.run, { projectFile: project }, h.home);
    expect(await runSetup(secondDry.deps, setupOptions({ dryRun: true }))).toBe(
      0,
    );
    expect(secondDry.out).toContain('  changes: none');
    expect(gh.writes).toEqual([]);

    const secondApply = stepHarness(gh.run, { projectFile: project }, h.home);
    expect(await runSetup(secondApply.deps, setupOptions({ yes: true }))).toBe(
      0,
    );
    expect(secondApply.out).toContain('  changes: none');
    expect(secondApply.out).toContain('  github-settings: done');
    expect(gh.writes).toEqual([]);
  });

  test('from the lead session, a plan that writes the ruleset is refused even with the owner’s words, and the owner’s passkey yes applies it', async () => {
    const project = factoryQueueProject();
    const repo = project.product.repo;
    const answers = { repo };
    const gh = createMockGitHub({ repo });
    const harnessAs = (caller: SetupCaller, home?: string) => {
      const h = stepHarness(gh.run, { projectFile: project }, home);
      h.deps.caller = caller;
      withDashboard(h.deps);
      return h;
    };
    const lead: SetupCaller = { kind: 'lead', session: 'lead-session-1' };

    // The lead reads the plan: its digest, and that only a passkey applies it.
    const planned = harnessAs(lead);
    expect(
      await runSetup(planned.deps, setupOptions({ planJson: true, answers })),
    ).toBe(0);
    const plan = JSON.parse(planned.out.join('\n'));
    expectPlanSchema(plan);
    expect(plan.caller).toBe('lead');
    const { approval } = plan.steps[0];
    expect(approval).toEqual({
      reason: 'changes GitHub repository settings',
      digest: expect.stringMatching(/^[0-9a-f]{16}$/),
      required: true,
      passkey: 'writes a repository ruleset',
    });
    const page = `${ORIGIN}/setup`;

    // Without the owner's yes, and with it, nothing is written or recorded.
    for (const given of [
      {},
      {
        approvals: [{ step: 'github-settings', digest: approval.digest }],
        ownerWords: 'Yes, apply the GitHub settings.',
      },
    ]) {
      const refused = harnessAs(lead, planned.home);
      expect(
        await runSetup(
          refused.deps,
          setupOptions({ yes: true, answers, ...given }),
        ),
      ).toBe(2);
      expect(refused.err).toEqual([
        expect.stringContaining(
          `step github-settings writes a repository ruleset, so from a session the owner's words do not make its changes: the owner applies them with their passkey on the dashboard's setup page, ${page}, or runs crewmill setup in their own shell`,
        ),
      ]);
      expect(gh.writes).toEqual([]);
      expect(loadSetupState(planned.home).approvals).toEqual([]);
    }

    // From the dashboard, with the owner's passkey on that digest, every
    // planned call is made, verify passes, and the state keeps the passkey.
    const dashboard = harnessAs({ kind: 'owner' }, planned.home);
    const proof = ownerProof(
      { repository: repo, step: 'github-settings', digest: approval.digest },
      '2026-12-25T05:32:00Z',
    );
    expect(
      await runSetup(
        dashboard.deps,
        setupOptions({
          yes: true,
          answers,
          ...passkeyApply('github-settings', approval.digest, proof),
        }),
      ),
    ).toBe(0);
    expect(dashboard.err).toEqual([]);
    expect(dashboard.out).toContain('  github-settings: done');
    expect(gh.writes.length).toBe(plan.steps[0].changes.length);
    expect(gh.state.rulesets).toHaveLength(1);
    expect(loadSetupState(planned.home).approvals).toEqual([
      expect.objectContaining({
        step: 'github-settings',
        digest: approval.digest,
        by: 'owner:iphone',
        passkey: expect.objectContaining({ nonce: proof.nonce }),
        appliedAt: '2026-12-25T05:30:00.000Z',
      }),
    ]);
  });

  test('from the lead session, a plan with no ruleset write applies with the owner’s words as before', async () => {
    const project = factoryQueueProject();
    const repo = project.product.repo;
    const answers = { repo };
    const gh = createMockGitHub({ repo });
    // The owner's shell set the repository up; a label went missing since.
    const owner = stepHarness(gh.run, { projectFile: project });
    expect(
      await runSetup(owner.deps, setupOptions({ yes: true, answers })),
    ).toBe(0);
    gh.state.labels = gh.state.labels.slice(1);
    gh.writes.length = 0;
    const lead = () => {
      const h = stepHarness(gh.run, { projectFile: project }, owner.home);
      h.deps.caller = { kind: 'lead', session: 'lead-session-1' };
      return h;
    };
    const planned = lead();
    expect(
      await runSetup(planned.deps, setupOptions({ planJson: true, answers })),
    ).toBe(0);
    const plan = JSON.parse(planned.out.join('\n'));
    const { approval } = plan.steps[0];
    expect(approval).toEqual({
      reason: 'changes GitHub repository settings',
      digest: expect.stringMatching(/^[0-9a-f]{16}$/),
      required: true,
      passkey: null,
    });
    expect(plan.steps[0].changes).toEqual([
      expect.objectContaining({ method: 'POST', path: `repos/${repo}/labels` }),
    ]);

    // Without the owner's yes, nothing is written.
    const refused = lead();
    expect(
      await runSetup(refused.deps, setupOptions({ yes: true, answers })),
    ).toBe(2);
    expect(refused.err).toEqual([
      expect.stringContaining(
        `--approve github-settings=${approval.digest} --owner-words`,
      ),
    ]);
    expect(gh.writes).toEqual([]);

    // With it, the planned call is made, verify passes, and the state keeps
    // the yes with its time and words.
    const approved = lead();
    expect(
      await runSetup(
        approved.deps,
        setupOptions({
          yes: true,
          answers,
          approvals: [{ step: 'github-settings', digest: approval.digest }],
          ownerWords: 'Yes, add the label back.',
        }),
      ),
    ).toBe(0);
    expect(approved.err).toEqual([]);
    expect(approved.out).toContain('  github-settings: done');
    expect(gh.writes).toHaveLength(1);
    expect(loadSetupState(owner.home).approvals).toEqual([
      {
        step: 'github-settings',
        digest: approval.digest,
        words: 'Yes, add the label back.',
        at: '2026-12-25T05:30:00.000Z',
        by: 'lead-session-1',
        appliedAt: '2026-12-25T05:30:00.000Z',
      },
    ]);
  });

  test('merges into an existing default-branch ruleset without removing any rule, check, parameter or bypass actor', async () => {
    const project = soloProject({
      product: {
        repo: 'acme/widgets',
        base: 'main',
        queueChecks: ['CI result', 'Typecheck'],
      },
    });
    const existingRuleset: GitHubRuleset = {
      id: 42,
      name: 'custom-main-rules',
      target: 'branch',
      source_type: 'Repository',
      enforcement: 'active',
      conditions: {
        ref_name: { include: ['refs/heads/main'], exclude: [] },
      },
      bypass_actors: [
        { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' },
      ],
      rules: [
        { type: 'required_signatures' },
        {
          type: 'commit_message_pattern',
          parameters: { operator: 'starts_with', pattern: 'feat' },
        },
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: true,
            do_not_enforce_on_create: true,
            required_status_checks: [
              { context: 'codeql', integration_id: 57789 },
              { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
            ],
          },
        },
        {
          type: 'pull_request',
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: true,
            require_code_owner_review: true,
            require_last_push_approval: false,
            required_review_thread_resolution: true,
          },
        },
      ],
    };
    const gh = createMockGitHub({
      repo: project.product.repo,
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      labels: desiredLabels(project),
      rulesets: [existingRuleset],
    });
    const h = stepHarness(gh.run, { projectFile: project });

    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toHaveLength(1);
    expect(gh.writes[0]).toMatchObject({
      method: 'PUT',
      path: 'repos/acme/widgets/rulesets/42',
    });

    const updated = gh.state.rulesets[0]!;
    expect(updated.name).toBe('custom-main-rules');
    expect(updated.conditions).toEqual({
      ref_name: { include: ['refs/heads/main'], exclude: [] },
    });
    expect(updated.bypass_actors).toEqual(existingRuleset.bypass_actors);
    // Existing custom rules are preserved intact.
    expect(updated.rules.find((r) => r.type === 'required_signatures')).toEqual(
      { type: 'required_signatures' },
    );
    expect(
      updated.rules.find((r) => r.type === 'commit_message_pattern'),
    ).toEqual(existingRuleset.rules[1]);
    // Missing rules were appended.
    expect(updated.rules.some((r) => r.type === 'deletion')).toBe(true);
    expect(updated.rules.some((r) => r.type === 'non_fast_forward')).toBe(true);
    // Existing status checks and policy flags preserved; only missing check appended.
    expect(
      updated.rules.find((r) => r.type === 'required_status_checks'),
    ).toEqual({
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: true,
        do_not_enforce_on_create: true,
        required_status_checks: [
          { context: 'codeql', integration_id: 57789 },
          { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
          { context: 'Typecheck', integration_id: GITHUB_ACTIONS_APP_ID },
        ],
      },
    });
    // Existing pull_request parameters preserved; allowed_merge_methods added.
    expect(updated.rules.find((r) => r.type === 'pull_request')).toEqual({
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 1,
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: true,
        require_last_push_approval: false,
        required_review_thread_resolution: true,
        allowed_merge_methods: ['squash'],
      },
    });

    // Second run plans nothing.
    gh.writes.length = 0;
    const second = stepHarness(gh.run, { projectFile: project }, h.home);
    expect(await runSetup(second.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toEqual([]);
  });

  test('preserves multi-branch (~ALL) ruleset untouched and creates a dedicated protect-main ruleset', async () => {
    const project = soloProject();
    const allBranches: GitHubRuleset = {
      id: 7,
      name: 'sign-all-branches',
      target: 'branch',
      source_type: 'Repository',
      enforcement: 'active',
      conditions: { ref_name: { include: ['~ALL'], exclude: [] } },
      rules: [{ type: 'required_signatures' }],
      bypass_actors: [],
    };
    const gh = createMockGitHub({
      repo: project.product.repo,
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      labels: desiredLabels(project),
      rulesets: [allBranches],
    });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toHaveLength(1);
    expect(gh.writes[0]?.method).toBe('POST');
    expect(gh.writes[0]?.path).toBe('repos/acme/widgets/rulesets');
    // The ~ALL ruleset was never mutated.
    expect(gh.state.rulesets[0]).toEqual(allBranches);
    expect(gh.state.rulesets).toHaveLength(2);
    expect(gh.state.rulesets[1]?.name).toBe('protect-main');
  });

  test('matches live-shaped default branch ruleset with zero changes on first run', async () => {
    const project = factoryQueueProject();
    const liveShaped: GitHubRuleset = {
      id: 29847032,
      name: 'protect-main',
      target: 'branch',
      source_type: 'Repository',
      enforcement: 'active',
      conditions: { ref_name: { exclude: [], include: ['~DEFAULT_BRANCH'] } },
      rules: [
        { type: 'deletion' },
        { type: 'non_fast_forward' },
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: false,
            do_not_enforce_on_create: true,
            required_status_checks: [
              {
                context: 'Factory CI result',
                integration_id: GITHUB_ACTIONS_APP_ID,
              },
            ],
          },
        },
        {
          type: 'pull_request',
          parameters: {
            required_approving_review_count: 0,
            dismiss_stale_reviews_on_push: false,
            required_reviewers: [],
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
            require_extra_approval_for_unattributed_changes: true,
            allowed_merge_methods: ['squash'],
          },
        },
      ],
      bypass_actors: [],
    };
    const gh = createMockGitHub({
      repo: project.product.repo,
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      labels: desiredLabels(project),
      rulesets: [liveShaped],
      variables: { FACTORY_MERGE_QUEUE: 'mergify' },
    });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toEqual([]);
    expect(h.out).toContain('  changes: none');
    expect(h.out).toContain('  github-settings: done');
  });

  test.each([
    {
      name: 'pull_request allows merge commits instead of squash only',
      rulesets: [
        {
          id: 10,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['merge'] },
            },
          ],
        },
      ],
      expectedRule: 'pull_request',
      expectedText: 'allowed_merge_methods to ["merge"]',
    },
    {
      name: 'pull_request allows both merge and squash',
      rulesets: [
        {
          id: 10,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['merge', 'squash'] },
            },
          ],
        },
      ],
      expectedRule: 'pull_request',
      expectedText: 'allowed_merge_methods to ["merge","squash"]',
    },
    {
      name: 'required_status_checks binds check to a different integration_id',
      rulesets: [
        {
          id: 11,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  { context: 'CI result', integration_id: 99999 },
                ],
              },
            },
          ],
        },
      ],
      expectedRule: 'required_status_checks',
      expectedText: 'integration_id 99999',
    },
    {
      name: 'required_status_checks binds check to any integration (null)',
      rulesets: [
        {
          id: 11,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  { context: 'CI result', integration_id: null },
                ],
              },
            },
          ],
        },
      ],
      expectedRule: 'required_status_checks',
      expectedText: 'integration_id any',
    },
    {
      name: 'default-branch ruleset enforcement is disabled',
      rulesets: [
        {
          id: 12,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'disabled',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [{ type: 'deletion' }],
        },
      ],
      expectedRule: 'enforcement',
      expectedText: 'enforcement "disabled"',
    },
    {
      name: 'active ruleset includes update rule blocking PR merges',
      rulesets: [
        {
          id: 13,
          name: 'freeze-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [{ type: 'update' }],
        },
      ],
      expectedRule: 'update',
      expectedText: 'rule "update" blocks all updates to main',
    },
    {
      name: 'organization ruleset conflicts on allowed_merge_methods',
      rulesets: [
        {
          id: 14,
          name: 'org-policy',
          target: 'branch',
          source_type: 'Organization',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['rebase'] },
            },
          ],
        },
      ],
      expectedRule: 'pull_request',
      expectedText: 'org-policy',
    },
    {
      name: 'existing protect-main ruleset targets another branch',
      rulesets: [
        {
          id: 15,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['refs/heads/release/*'], exclude: [] },
          },
          rules: [{ type: 'deletion' }],
        },
      ],
      expectedRule: 'conditions.ref_name',
      expectedText: 'does not target main',
    },
  ])(
    'stops with the rule to resolve on conflict: $name',
    async ({ rulesets, expectedRule, expectedText }) => {
      const project = soloProject();
      const gh = createMockGitHub({
        repo: project.product.repo,
        rulesets: rulesets as GitHubRuleset[],
      });
      const h = stepHarness(gh.run, { projectFile: project });

      expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
      // Zero partial writes (no labels, merge settings, rulesets or variables written).
      expect(gh.writes).toEqual([]);
      expect(loadSetupState(h.home).completed).toEqual([]);
      const output = [...h.out, ...h.err].join('\n');
      expect(output).toContain(expectedRule);
      expect(output).toContain(expectedText);
      expect(output).toContain('FAILED branch ruleset:');
    },
  );

  test('stops on classic branch protection with lock_branch enabled', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      classicProtection: { lock_branch: { enabled: true } },
    });
    const h = stepHarness(gh.run, { projectFile: project });

    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain('lock_branch');
    expect(h.out.join('\n')).toContain('FAILED branch ruleset:');
  });

  test('ignores an unrelated disabled draft ruleset when an active default-branch ruleset exists', () => {
    const result = planRulesetMerge(
      [
        {
          id: 1,
          name: 'draft-experiment',
          target: 'branch',
          enforcement: 'disabled',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [{ type: 'update' }],
        },
        {
          id: 2,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['squash'] },
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  {
                    context: 'CI result',
                    integration_id: GITHUB_ACTIONS_APP_ID,
                  },
                ],
              },
            },
          ],
        },
      ],
      {
        base: 'main',
        mergeMethod: 'squash',
        desiredChecks: [
          { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
        ],
      },
    );
    expect(result.action).toBe('none');
    expect(result.conflicts).toEqual([]);
  });

  test.each([
    { label: 'permissions.admin is false', admin: false as const },
    { label: 'permissions object is omitted', admin: 'omit' as const },
  ])(
    'stops and reports admin permission requirement when $label',
    async ({ admin }) => {
      const project = soloProject();
      const gh = createMockGitHub({ repo: project.product.repo, admin });
      const h = stepHarness(gh.run, { projectFile: project });

      expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
      expect(gh.writes).toEqual([]);
      expect(loadSetupState(h.home).completed).toEqual([]);
      expect(h.out.join('\n')).toContain('admin permission');
      expect(h.out.join('\n')).toContain(
        'FAILED admin permission: Sign in with a GitHub account that has admin permission on acme/widgets',
      );
      expect(h.err.join('\n')).toContain(
        'stopped at github-settings: admin permission failed',
      );
    },
  );

  test('handles HTTP 403 on rulesets or variables without making partial writes', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      failEndpoints: {
        'GET repos/acme/widgets/actions/variables': {
          status: 403,
          message: 'Resource not accessible by integration',
        },
      },
    });
    const h = stepHarness(gh.run, { projectFile: project });

    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain('FAILED repository variables:');
    expect(h.out.join('\n')).toContain('HTTP 403');
  });

  test('creates missing variables, patches differing ones, preserves matching and unrelated ones', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      labels: desiredLabels(project),
      rulesets: [
        {
          id: 1,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['squash'] },
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  {
                    context: 'CI result',
                    integration_id: GITHUB_ACTIONS_APP_ID,
                  },
                ],
              },
            },
          ],
        },
      ],
      variables: {
        MERGE_QUEUE: 'off',
        ALREADY_OK: 'same',
        EXTRA_KEEP: 'untouched',
      },
    });
    const h = stepHarness(gh.run, { projectFile: project });

    expect(
      await runSetup(
        h.deps,
        setupOptions({
          yes: true,
          answers: {
            mergeQueue: 'mergify',
            variables: { ALREADY_OK: 'same', NEW_VAR: 'enabled' },
          },
        }),
      ),
    ).toBe(0);

    expect(gh.writes).toEqual([
      {
        method: 'POST',
        path: 'repos/acme/widgets/actions/variables',
        body: { name: 'NEW_VAR', value: 'enabled' },
      },
      {
        method: 'PATCH',
        path: 'repos/acme/widgets/actions/variables/MERGE_QUEUE',
        body: { name: 'MERGE_QUEUE', value: 'mergify' },
      },
    ]);
    expect(gh.state.variables).toEqual({
      MERGE_QUEUE: 'mergify',
      ALREADY_OK: 'same',
      EXTRA_KEEP: 'untouched',
      NEW_VAR: 'enabled',
    });
  });

  test('solo preset sets no MERGE_QUEUE variable unless mergeQueue answer is mergify', () => {
    const project = soloProject();
    expect(desiredVariables(project)).toEqual([]);
    expect(desiredVariables(project, { mergeQueue: 'none' })).toEqual([]);
    expect(desiredVariables(project, { mergeQueue: 'github' })).toEqual([]);
    expect(desiredVariables(project, { mergeQueue: 'mergify' })).toEqual([
      { name: 'MERGE_QUEUE', value: 'mergify' },
    ]);

    const withFactoryQueue = factoryQueueProject();
    expect(desiredVariables(withFactoryQueue)).toEqual([
      { name: 'FACTORY_MERGE_QUEUE', value: 'mergify' },
    ]);
    // Project-declared factory.mergeQueue is not suppressed by unpersisted
    // answers, so setup and doctor always agree.
    expect(desiredVariables(withFactoryQueue, { mergeQueue: 'none' })).toEqual([
      { name: 'FACTORY_MERGE_QUEUE', value: 'mergify' },
    ]);
    expect(
      desiredVariables(withFactoryQueue, { mergeQueue: 'github' }),
    ).toEqual([{ name: 'FACTORY_MERGE_QUEUE', value: 'mergify' }]);

    // Explicit landing.queue: none or github offers no Mergify variable, even
    // when answers.mergeQueue is mergify; mergify sets its declared variable.
    const withLandingNone = soloProject({
      landing: { queue: { engine: 'none' } },
    });
    expect(desiredVariables(withLandingNone)).toEqual([]);
    expect(
      desiredVariables(withLandingNone, { mergeQueue: 'mergify' }),
    ).toEqual([]);

    const withLandingGithub = soloProject({
      landing: { queue: { engine: 'github' } },
    });
    expect(desiredVariables(withLandingGithub)).toEqual([]);
    expect(
      desiredVariables(withLandingGithub, { mergeQueue: 'mergify' }),
    ).toEqual([]);

    const withLandingMergify = soloProject({
      landing: {
        queue: {
          engine: 'mergify',
          variable: 'FACTORY_MERGE_QUEUE',
          value: 'mergify',
        },
      },
    });
    expect(desiredVariables(withLandingMergify)).toEqual([
      { name: 'FACTORY_MERGE_QUEUE', value: 'mergify' },
    ]);
    expect(
      desiredVariables(withLandingMergify, { mergeQueue: 'none' }),
    ).toEqual([{ name: 'FACTORY_MERGE_QUEUE', value: 'mergify' }]);

    // Legacy dual-block shared-repository file sets factory.mergeQueue's variable.
    const legacyDualBlock: ProjectFile = {
      ...withFactoryQueue,
      product: {
        ...withFactoryQueue.product,
        mergeQueue: {
          bot: 'mergify[bot]',
          branchPrefix: 'mergify/merge-queue/',
          variable: 'MERGE_QUEUE',
          value: 'mergify',
        },
      },
    };
    expect(desiredVariables(legacyDualBlock)).toEqual([
      { name: 'FACTORY_MERGE_QUEUE', value: 'mergify' },
    ]);
    expect(
      desiredVariables(legacyDualBlock, { mergeQueue: 'mergify' }),
    ).toEqual([{ name: 'FACTORY_MERGE_QUEUE', value: 'mergify' }]);
  });

  test('wildcard ref patterns: FNM_PATHNAME (*, ?), globstar (**/) and slash bases', async () => {
    expect(matchesRefPattern('refs/heads/ma*', 'refs/heads/main', 'main')).toBe(
      true,
    );
    expect(
      matchesRefPattern('refs/heads/m?in', 'refs/heads/main', 'main'),
    ).toBe(true);
    expect(
      matchesRefPattern('refs/heads/[a-z]ain', 'refs/heads/main', 'main'),
    ).toBe(true);
    expect(
      matchesRefPattern('refs/heads/[!m]ain', 'refs/heads/main', 'main'),
    ).toBe(false);
    // FNM_PATHNAME: `*`, `?` and `[...]` do not cross `/`.
    expect(
      matchesRefPattern('refs/heads/*', 'refs/heads/release/v1', 'release/v1'),
    ).toBe(false);
    expect(matchesRefPattern('refs/heads/a?b', 'refs/heads/a/b', 'a/b')).toBe(
      false,
    );
    expect(
      matchesRefPattern('refs/heads/a[!x]b', 'refs/heads/a/b', 'a/b'),
    ).toBe(false);
    // Globstar `**/` matches zero or more path segments; trailing `**` acts like `*` (no `/`).
    expect(
      matchesRefPattern('refs/heads/**/*', 'refs/heads/main', 'main'),
    ).toBe(true);
    expect(
      matchesRefPattern(
        'refs/heads/**/*',
        'refs/heads/release/v1',
        'release/v1',
      ),
    ).toBe(true);
    expect(
      matchesRefPattern('refs/heads/qa/**/*', 'refs/heads/qa/v1', 'qa/v1'),
    ).toBe(true);
    expect(
      matchesRefPattern('refs/heads/qa/**/*', 'refs/heads/main', 'main'),
    ).toBe(false);
    expect(matchesRefPattern('refs/heads/**', 'refs/heads/main', 'main')).toBe(
      true,
    );
    expect(
      matchesRefPattern('refs/heads/**', 'refs/heads/release/v1', 'release/v1'),
    ).toBe(false);
    expect(
      matchesRefPattern('refs/heads/release/*', 'refs/heads/main', 'main'),
    ).toBe(false);

    const project = soloProject();
    // Case (a): include ~ALL, exclude refs/heads/ma* excludes main -> must create protect-main.
    const excludedAll: GitHubRuleset = {
      id: 30,
      name: 'protect-except-ma',
      target: 'branch',
      enforcement: 'active',
      conditions: {
        ref_name: { include: ['~ALL'], exclude: ['refs/heads/ma*'] },
      },
      rules: [
        { type: 'deletion' },
        { type: 'non_fast_forward' },
        {
          type: 'pull_request',
          parameters: { allowed_merge_methods: ['squash'] },
        },
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
            ],
          },
        },
      ],
    };
    const ghExcluded = createMockGitHub({
      repo: project.product.repo,
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      labels: desiredLabels(project),
      rulesets: [excludedAll],
    });
    const doctorExcluded = stepHarness(ghExcluded.run, {
      projectFile: project,
    });
    expect(await runDoctorSteps(doctorExcluded.deps)).toBe(1);
    expect(doctorExcluded.out.join('\n')).toContain('FAILED branch ruleset:');

    const setupExcluded = stepHarness(ghExcluded.run, { projectFile: project });
    expect(
      await runSetup(setupExcluded.deps, setupOptions({ yes: true })),
    ).toBe(0);
    expect(ghExcluded.writes).toHaveLength(1);
    expect(ghExcluded.writes[0]?.method).toBe('POST');
    expect(ghExcluded.writes[0]?.path).toBe('repos/acme/widgets/rulesets');

    // Case (b): wildcard include refs/heads/* with conflicting rule stops with conflict.
    const wildcardConflict: GitHubRuleset = {
      id: 31,
      name: 'all-branches-merge',
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/*'], exclude: [] } },
      rules: [
        {
          type: 'pull_request',
          parameters: { allowed_merge_methods: ['merge'] },
        },
      ],
    };
    const ghConflict = createMockGitHub({
      repo: project.product.repo,
      rulesets: [wildcardConflict],
    });
    const hConflict = stepHarness(ghConflict.run, { projectFile: project });
    expect(await runSetup(hConflict.deps, setupOptions({ yes: true }))).toBe(1);
    expect(ghConflict.writes).toEqual([]);
    expect(hConflict.out.join('\n')).toContain('all-branches-merge');
    expect(hConflict.out.join('\n')).toContain('FAILED branch ruleset:');

    // Case (c): wildcard include refs/heads/m?in with update rule stops with conflict.
    const wildcardUpdate = planRulesetMerge(
      [
        {
          id: 32,
          name: 'freeze-glob',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['refs/heads/m?in'], exclude: [] },
          },
          rules: [{ type: 'update' }],
        },
      ],
      {
        base: 'main',
        mergeMethod: 'squash',
        desiredChecks: [
          { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
        ],
      },
    );
    expect(wildcardUpdate.action).toBe('conflict');
    expect(wildcardUpdate.conflicts[0]?.rule).toBe('update');

    // Case (d): `refs/heads/**/*` include with conflicting rules stops with conflict on main.
    const globstarConflict = planRulesetMerge(
      [
        {
          id: 33,
          name: 'globstar-merge',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['refs/heads/**/*'], exclude: [] },
          },
          rules: [
            { type: 'update' },
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['merge'] },
            },
          ],
        },
      ],
      {
        base: 'main',
        mergeMethod: 'squash',
        desiredChecks: [
          { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
        ],
      },
    );
    expect(globstarConflict.action).toBe('conflict');
    expect(globstarConflict.conflicts.map((c) => c.rule)).toEqual([
      'update',
      'pull_request',
    ]);

    // Case (e): `refs/heads/**/*` in exclude excludes main -> not covered, must create.
    const globstarExcluded = planRulesetMerge(
      [
        {
          id: 34,
          name: 'exclude-globstar',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~ALL'], exclude: ['refs/heads/**/*'] },
          },
          rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['squash'] },
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  {
                    context: 'CI result',
                    integration_id: GITHUB_ACTIONS_APP_ID,
                  },
                ],
              },
            },
          ],
        },
      ],
      {
        base: 'main',
        mergeMethod: 'squash',
        desiredChecks: [
          { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
        ],
      },
    );
    expect(globstarExcluded.action).toBe('create');

    // Case (f): default branch containing a slash (`release/v1`): `refs/heads/*` does NOT
    // cover it under FNM_PATHNAME, so setup creates a dedicated ruleset instead of reporting ok.
    const slashBase = planRulesetMerge(
      [
        {
          id: 35,
          name: 'top-level-only',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['refs/heads/*'], exclude: [] },
          },
          rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['squash'] },
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  {
                    context: 'CI result',
                    integration_id: GITHUB_ACTIONS_APP_ID,
                  },
                ],
              },
            },
          ],
        },
      ],
      {
        base: 'release/v1',
        mergeMethod: 'squash',
        desiredChecks: [
          { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
        ],
      },
    );
    expect(slashBase.action).toBe('create');
  });

  test('doctor checks saved variables only for the matching checkout', async () => {
    const project = soloProject();
    const checkout = projectFixture(
      testTempDir('settings-checkout-'),
      starterProjectFile({
        preset: 'solo',
        repo: project.product.repo,
        base: 'main',
        checks: ['CI result'],
        roles: ['platform'],
      }),
    );
    const gh = createMockGitHub({ repo: project.product.repo });
    const h = stepHarness(gh.run, { checkout });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    gh.writes.length = 0;
    const save = (repo: string) =>
      writeFileSync(
        setupStatePath(h.home),
        JSON.stringify({
          version: 1,
          answers: {
            repo,
            mergeQueue: 'mergify',
            variables: { FIRST_FLAG: 'on' },
          },
          completed: [],
        }),
      );
    save('acme/first');
    expect(await runDoctorSteps(h.deps)).toBe(0);
    h.out.length = 0;
    save(project.product.repo.toUpperCase());
    expect(await runDoctorSteps(h.deps)).toBe(1);
    expect(h.out.join('\n')).toContain('FIRST_FLAG (missing)');
    expect(gh.writes).toEqual([]);
  });

  test('setup and doctor agree on repository variables after setup with answers', async () => {
    // 1. Project with factory.mergeQueue: setup with mergeQueue: none still sets
    //    the project-declared variable, so doctor and resumed setup both pass.
    const factoryProj = factoryQueueProject();
    const gh1 = createMockGitHub({ repo: factoryProj.product.repo });
    const h1 = stepHarness(gh1.run, { projectFile: factoryProj });
    expect(
      await runSetup(
        h1.deps,
        setupOptions({ yes: true, answers: { mergeQueue: 'none' } }),
      ),
    ).toBe(0);
    gh1.writes.length = 0;
    const doc1 = stepHarness(gh1.run, { projectFile: factoryProj }, h1.home);
    expect(await runDoctorSteps(doc1.deps)).toBe(0);
    const resume1 = stepHarness(gh1.run, { projectFile: factoryProj }, h1.home);
    expect(await runSetup(resume1.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh1.writes).toEqual([]);

    // 2. Solo project with answers.mergeQueue: mergify and answers.variables:
    //    doctor and resumed setup without answers both pass with zero changes.
    const soloProj = soloProject();
    const gh2 = createMockGitHub({ repo: soloProj.product.repo });
    const h2 = stepHarness(gh2.run, { projectFile: soloProj });
    expect(
      await runSetup(
        h2.deps,
        setupOptions({
          yes: true,
          answers: { mergeQueue: 'mergify', variables: { EXTRA_FLAG: 'on' } },
        }),
      ),
    ).toBe(0);
    gh2.writes.length = 0;
    const doc2 = stepHarness(gh2.run, { projectFile: soloProj }, h2.home);
    expect(await runDoctorSteps(doc2.deps)).toBe(0);
    const resume2 = stepHarness(gh2.run, { projectFile: soloProj }, h2.home);
    expect(await runSetup(resume2.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh2.writes).toEqual([]);
  });

  test('stops with a branch mismatch diagnostic when product.base differs from repository default_branch', async () => {
    const project = soloProject({
      product: {
        repo: 'acme/widgets',
        base: 'develop',
        queueChecks: ['CI result'],
      },
    });
    const gh = createMockGitHub({
      repo: 'acme/widgets',
      defaultBranch: 'main',
    });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain(
      'project.product.base (develop) does not match repository default branch (main)',
    );
    expect(h.out.join('\n')).toContain('FAILED project file:');
  });

  test('write-time 403 stops with admin-permission diagnostic before creating labels, without misclassifying rate limits', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      failEndpoints: {
        'PATCH repos/acme/widgets': {
          status: 403,
          message: 'Resource not accessible by personal access token',
        },
      },
    });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
    // Admin-scoped merge PATCH runs first, so zero labels were created.
    expect(gh.state.labels).toEqual([]);
    expect(gh.writes).toHaveLength(1);
    expect(gh.writes[0]?.method).toBe('PATCH');
    expect(h.err.join('\n')).toContain('requires admin permission');
    expect(h.err.join('\n')).toContain('HTTP 403');

    const ghRateLimit = createMockGitHub({
      repo: project.product.repo,
      failEndpoints: {
        'PATCH repos/acme/widgets': {
          status: 403,
          message: 'You have exceeded a secondary rate limit',
        },
      },
    });
    const hRate = stepHarness(ghRateLimit.run, { projectFile: project });
    expect(await runSetup(hRate.deps, setupOptions({ yes: true }))).toBe(1);
    expect(hRate.err.join('\n')).toContain('secondary rate limit');
    expect(hRate.err.join('\n')).not.toContain('requires admin permission');
  });

  test('persists positional repo for doctor/resume and refuses a positional repo differing from a local checkout', async () => {
    const projectYaml = `version: 1
preset: solo
product:
  repo: acme/remote
  base: main
  queueChecks: [CI result]
builderSeats:
  - role: platform
    slots: 1
`;
    const gh = createMockGitHub({ repo: 'acme/remote', projectYaml });
    const h = stepHarness(gh.run, {});

    // First setup with positional repo persists `repo` in setup-state.json.
    expect(
      await runSetup(
        h.deps,
        setupOptions({ yes: true, answers: { repo: 'acme/remote' } }),
      ),
    ).toBe(0);
    expect(loadSetupState(h.home).answers.repo).toBe('acme/remote');

    // Doctor and resumed setup (both with no positional repo) check acme/remote and pass.
    gh.writes.length = 0;
    const doc = stepHarness(gh.run, {}, h.home);
    expect(await runDoctorSteps(doc.deps)).toBe(0);
    expect(doc.out).toContain('  github-settings: ok');
    const resumed = stepHarness(gh.run, {}, h.home);
    expect(await runSetup(resumed.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toEqual([]);

    // When a local checkout exists, a differing positional repo is refused with zero writes.
    const ghLocal = createMockGitHub({ repo: 'acme/other' });
    const hMismatch = stepHarness(ghLocal.run, {
      checkout: process.env.FACTORY_PRODUCT_DIR!,
    });
    expect(
      await runSetup(
        hMismatch.deps,
        setupOptions({ yes: true, answers: { repo: 'acme/other' } }),
      ),
    ).toBe(1);
    expect(ghLocal.writes).toEqual([]);
    expect(hMismatch.out.join('\n')).toContain(
      'requested repository (acme/other) does not match local product checkout (acme/shop)',
    );
  });

  test('stops before any writes when a non-branch ruleset already uses protect-<base>', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      rulesets: [
        {
          id: 50,
          name: 'protect-main',
          target: 'tag',
          source_type: 'Repository',
          enforcement: 'active',
          conditions: {},
          rules: [],
        },
      ],
    });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain('existing tag ruleset "protect-main"');
    expect(h.out.join('\n')).toContain('FAILED branch ruleset:');
  });

  test('fails closed on non-404 classic branch protection errors and unreadable organization rulesets', async () => {
    const project = soloProject();
    const ghProtectionErr = createMockGitHub({
      repo: project.product.repo,
      failEndpoints: {
        'GET repos/acme/widgets/branches/main/protection': {
          status: 500,
          message: 'Internal Server Error',
        },
      },
    });
    const h1 = stepHarness(ghProtectionErr.run, { projectFile: project });
    expect(await runSetup(h1.deps, setupOptions({ yes: true }))).toBe(1);
    expect(ghProtectionErr.writes).toEqual([]);
    expect(h1.out.join('\n')).toContain('could not read branch protection');

    const ghOrgErr = createMockGitHub({
      repo: project.product.repo,
      rulesets: [
        {
          id: 60,
          name: 'org-branch',
          target: 'branch',
          source_type: 'Organization',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [],
        },
      ],
      failEndpoints: {
        'GET repos/acme/widgets/rulesets/60': {
          status: 403,
          message: 'Forbidden',
        },
      },
    });
    const h2 = stepHarness(ghOrgErr.run, { projectFile: project });
    expect(await runSetup(h2.deps, setupOptions({ yes: true }))).toBe(1);
    expect(ghOrgErr.writes).toEqual([]);
    expect(h2.out.join('\n')).toContain('could not read ruleset 60');
  });

  test('refuses invalid variable names in answers.variables', async () => {
    const project = soloProject();
    const gh = createMockGitHub({ repo: project.product.repo });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(
      await runSetup(
        h.deps,
        setupOptions({
          yes: true,
          answers: { variables: { '../bad': 'x' } },
        }),
      ),
    ).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain('is not valid');
  });

  test('reads .factory/project.yml from GitHub when given a repository without a local checkout', async () => {
    const projectYaml = `version: 1
preset: solo
product:
  repo: acme/remote
  base: main
  queueChecks: [CI result]
builderSeats:
  - role: platform
    slots: 1
`;
    const gh = createMockGitHub({
      repo: 'acme/remote',
      projectYaml,
    });
    const h = stepHarness(gh.run, {});

    expect(
      await runSetup(
        h.deps,
        setupOptions({ yes: true, answers: { repo: 'acme/remote' } }),
      ),
    ).toBe(0);
    expect(gh.state.rulesets).toHaveLength(1);
    expect(gh.state.allow_merge_commit).toBe(false);
    expect(gh.state.labels.some((l) => l.name === 'role:platform')).toBe(true);
  });

  test('rejects a remote .factory/project.yml whose product.repo does not match', async () => {
    const projectYaml = `version: 1
preset: solo
product:
  repo: acme/other
  base: main
  queueChecks: [CI result]
builderSeats:
  - role: platform
    slots: 1
`;
    const gh = createMockGitHub({
      repo: 'acme/remote',
      projectYaml,
    });
    const h = stepHarness(gh.run, {});
    expect(
      await runSetup(
        h.deps,
        setupOptions({ yes: true, answers: { repo: 'acme/remote' } }),
      ),
    ).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(h.out.join('\n')).toContain('does not match acme/remote');
  });

  test('rejects oversized or alias-using remote .factory/project.yml and invalid ruleset IDs', async () => {
    const oversized = createMockGitHub({
      repo: 'acme/remote',
      projectYaml: '#'.repeat(257 * 1024),
    });
    const hOver = stepHarness(oversized.run, {});
    expect(
      await runSetup(
        hOver.deps,
        setupOptions({ yes: true, answers: { repo: 'acme/remote' } }),
      ),
    ).toBe(1);
    expect(oversized.writes).toEqual([]);
    expect(hOver.out.join('\n')).toContain('exceeds 256 KiB');

    const aliased = createMockGitHub({
      repo: 'acme/remote',
      projectYaml:
        'version: 1\nbase: &b main\nproduct:\n  repo: acme/remote\n  base: *b\n  queueChecks: [CI]\nbuilderSeats:\n  - role: platform\n',
    });
    const hAlias = stepHarness(aliased.run, {});
    expect(
      await runSetup(
        hAlias.deps,
        setupOptions({ yes: true, answers: { repo: 'acme/remote' } }),
      ),
    ).toBe(1);
    expect(aliased.writes).toEqual([]);
    expect(hAlias.out.join('\n')).toContain('unsupported YAML aliases');

    const project = soloProject();
    const badIdRun: Runner = (command, args) => {
      const path = args.at(-1) ?? '';
      if (path === 'repos/acme/widgets') {
        return {
          code: 0,
          stdout: JSON.stringify({
            full_name: 'acme/widgets',
            default_branch: 'main',
            permissions: { admin: true },
            private: true,
            allow_squash_merge: true,
            allow_merge_commit: false,
            allow_rebase_merge: false,
          }),
          stderr: '',
        };
      }
      if (path.startsWith('repos/acme/widgets/labels'))
        return { code: 0, stdout: '[]', stderr: '' };
      if (path.startsWith('repos/acme/widgets/rulesets'))
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              id: '../evil',
              name: 'x',
              target: 'branch',
              enforcement: 'active',
            },
          ]),
          stderr: '',
        };
      if (path.startsWith('repos/acme/widgets/actions/variables'))
        return {
          code: 0,
          stdout: JSON.stringify({ total_count: 0, variables: [] }),
          stderr: '',
        };
      return {
        code: 1,
        stdout: '',
        stderr: `unexpected ${command} ${args.join(' ')}`,
      };
    };
    const hBadId = stepHarness(badIdRun, { projectFile: project });
    expect(await runSetup(hBadId.deps, setupOptions({ yes: true }))).toBe(1);
    expect(hBadId.out.join('\n')).toContain('invalid ruleset ID');
  });

  test('--plan --json exposes detections, conflicts and previews as structured JSON', async () => {
    const project = factoryQueueProject();
    const gh = createMockGitHub({ repo: project.product.repo });
    const h = stepHarness(gh.run, { projectFile: project });
    expect(await runSetup(h.deps, setupOptions({ planJson: true }))).toBe(0);
    expect(gh.writes).toEqual([]);
    expectPlanSchema(JSON.parse(h.out.join('\n')));
    const parsed = JSON.parse(h.out.join('\n')) as {
      steps: {
        id: string;
        changes: { kind: string; method: string; path: string }[];
      }[];
    };
    expect(parsed.steps).toHaveLength(1);
    expect(parsed.steps[0]?.id).toBe('github-settings');
    expect(
      parsed.steps[0]?.changes.some(
        (c) =>
          c.kind === 'github' &&
          c.method === 'POST' &&
          c.path === 'repos/acme/factory/rulesets',
      ),
    ).toBe(true);
    expect(
      parsed.steps[0]?.changes.some(
        (c) =>
          c.kind === 'github' &&
          c.method === 'POST' &&
          c.path === 'repos/acme/factory/actions/variables',
      ),
    ).toBe(true);
  });

  test('handles paginated labels and variables across multiple pages', async () => {
    const project = soloProject();
    const gh = createMockGitHub({
      repo: project.product.repo,
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      labels: desiredLabels(project),
      paginateLabels: true,
      paginateVariables: true,
      variables: { VAR_A: '1', VAR_B: '2' },
      rulesets: [
        {
          id: 1,
          name: 'protect-main',
          target: 'branch',
          enforcement: 'active',
          conditions: {
            ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
          },
          rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            {
              type: 'pull_request',
              parameters: { allowed_merge_methods: ['squash'] },
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  {
                    context: 'CI result',
                    integration_id: GITHUB_ACTIONS_APP_ID,
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const h = stepHarness(gh.run, {
      projectFile: project,
      variables: { VAR_A: '1', VAR_B: '2' },
    });
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    expect(gh.writes).toEqual([]);
  });

  test('runs cleanly through crewmill doctor (read-only) and reports missing or ok settings', async () => {
    const project = soloProject();
    const gh = createMockGitHub({ repo: project.product.repo });
    const h = stepHarness(gh.run, { projectFile: project });

    // Before setup: doctor fails on missing labels, merge settings and ruleset, with zero writes.
    expect(await runDoctorSteps(h.deps)).toBe(1);
    expect(gh.writes).toEqual([]);
    expect(gh.reads.every((call) => readsOnly('gh', ['api', call.path]))).toBe(
      true,
    );
    expect(h.out.join('\n')).toContain('FAILED labels:');
    expect(h.out.join('\n')).toContain('FAILED merge settings:');
    expect(h.out.join('\n')).toContain('FAILED branch ruleset:');

    // After setup: doctor passes with zero writes.
    expect(await runSetup(h.deps, setupOptions({ yes: true }))).toBe(0);
    gh.writes.length = 0;
    const afterDoctor = stepHarness(gh.run, { projectFile: project }, h.home);
    expect(await runDoctorSteps(afterDoctor.deps)).toBe(0);
    expect(gh.writes).toEqual([]);
    expect(afterDoctor.out).toContain('  github-settings: ok');
    expect(afterDoctor.out.at(-1)).toBe('doctor: ok (1 step)');
  });

  test('derives merge settings and required checks accurately for each merge method', () => {
    expect(desiredMergeSettings('squash')).toEqual({
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
    });
    expect(desiredMergeSettings('merge')).toEqual({
      allow_squash_merge: false,
      allow_merge_commit: true,
      allow_rebase_merge: false,
    });
    expect(desiredMergeSettings('rebase')).toEqual({
      allow_squash_merge: false,
      allow_merge_commit: false,
      allow_rebase_merge: true,
    });
    expect(desiredRequiredChecks(soloProject())).toEqual([
      { context: 'CI result', integration_id: GITHUB_ACTIONS_APP_ID },
    ]);
  });
});

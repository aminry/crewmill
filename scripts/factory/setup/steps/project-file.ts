// The `project-file` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 6, and "The starter project file"). A repository that has
// `.factory/project.yml` on its default branch is left alone, and the step
// checks the file as startup does. Otherwise it reads the repository's CI
// workflows, the check names of its recent pull requests (or of the default
// branch's head), its labels and its agent rules, asks for a preset and the
// few values it cannot detect, and writes a starter project file from them
// deterministically: no agent session. It commits the file (and starter agent
// rules where the repository has none) to the `factory/onboard` branch and
// opens the onboarding pull request, each previewed first, the files as diffs.
//
// The `custom` preset, for a product with a fleet, staging or resets, stays the
// agent-assisted onboarding (`crewmill init`): the step asks a person to run it.
import type { ProjectFile } from '../../project-types.ts';
import { compiledReviewPolicy } from '../../review-policy.ts';
import { signalWarnings } from '../../main-health-state.ts';
import { stringify } from 'yaml';
import { firstSetupPhrase, isFactoryCheckout } from '../factory-root.ts';
import {
  GITHUB_ACTIONS_APP_ID,
  PRESETS,
  type Preset,
} from '../../project-defaults.ts';
import {
  checkProjectText,
  contentsPath,
  isPlainObject,
  PROJECT_FILE_PATH,
  readJson,
  readRepoFile,
  refPath,
  type FileRead,
} from '../github-read.ts';
import {
  performAll,
  type Answers,
  type Change,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';
import {
  inspectRepository,
  repositoryChecks,
  type ProjectFacts,
  type RepositoryFacts,
} from './project.ts';

/** The branch the onboarding pull request is opened from, as `crewmill init` uses. */
export const ONBOARD_BRANCH = 'factory/onboard';
export const AGENT_RULES = 'AGENTS.md';
export const AREAS_INDEX = 'docs/agents/README.md';
export const ONBOARD_TITLE = 'Put this repository under the factory';

/** Seats per builder role in a starter file: `solo` has one role, `team` two. */
const SLOTS_PER_ROLE = 2;
const PRESET_ROLES: Record<Exclude<Preset, 'custom'>, string[]> = {
  solo: ['platform'],
  team: ['platform', 'backend'],
};
const PRESET_GATES: Record<Exclude<Preset, 'custom'>, string[]> = {
  solo: ['g5'],
  team: ['g5', 'g6'],
};
/** Roles a builder seat may not take: the lead's and the reviewers'. */
const RESERVED_ROLES = new Set(['lead', 'g5', 'g6', 'reviewer', 'security']);
const ROLE = /^[a-z][a-z0-9-]*$/;
const MAX_ROLES = 4;
const MAX_CHECKS = 20;
/** Pull request heads read for check names, newest first, before the default branch's head. */
const RECENT_PULLS = 5;
const SHA = /^[0-9a-f]{40}$/;

export interface OnboardingPull {
  number: number;
  url: string;
  head: string;
  draft: boolean;
}

export type ExistingFile =
  | {
      state: 'valid';
      preset: Preset | null;
      /** Where it has a field this factory version does not know, which startup ignores. */
      ignored: string[];
      warnings: string[];
    }
  | { state: 'invalid'; problem: string };

export interface DetectedChecks {
  names: string[];
  /** Where they were read: `pull request #7` or `main`. */
  source: string | null;
}

export interface ProjectFileFacts {
  project: ProjectFacts;
  /** The file on the default branch, when it has one: then it is left alone. */
  existing: ExistingFile | null;
  /** Why the default branch's project file or the onboarding state could not be read. */
  error: string | null;
  /** The open onboarding pull request, when there is one: then nothing is written. */
  pull: OnboardingPull | null;
  /** The onboarding branch's head, when it exists without an open pull request. */
  branch: string | null;
  /** Files the branch changes against the default branch, besides the ones this step writes. */
  branchOtherFiles: string[];
  /** Each file the step may write, as the onboarding branch has it now (null: absent). */
  branchFiles: Record<string, { sha: string; content: string } | null>;
  workflows: string[];
  checks: DetectedChecks;
  /** Builder roles named by the repository's `role:` labels. */
  roleLabels: string[];
  /** Which agent rules the default branch has. */
  rules: { agents: boolean; claude: boolean };
  areasIndex: boolean;
}

const isPreset = (value: unknown): value is Preset =>
  typeof value === 'string' && (PRESETS as readonly string[]).includes(value);

const textItem = (value: string) =>
  value.trim() !== '' && !/[\p{Cc}]/u.test(value) && value.length <= 200;

function validateRoles(value: unknown) {
  if (!Array.isArray(value) || value.length === 0)
    return 'name at least one builder role';
  if (value.length > MAX_ROLES) return `name at most ${MAX_ROLES} roles`;
  const roles = value as string[];
  for (const role of roles) {
    if (!ROLE.test(role) || role.length > 40)
      return `${role.slice(0, 40)} is not a role (lowercase letters, digits and hyphens, starting with a letter)`;
    if (RESERVED_ROLES.has(role))
      return `${role} is the lead's or a reviewer's role`;
  }
  if (new Set(roles).size !== roles.length) return 'each role once';
  return undefined;
}

function validateChecks(value: unknown) {
  if (!Array.isArray(value) || value.length === 0)
    return 'name at least one check a pull request needs to land';
  if (value.length > MAX_CHECKS) return `name at most ${MAX_CHECKS} checks`;
  const checks = value as string[];
  if (!checks.every(textItem))
    return 'a check name is one line of at most 200 characters';
  if (new Set(checks).size !== checks.length) return 'each check once';
  return undefined;
}

/** The preset a run uses: the answer, when it is one. */
const presetOf = (answers: Answers): Preset | undefined =>
  isPreset(answers.preset) ? answers.preset : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];

export interface StarterInput {
  repo: string;
  base: string;
  preset: Exclude<Preset, 'custom'>;
  roles: readonly string[];
  checks: readonly string[];
  /** The agent rules file, when it is not `AGENTS.md`. */
  rules?: string;
}

/** The starter project file, the same text for the same input. */
export function starterProjectFile(input: StarterInput): string {
  const file = {
    version: 1,
    preset: input.preset,
    product: {
      repo: input.repo,
      base: input.base,
      queueChecks: [...input.checks],
    },
    // The merge queue step chooses the engine; until then pull requests land
    // through the factory merge job with no queue.
    landing: { queue: { engine: 'none' } },
    builderSeats: input.roles.map((role) => ({
      role,
      slots: SLOTS_PER_ROLE,
    })),
    review: { policy: { default: PRESET_GATES[input.preset] } },
    ...(input.rules ? { task: { rules: input.rules } } : {}),
  };
  return [
    "# The factory's settings for this repository.",
    '# Every field left out takes its default: the factory lists them in',
    '# docs/reference/project-file-defaults.md.',
    stringify(file, { lineWidth: 0 }),
  ].join('\n');
}

/** Markdown code: a fence longer than any run of backticks in the text. */
export function code(text: string) {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/`+/g)].map(([run]) => run.length),
  );
  const fence = '`'.repeat(longest + 1);
  const pad = longest ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

const codeList = (items: readonly string[]) => items.map(code).join(', ');

/** Starter agent rules, for a repository with neither AGENTS.md nor CLAUDE.md. */
export function starterAgentRules(checks: readonly string[]): string {
  return `# Working rules for agents in this repository

These rules apply to every agent session that changes this repository.
Each rule says why, so use judgement where its reason does not reach, and propose a change to a rule that looks wrong.

## Check a change

- Run the checks CI runs before you push, since a pull request lands only once ${codeList(checks)} ${checks.length === 1 ? 'passes' : 'pass'} on its head.
- Give new behaviour a test that fails without the change, so the change stays proven.
- Never print, log or commit a secret.

## Land a pull request

- Open one pull request per task and name its issue in the body, so the factory can route its review and close the issue when it lands.
- Land it through the factory, which merges it once its review gates approve the head and its required checks pass on it.

## Read next

- Before touching an area, read its note in [\`docs/agents/\`](${AREAS_INDEX}).
`;
}

/** The starter index of area notes. */
export function starterAreasIndex(): string {
  return `# Area notes

Each note here records what an agent needs to know before changing one area of this repository: when it applies and why.
Add a note by pull request when you learn something the code does not tell you.
`;
}

export interface PlannedFile {
  path: string;
  content: string;
  summary: string;
  message: string;
}

/** The files the onboarding pull request adds, given the answers. */
export function starterFiles(
  repository: RepositoryFacts,
  facts: ProjectFileFacts,
  input: {
    preset: Exclude<Preset, 'custom'>;
    roles: string[];
    checks: string[];
  },
): PlannedFile[] {
  const rules =
    !facts.rules.agents && facts.rules.claude ? 'CLAUDE.md' : undefined;
  const files: Record<string, () => PlannedFile> = {
    [PROJECT_FILE_PATH]: () => ({
      path: PROJECT_FILE_PATH,
      content: starterProjectFile({
        repo: repository.repo,
        base: repository.defaultBranch,
        ...input,
        ...(rules ? { rules } : {}),
      }),
      summary: `the starter project file (preset ${input.preset})`,
      message: "Add the factory's project file",
    }),
    [AGENT_RULES]: () => ({
      path: AGENT_RULES,
      content: starterAgentRules(input.checks),
      summary: 'starter working rules for agent sessions',
      message: 'Add starter working rules for agent sessions',
    }),
    [AREAS_INDEX]: () => ({
      path: AREAS_INDEX,
      content: starterAreasIndex(),
      summary: 'the index of area notes',
      message: 'Add the index of area notes',
    }),
  };
  // The paths come from `plannedPaths` alone, so the reused-branch guard
  // judges a branch against exactly what is written.
  return plannedPaths(facts).map((path) => files[path]!());
}

/**
 * The paths the step writes, given what the default branch has: the same
 * whatever the answers, so a reused branch is judged against exactly them.
 */
export function plannedPaths(
  facts: Pick<ProjectFileFacts, 'rules' | 'areasIndex'>,
): string[] {
  return [
    PROJECT_FILE_PATH,
    ...(!facts.rules.agents && !facts.rules.claude ? [AGENT_RULES] : []),
    ...(!facts.areasIndex ? [AREAS_INDEX] : []),
  ];
}

export function onboardingBody(
  repository: RepositoryFacts,
  facts: ProjectFileFacts,
  files: readonly PlannedFile[],
  input: {
    preset: Exclude<Preset, 'custom'>;
    roles: string[];
    checks: string[];
  },
  /** Whether setup runs from the npm package's copy, which names no registry package. */
  fromPackage = !isFactoryCheckout(),
): string {
  const seats = input.roles.length * SLOTS_PER_ROLE;
  return [
    'This pull request puts this repository under the factory.',
    '`crewmill setup` wrote it from what it detected, with no agent session.',
    '',
    '## What it adds',
    '',
    ...files.map((file) => `- \`${file.path}\`: ${file.summary}.`),
    '',
    '## What the project file says',
    '',
    `- Preset \`${input.preset}\`, with ${seats} builder seats (${codeList(input.roles.map((role) => `role:${role}`))} issues).`,
    `- A pull request lands once ${codeList(PRESET_GATES[input.preset].map((gate) => gate.toUpperCase()))} ${PRESET_GATES[input.preset].length === 1 ? 'approves' : 'approve'} its head and ${codeList(input.checks)} ${input.checks.length === 1 ? 'passes' : 'pass'} on it.`,
    '- No merge queue yet: the merge queue step of `crewmill setup` sets one up.',
    '',
    '## What was detected',
    '',
    `- Default branch \`${repository.defaultBranch}\`.`,
    `- CI workflows: ${facts.workflows.length ? codeList(facts.workflows) : 'none'}.`,
    `- Checks: ${facts.checks.names.length ? `${codeList(facts.checks.names)} on ${facts.checks.source}` : 'none on recent pull requests or the default branch'}.`,
    '',
    '## Next',
    '',
    `Review the files and merge this pull request, then run setup again (${firstSetupPhrase(fromPackage)} on a first install, else \`crewmill setup\`): its next steps install the factory for this repository and apply the labels, the default branch ruleset and the merge settings the project file names.`,
    '',
  ].join('\n');
}

function readOnboardingPull(
  context: SetupContext,
  repository: RepositoryFacts,
): { pull: OnboardingPull | null; error: string | null } {
  const [owner] = repository.repo.split('/');
  const head = encodeURIComponent(`${owner}:${ONBOARD_BRANCH}`);
  const read = readJson(context.run, [
    'api',
    `repos/${repository.repo}/pulls?state=open&head=${head}&base=${encodeURIComponent(repository.defaultBranch)}&per_page=10`,
  ]);
  if (!read.ok || !Array.isArray(read.data))
    return {
      pull: null,
      error: `open pull requests from ${ONBOARD_BRANCH} are unreadable (${read.ok ? 'unexpected response' : read.error})`,
    };
  const rows = read.data.flatMap((row): OnboardingPull[] => {
    if (!isPlainObject(row) || !isPlainObject(row.head)) return [];
    const sha = row.head.sha;
    const repo = isPlainObject(row.head.repo) ? row.head.repo.full_name : null;
    if (
      typeof row.number !== 'number' ||
      !Number.isSafeInteger(row.number) ||
      row.number < 1 ||
      typeof sha !== 'string' ||
      !SHA.test(sha) ||
      typeof repo !== 'string' ||
      repo.toLowerCase() !== repository.repo.toLowerCase()
    )
      return [];
    return [
      {
        number: row.number,
        url: `https://github.com/${repository.repo}/pull/${row.number}`,
        head: sha,
        draft: row.draft === true,
      },
    ];
  });
  if (rows.length > 1)
    return {
      pull: null,
      error: `${rows.length} open pull requests from ${ONBOARD_BRANCH}: close all but one`,
    };
  return { pull: rows[0] ?? null, error: null };
}

function readOnboardingBranch(
  context: SetupContext,
  repo: string,
): { head: string | null; error: string | null } {
  const read = readJson(context.run, [
    'api',
    `repos/${repo}/git/ref/heads/${ONBOARD_BRANCH}`,
  ]);
  if (!read.ok)
    return read.status === 404
      ? { head: null, error: null }
      : {
          head: null,
          error: `branch ${ONBOARD_BRANCH} is unreadable (${read.error})`,
        };
  const object = isPlainObject(read.data) ? read.data.object : undefined;
  const sha = isPlainObject(object) ? object.sha : undefined;
  // A prefix match (`factory/onboard-old`) comes back as a list.
  if (
    !isPlainObject(read.data) ||
    read.data.ref !== `refs/heads/${ONBOARD_BRANCH}` ||
    typeof sha !== 'string' ||
    !SHA.test(sha)
  )
    return { head: null, error: null };
  return { head: sha, error: null };
}

/** The paths the branch changes against the default branch. */
function branchChanges(
  context: SetupContext,
  repository: RepositoryFacts,
): { files: string[]; error: string | null } {
  const read = readJson(context.run, [
    'api',
    `repos/${repository.repo}/compare/${refPath(repository.defaultBranch)}...${refPath(ONBOARD_BRANCH)}`,
  ]);
  if (!read.ok || !isPlainObject(read.data) || !Array.isArray(read.data.files))
    return {
      files: [],
      error: `branch ${ONBOARD_BRANCH} cannot be compared with ${repository.defaultBranch} (${read.ok ? 'unexpected response' : read.error})`,
    };
  return {
    // A rename lists its new path as `filename` and its old one as
    // `previous_filename`: the old path's removal is a change too.
    files: read.data.files.flatMap((file) =>
      isPlainObject(file)
        ? [file.filename, file.previous_filename].filter(
            (name): name is string => typeof name === 'string',
          )
        : [],
    ),
    error: null,
  };
}

function listNames(
  context: SetupContext,
  repository: RepositoryFacts,
  path: string,
): { names: string[]; error: string | null } {
  const read = readJson(context.run, [
    'api',
    `${path ? contentsPath(repository.repo, path) : `repos/${repository.repo}/contents`}?ref=${encodeURIComponent(repository.defaultBranch)}`,
  ]);
  if (!read.ok)
    return read.status === 404
      ? { names: [], error: null }
      : { names: [], error: `${path || 'the root'}: ${read.error}` };
  if (!Array.isArray(read.data))
    return { names: [], error: `${path || 'the root'} is not a folder` };
  return {
    names: read.data.flatMap((entry) =>
      isPlainObject(entry) &&
      typeof entry.name === 'string' &&
      (entry.type === 'file' || entry.type === 'symlink')
        ? [entry.name]
        : [],
    ),
    error: null,
  };
}

/**
 * The check suites of one commit's workflow runs from the repository's own
 * workflow files. GitHub also runs workflows of its own as GitHub Actions
 * (Copilot code review, CodeQL default setup, Dependabot), with paths under
 * `dynamic/`, and their checks are no CI a pull request needs to pass.
 */
function ownWorkflowSuites(
  context: SetupContext,
  repo: string,
  sha: string,
): Set<number> | null {
  const read = readJson(context.run, [
    'api',
    `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
  ]);
  if (
    !read.ok ||
    !isPlainObject(read.data) ||
    !Array.isArray(read.data.workflow_runs)
  )
    return null;
  return new Set(
    read.data.workflow_runs.flatMap((run) =>
      isPlainObject(run) &&
      typeof run.path === 'string' &&
      /^\.github\/workflows\/[^/]+\.ya?ml(?:@.*)?$/.test(run.path) &&
      typeof run.check_suite_id === 'number'
        ? [run.check_suite_id]
        : [],
    ),
  );
}

/** The names of one commit's checks from the repository's own workflows, sorted. */
function checkNamesOn(
  context: SetupContext,
  repo: string,
  sha: string,
): string[] | null {
  const read = readJson(context.run, [
    'api',
    `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
  ]);
  if (
    !read.ok ||
    !isPlainObject(read.data) ||
    !Array.isArray(read.data.check_runs)
  )
    return null;
  const runs = read.data.check_runs.filter(
    (run): run is Record<string, unknown> =>
      isPlainObject(run) &&
      isPlainObject(run.app) &&
      run.app.id === GITHUB_ACTIONS_APP_ID,
  );
  if (!runs.length) return [];
  const suites = ownWorkflowSuites(context, repo, sha);
  if (!suites) return null;
  const names = runs.flatMap((run) => {
    const suite = isPlainObject(run.check_suite) ? run.check_suite.id : null;
    return typeof run.name === 'string' &&
      textItem(run.name) &&
      typeof suite === 'number' &&
      suites.has(suite)
      ? [run.name]
      : [];
  });
  return [...new Set(names)].sort();
}

/**
 * The checks a pull request reports: those of the newest recent pull request
 * with any from the repository's own workflows, else those of the default
 * branch's head.
 */
function detectChecks(
  context: SetupContext,
  repository: RepositoryFacts,
): DetectedChecks {
  const pulls = readJson(context.run, [
    'api',
    `repos/${repository.repo}/pulls?state=all&base=${encodeURIComponent(repository.defaultBranch)}&per_page=${RECENT_PULLS}`,
  ]);
  const heads =
    pulls.ok && Array.isArray(pulls.data)
      ? pulls.data.flatMap((row): { number: number; sha: string }[] => {
          if (!isPlainObject(row) || !isPlainObject(row.head)) return [];
          const { sha, ref } = row.head;
          // A fork's pull request runs the fork's own workflow files, so its
          // check names are an outsider's choice: only this repository's own
          // branches are read.
          const from = isPlainObject(row.head.repo)
            ? row.head.repo.full_name
            : null;
          return typeof row.number === 'number' &&
            typeof sha === 'string' &&
            SHA.test(sha) &&
            ref !== ONBOARD_BRANCH &&
            typeof from === 'string' &&
            from.toLowerCase() === repository.repo.toLowerCase()
            ? [{ number: row.number, sha }]
            : [];
        })
      : [];
  for (const head of heads.slice(0, RECENT_PULLS)) {
    const names = checkNamesOn(context, repository.repo, head.sha);
    if (names?.length) return { names, source: `pull request #${head.number}` };
  }
  if (repository.head) {
    const names = checkNamesOn(context, repository.repo, repository.head);
    if (names?.length)
      return { names, source: `${repository.defaultBranch}'s head` };
  }
  return { names: [], source: null };
}

function detectRoleLabels(context: SetupContext, repo: string): string[] {
  const read = readJson(context.run, [
    'api',
    `repos/${repo}/labels?per_page=100`,
  ]);
  if (!read.ok || !Array.isArray(read.data)) return [];
  const roles = read.data.flatMap((label) => {
    if (!isPlainObject(label) || typeof label.name !== 'string') return [];
    const role = /^role:(.+)$/.exec(label.name)?.[1];
    return role && ROLE.test(role) && !RESERVED_ROLES.has(role) ? [role] : [];
  });
  return [...new Set(roles)].sort().slice(0, MAX_ROLES);
}

function emptyFacts(project: ProjectFacts): ProjectFileFacts {
  return {
    project,
    existing: null,
    error: null,
    pull: null,
    branch: null,
    branchOtherFiles: [],
    branchFiles: {},
    workflows: [],
    checks: { names: [], source: null },
    roleLabels: [],
    rules: { agents: false, claude: false },
    areasIndex: false,
  };
}

function reviewWarnings(config: ProjectFile) {
  const policy = compiledReviewPolicy(config.review);
  const gates = policy.gatesForPath(PROJECT_FILE_PATH);
  if (gates.length > 0)
    return policy.gateInDefault('g6') && !gates.includes('g6')
      ? [
          `${config.product.repo}: ${PROJECT_FILE_PATH} sets review.policy but drops the default G6 gate. Require G6 for the project file`,
        ]
      : [];
  return [
    `${config.product.repo}: changes to ${PROJECT_FILE_PATH} can change review.policy without any review gate. Require G6 for the project file`,
  ];
}

function existingFile(
  read: Extract<FileRead, { state: 'file' }>,
  repository: RepositoryFacts,
  home: string,
): ExistingFile {
  const checked = checkProjectText(
    read.text,
    repository.repo,
    repository.defaultBranch,
    'ignore',
  );
  return checked.error === null
    ? {
        state: 'valid',
        preset: checked.config.preset ?? null,
        ignored: checked.ignored,
        warnings: [
          ...checked.warnings,
          ...reviewWarnings(checked.config),
          ...signalWarnings(
            home,
            new Date(),
            checked.config.mainHealth?.sources,
          ),
        ],
      }
    : { state: 'invalid', problem: checked.error };
}

/** Everything the step reads; it reads no more than the state calls for. */
export function inspectProjectFile(
  context: SetupContext,
  checkoutOverride?: string,
): ProjectFileFacts {
  const project = inspectRepository(context, checkoutOverride);
  const facts = emptyFacts(project);
  const repository = project.repository;
  if (!repository || !repository.head) return facts;
  const base = readRepoFile(
    context.run,
    repository.repo,
    repository.head,
    PROJECT_FILE_PATH,
    { regular: true },
  );
  if (base.state === 'unreadable') {
    facts.error = `${PROJECT_FILE_PATH} on ${repository.defaultBranch} is unreadable (${base.error})`;
    return facts;
  }
  if (base.state === 'file') {
    facts.existing = existingFile(
      base,
      repository,
      context.env.FACTORY_HOME || context.home,
    );
    return facts;
  }
  const pull = readOnboardingPull(context, repository);
  if (pull.error) {
    facts.error = pull.error;
    return facts;
  }
  if (pull.pull) {
    facts.pull = pull.pull;
    return facts;
  }
  const root = listNames(context, repository, '');
  const workflows = listNames(context, repository, '.github/workflows');
  const areas = readRepoFile(
    context.run,
    repository.repo,
    repository.head,
    AREAS_INDEX,
  );
  const problem =
    root.error ??
    workflows.error ??
    (areas.state === 'unreadable' ? areas.error : null);
  if (problem) {
    facts.error = `the default branch is unreadable: ${problem}`;
    return facts;
  }
  facts.rules = {
    agents: root.names.includes(AGENT_RULES),
    claude: root.names.includes('CLAUDE.md'),
  };
  facts.areasIndex = areas.state === 'file';
  facts.workflows = workflows.names
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  facts.checks = detectChecks(context, repository);
  facts.roleLabels = detectRoleLabels(context, repository.repo);
  const branch = readOnboardingBranch(context, repository.repo);
  if (branch.error) {
    facts.error = branch.error;
    return facts;
  }
  facts.branch = branch.head;
  if (branch.head) {
    const changed = branchChanges(context, repository);
    if (changed.error) {
      facts.error = changed.error;
      return facts;
    }
    // Any change the plan would not write, an agent rules file the default
    // branch already has among them, would reach the pull request unpreviewed.
    const planned = plannedPaths(facts);
    facts.branchOtherFiles = changed.files.filter(
      (file) => !planned.includes(file),
    );
    for (const path of planned) {
      const read = readRepoFile(
        context.run,
        repository.repo,
        branch.head,
        path,
      );
      if (read.state === 'unreadable') {
        facts.error = `branch ${ONBOARD_BRANCH} is unreadable: ${read.error}`;
        return facts;
      }
      facts.branchFiles[path] =
        read.state === 'file' ? { sha: read.sha, content: read.text } : null;
    }
  }
  return facts;
}

/** Whether the step has a starter file to write: nothing in place, and nothing in the way. */
function writable(facts: ProjectFileFacts): facts is ProjectFileFacts & {
  project: { repository: RepositoryFacts & { head: string } };
} {
  const repository = facts.project.repository;
  return (
    repository !== null &&
    repository.head !== null &&
    repository.push &&
    !repository.archived &&
    facts.existing === null &&
    facts.error === null &&
    facts.pull === null &&
    facts.branchOtherFiles.length === 0
  );
}

function detectionLines(facts: ProjectFileFacts): string[] {
  const repository = facts.project.repository;
  if (!repository)
    return [`project file: no repository (${facts.project.error})`];
  const branch = repository.defaultBranch;
  if (!repository.head) return [`project file: ${branch} has no commits`];
  if (facts.existing)
    return [
      facts.existing.state === 'valid'
        ? `project file: ${PROJECT_FILE_PATH} on ${branch} is valid${facts.existing.preset ? ` (preset ${facts.existing.preset})` : ''}; left alone${ignoredNote(facts.existing.ignored)}`
        : `project file: ${PROJECT_FILE_PATH} on ${branch} does not validate (${facts.existing.problem}); left alone`,
    ];
  if (facts.error) return [`project file: ${facts.error}`];
  if (facts.pull)
    return [
      `project file: missing on ${branch}`,
      `onboarding pull request: #${facts.pull.number} open at ${facts.pull.head.slice(0, 12)} (${facts.pull.url})`,
    ];
  const lines = [
    `project file: missing on ${branch}`,
    `CI workflows: ${facts.workflows.length ? facts.workflows.join(', ') : 'none'}`,
    facts.checks.names.length
      ? `checks: ${facts.checks.names.join(', ')} (on ${facts.checks.source})`
      : 'checks: none on recent pull requests or the default branch',
    `role labels: ${facts.roleLabels.length ? facts.roleLabels.map((role) => `role:${role}`).join(', ') : 'none'}`,
    `agent rules: ${facts.rules.agents ? AGENT_RULES : facts.rules.claude ? 'CLAUDE.md (no AGENTS.md)' : `none (a starter ${AGENT_RULES} is proposed)`}`,
    `area notes index: ${facts.areasIndex ? AREAS_INDEX : `none (a starter ${AREAS_INDEX} is proposed)`}`,
  ];
  for (const job of facts.checks.names.filter((name) =>
    /failure[ _-]+list/i.test(name),
  ))
    lines.push(
      `If ${job} logs MAIN_SAFETY_SPECS on pushes and queue drafts, set mainHealth.sources.push.evidenceJob and mainHealth.sources.queue.evidenceJob to ${job}.`,
    );
  if (facts.branch)
    lines.push(
      facts.branchOtherFiles.length
        ? `branch ${ONBOARD_BRANCH}: at ${facts.branch.slice(0, 12)}, changes ${facts.branchOtherFiles.join(', ')} besides the starter files; left alone`
        : `branch ${ONBOARD_BRANCH}: at ${facts.branch.slice(0, 12)} with no open pull request; reused`,
    );
  if (!repository.push)
    lines.push(`project file: no write permission on ${repository.repo}`);
  return lines;
}

function questionsFor(facts: ProjectFileFacts, answers: Answers): Question[] {
  if (!writable(facts)) return [];
  const presetQuestion: Question = {
    id: 'preset',
    prompt: 'How is the project run?',
    kind: 'choice',
    options: [
      { value: 'solo', label: 'one person, one repository' },
      {
        value: 'team',
        label: 'a busy repository: two builder roles and G6 on sensitive paths',
      },
      {
        value: 'custom',
        label:
          'a product with a fleet, staging or resets: onboarded with an agent (crewmill init)',
      },
    ],
    suggestion: 'solo',
    reason: 'the preset for one person and one repository',
  };
  const preset = presetOf(answers);
  if (!preset || preset === 'custom') return [presetQuestion];
  const roles = facts.roleLabels.length
    ? facts.roleLabels
    : PRESET_ROLES[preset];
  return [
    presetQuestion,
    {
      id: 'builderRoles',
      prompt: `Builder roles (each gets ${SLOTS_PER_ROLE} seats and takes role:<role> issues)`,
      kind: 'list',
      suggestion: roles,
      reason: facts.roleLabels.length
        ? "the repository's role: labels"
        : `the ${preset} preset's ${roles.length === 1 ? 'role' : 'roles'}`,
      validate: validateRoles,
    },
    {
      id: 'queueChecks',
      prompt: 'The checks a pull request needs to pass to land',
      kind: 'list',
      ...(facts.checks.names.length
        ? {
            suggestion: facts.checks.names,
            reason: `the GitHub Actions checks on ${facts.checks.source}`,
          }
        : {}),
      validate: validateChecks,
    },
  ];
}

function planFor(
  facts: ProjectFileFacts,
  answers: Answers,
  fromPackage: boolean,
): Change[] {
  if (!writable(facts)) return [];
  const repository = facts.project.repository;
  const preset = presetOf(answers);
  if (!preset) return [];
  if (preset === 'custom')
    return [
      {
        kind: 'manual',
        summary: `onboard ${repository.repo} with an agent session (the custom preset)`,
        instructions: [
          `Run crewmill init ${repository.repo} in another terminal.`,
          `It starts one agent session that writes ${PROJECT_FILE_PATH} for a product with a fleet, staging or resets, adapts its CI and opens the onboarding pull request from ${ONBOARD_BRANCH}.`,
          'Come back here once it has opened the pull request.',
        ],
      },
    ];
  const roles = strings(answers.builderRoles);
  const checks = strings(answers.queueChecks);
  if (validateRoles(roles) || validateChecks(checks)) return [];
  const input = { preset, roles, checks };
  const files = starterFiles(repository, facts, input);
  // The file is checked as startup checks it before anything is previewed.
  const checked = checkProjectText(
    files[0]!.content,
    repository.repo,
    repository.defaultBranch,
  );
  if (checked.error !== null)
    throw new Error(
      `setup: the starter project file does not validate: ${checked.error}`,
    );
  const changes: Change[] = [];
  if (!facts.branch)
    changes.push({
      kind: 'github',
      summary: `create branch ${ONBOARD_BRANCH} at ${repository.defaultBranch}'s head`,
      method: 'POST',
      path: `repos/${repository.repo}/git/refs`,
      body: { ref: `refs/heads/${ONBOARD_BRANCH}`, sha: repository.head },
    });
  for (const file of files) {
    const onBranch = facts.branchFiles[file.path] ?? null;
    if (onBranch?.content === file.content) continue;
    changes.push({
      kind: 'repo-file',
      summary: file.summary,
      repo: repository.repo,
      branch: ONBOARD_BRANCH,
      path: file.path,
      content: file.content,
      message: file.message,
      ...(onBranch ? { previous: onBranch } : {}),
    });
  }
  changes.push({
    kind: 'github',
    summary: `open the onboarding pull request from ${ONBOARD_BRANCH}`,
    method: 'POST',
    path: `repos/${repository.repo}/pulls`,
    body: {
      title: ONBOARD_TITLE,
      head: ONBOARD_BRANCH,
      base: repository.defaultBranch,
      body: onboardingBody(repository, facts, files, input, fromPackage),
    },
  });
  return changes;
}

const ignoredNote = (ignored: readonly string[]) =>
  ignored.length
    ? ` (this factory version does not know a field in ${ignored.join(', ')} and ignores it, as startup does)`
    : '';

function verifyFor(context: SetupContext, facts: ProjectFileFacts): Check[] {
  const repository = facts.project.repository;
  if (!repository || !repository.head)
    return repositoryChecks(facts.project).filter((check) => !check.ok);
  const branch = repository.defaultBranch;
  if (facts.existing)
    return [
      facts.existing.state === 'valid'
        ? {
            name: 'project file',
            ok: true,
            lines: [
              `project file: ${PROJECT_FILE_PATH} on ${branch} is valid${ignoredNote(facts.existing.ignored)}`,
              ...facts.existing.warnings.map((line) => `warning: ${line}`),
            ],
          }
        : {
            name: 'project file',
            ok: false,
            lines: [
              `project file: ${PROJECT_FILE_PATH} on ${branch} does not validate: ${facts.existing.problem}`,
            ],
            fix: `Fix ${PROJECT_FILE_PATH} on ${branch} of ${repository.repo}, which the factory cannot load (setup never overwrites it), then run crewmill setup again`,
          },
    ];
  if (facts.error)
    return [
      {
        name: 'project file',
        ok: false,
        lines: [`project file: ${facts.error}`],
        fix: 'Check gh auth status and access to the repository, then run crewmill setup again',
      },
    ];
  if (facts.pull) {
    const read = readRepoFile(
      context.run,
      repository.repo,
      facts.pull.head,
      PROJECT_FILE_PATH,
      { regular: true },
    );
    // A file about to land is checked strictly, as `crewmill init` and
    // `project-cli.ts validate` check one: no field this factory does not know.
    const problem =
      read.state === 'file'
        ? checkProjectText(read.text, repository.repo, branch).error
        : read.state === 'missing'
          ? `the pull request has no ${PROJECT_FILE_PATH}`
          : read.error;
    return [
      problem === null
        ? {
            name: 'project file',
            ok: true,
            lines: [
              `project file: valid on pull request #${facts.pull.number} at ${facts.pull.head.slice(0, 12)}`,
            ],
          }
        : {
            name: 'project file',
            ok: false,
            lines: [
              `project file: pull request #${facts.pull.number} at ${facts.pull.head.slice(0, 12)}: ${problem}`,
            ],
            fix: `Fix ${PROJECT_FILE_PATH} on ${ONBOARD_BRANCH} (${facts.pull.url}), then run crewmill setup again`,
          },
      {
        name: 'onboarding pull request',
        ok: false,
        lines: [
          `onboarding pull request: #${facts.pull.number} is open, not merged (${facts.pull.url})`,
        ],
        fix: `Review and merge ${facts.pull.url}, then run crewmill setup again`,
      },
    ];
  }
  if (facts.branchOtherFiles.length)
    return [
      {
        name: 'project file',
        ok: false,
        lines: [
          `project file: missing on ${branch}, and branch ${ONBOARD_BRANCH} changes ${facts.branchOtherFiles.join(', ')}`,
        ],
        fix: `Open a pull request from ${ONBOARD_BRANCH} or delete the branch, then run crewmill setup again`,
      },
    ];
  const access = repositoryChecks(facts.project).filter((check) => !check.ok);
  if (access.length) return access;
  return [
    {
      name: 'project file',
      ok: false,
      lines: [`project file: missing on ${branch}`],
      fix: `Run crewmill setup ${repository.repo} to open the onboarding pull request`,
    },
  ];
}

export function createProjectFileStep(
  options: {
    checkout?: string;
    /** The factory setup runs from (tests); defaults to this one. */
    factoryRoot?: string;
  } = {},
): SetupStep<ProjectFileFacts> {
  const fromPackage = !isFactoryCheckout(options.factoryRoot);
  return {
    id: 'project-file',
    title: 'The project file: a starter file and the onboarding pull request',

    async detect(context): Promise<Detected<ProjectFileFacts>> {
      const facts = inspectProjectFile(context, options.checkout);
      return { lines: detectionLines(facts), facts };
    },

    questions: (detected, answers) => questionsFor(detected.facts, answers),

    plan: (detected, answers) => planFor(detected.facts, answers, fromPackage),

    apply: performAll,

    async verify(context) {
      return verifyFor(context, inspectProjectFile(context, options.checkout));
    },
  };
}

export const projectFileStep = createProjectFileStep();

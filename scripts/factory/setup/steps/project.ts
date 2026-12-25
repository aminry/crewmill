// The `project` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 5): which GitHub repository the installation sets up, and what
// GitHub says about it: its default branch and head commit, the account's
// permission on it, whether its owner is a user or an organization, and its
// visibility. It asks for the repository when neither the command line, the
// answers file, the setup state nor a product checkout names one.
//
// It changes nothing: cloning the product checkout and listing the project in
// the installation stay with `crewmill onboard`, which needs the project file
// the next step (`project-file`) proposes to be on the default branch first.
import { isPlainObject, readJson, refPath, validRepo } from '../github-read.ts';
import { targetRepo } from '../product-checkout.ts';
import {
  performAll,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';

export interface RepositoryFacts {
  repo: string;
  /** Where the repository came from: an answer or the product checkout. */
  source: 'answer' | 'checkout';
  defaultBranch: string;
  /** The default branch's head commit; null for a repository with no commits. */
  head: string | null;
  ownerType: 'User' | 'Organization' | null;
  visibility: string | null;
  archived: boolean;
  push: boolean;
  admin: boolean;
}

export type ProjectFacts =
  | { repository: RepositoryFacts; error: null }
  | {
      repository: null;
      /** No repository could be named. */
      unnamed: boolean;
      error: string;
    };

const BRANCH = /^(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** What GitHub says about the repository the setup works on. */
export function inspectRepository(
  context: SetupContext,
  checkoutOverride?: string,
): ProjectFacts {
  const target = targetRepo(context, checkoutOverride);
  if (target.repo === null)
    return {
      repository: null,
      unnamed: context.answers?.repo === undefined,
      error: target.error,
    };
  const { repo, source } = target;
  const read = readJson(context.run, ['api', `repos/${repo}`]);
  if (!read.ok)
    return {
      repository: null,
      unnamed: false,
      error: `${repo} is unreadable (${read.error})`,
    };
  const data = read.data;
  if (
    !isPlainObject(data) ||
    !validRepo(data.full_name) ||
    typeof data.default_branch !== 'string' ||
    !BRANCH.test(data.default_branch)
  )
    return {
      repository: null,
      unnamed: false,
      error: `${repo}: unexpected repository response`,
    };
  if (data.full_name.toLowerCase() !== repo.toLowerCase())
    return {
      repository: null,
      unnamed: false,
      error: `${repo} is now ${data.full_name} on GitHub: set up ${data.full_name}`,
    };
  const permissions = isPlainObject(data.permissions) ? data.permissions : {};
  const owner = isPlainObject(data.owner) ? data.owner : {};
  const branch = readJson(context.run, [
    'api',
    `repos/${repo}/branches/${refPath(data.default_branch)}`,
  ]);
  let head: string | null = null;
  if (branch.ok) {
    const commit = isPlainObject(branch.data) ? branch.data.commit : undefined;
    const sha = isPlainObject(commit) ? commit.sha : undefined;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha))
      return {
        repository: null,
        unnamed: false,
        error: `${repo}: unexpected branch response for ${data.default_branch}`,
      };
    head = sha;
  } else if (branch.status !== 404)
    return {
      repository: null,
      unnamed: false,
      error: `${repo}: branch ${data.default_branch} is unreadable (${branch.error})`,
    };
  return {
    repository: {
      repo: data.full_name,
      source,
      defaultBranch: data.default_branch,
      head,
      ownerType:
        owner.type === 'User' || owner.type === 'Organization'
          ? owner.type
          : null,
      visibility:
        typeof data.visibility === 'string'
          ? data.visibility
          : data.private === true
            ? 'private'
            : data.private === false
              ? 'public'
              : null,
      archived: data.archived === true,
      push: permissions.push === true,
      admin: permissions.admin === true,
    },
    error: null,
  };
}

export function repositoryLines(facts: ProjectFacts): string[] {
  if (!facts.repository) return [`repository: ${facts.error}`];
  const r = facts.repository;
  const owner =
    r.ownerType === 'Organization'
      ? 'organization-owned'
      : r.ownerType === 'User'
        ? 'user-owned'
        : 'owner type unknown';
  return [
    `repository ${r.repo} (${r.source === 'answer' ? 'as given' : 'from the product checkout'}): ${owner}, ${r.visibility ?? 'visibility unknown'}${r.archived ? ', archived' : ''}`,
    r.head
      ? `default branch ${r.defaultBranch} at ${r.head.slice(0, 12)}`
      : `default branch ${r.defaultBranch}: no commits`,
    `permission: ${r.admin ? 'admin' : r.push ? 'write' : 'read only'}`,
  ];
}

/** Why the repository cannot be set up from this account, or no reason. */
export function repositoryChecks(facts: ProjectFacts): Check[] {
  if (!facts.repository)
    return [
      {
        name: 'repository',
        ok: false,
        lines: [`repository: ${facts.error}`],
        fix: facts.unnamed
          ? 'Run crewmill setup <owner/repo>'
          : 'Check the repository name and gh auth status, then run crewmill setup again',
      },
    ];
  const r = facts.repository;
  const checks: Check[] = [
    {
      name: 'repository',
      ok: !r.archived,
      lines: [
        r.archived
          ? `repository ${r.repo}: archived`
          : `repository ${r.repo}: readable`,
      ],
      ...(r.archived
        ? { fix: `Unarchive ${r.repo} on GitHub, or set up another repository` }
        : {}),
    },
    {
      name: 'write permission',
      ok: r.push,
      lines: [
        r.push
          ? `permission on ${r.repo}: ${r.admin ? 'admin' : 'write'}`
          : `permission on ${r.repo}: read only`,
      ],
      ...(r.push
        ? {}
        : {
            fix: `Sign in with a GitHub account that can push to ${r.repo} (gh auth status), then run crewmill setup again`,
          }),
    },
    {
      name: 'default branch',
      ok: r.head !== null,
      lines: [
        r.head
          ? `default branch ${r.defaultBranch} at ${r.head.slice(0, 12)}`
          : `default branch ${r.defaultBranch}: no commits`,
      ],
      ...(r.head
        ? {}
        : {
            fix: `Push a first commit to ${r.defaultBranch} of ${r.repo}, then run crewmill setup again`,
          }),
    },
  ];
  return checks;
}

const repoQuestion: Question = {
  id: 'repo',
  prompt: 'Which GitHub repository does the factory work on (owner/name)?',
  kind: 'text',
  validate: (value) =>
    validRepo(value) ? undefined : 'the answer is a GitHub owner/name',
};

export function createProjectStep(
  options: { checkout?: string } = {},
): SetupStep<ProjectFacts> {
  return {
    id: 'project',
    title: 'The GitHub repository the factory works on',

    async detect(context): Promise<Detected<ProjectFacts>> {
      const facts = inspectRepository(context, options.checkout);
      return { lines: repositoryLines(facts), facts };
    },

    // Asked when nothing names the repository; an answer is always checked.
    questions: (detected, answers) =>
      detected.facts.repository?.source === 'checkout' &&
      answers.repo === undefined
        ? []
        : [repoQuestion],

    plan: () => [],

    apply: performAll,

    async verify(context) {
      return repositoryChecks(inspectRepository(context, options.checkout));
    },
  };
}

export const projectStep = createProjectStep();

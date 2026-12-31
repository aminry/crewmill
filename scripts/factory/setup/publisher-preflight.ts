import type { Runner } from '../runner.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { guardProblem, type GuardApi } from '../review-gates-guard.ts';
import {
  readRepoFile,
  checkProjectText,
  PROJECT_FILE_PATH,
  readJson,
  validRepo,
} from './github-read.ts';
import { pinsMatch } from './publisher.ts';

export function missingProtection(
  review: Parameters<typeof compiledReviewPolicy>[0],
  paths: string[],
) {
  const policy = compiledReviewPolicy(review);
  return [
    ...new Set([
      PROJECT_FILE_PATH,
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
      ...paths.filter(
        (path) =>
          path.startsWith('.github/workflows/') ||
          path.startsWith('scripts/ci/') ||
          ((path.startsWith('scripts/factory/') ||
            path.startsWith('scripts/train/')) &&
            !path.includes('/test/') &&
            !path.endsWith('.test.ts')) ||
          path.startsWith('harness/') ||
          path.startsWith('proof/') ||
          path.startsWith('scripts/proof/') ||
          path.startsWith('.factory/proof/'),
      ),
    ]),
  ].filter(
    (path) =>
      !policy.gatesForPath(path).includes('g6') || !policy.riskFor('g6', path),
  );
}

// Only display reasons we construct locally. Never echo a thrown API,
// process or parser error, which can contain credentials.
export class PublisherRefusal extends Error {}

export function ensure(
  ok: unknown,
  message = 'Cannot verify GitHub settings. Stop for manual inspection.',
): asserts ok {
  if (!ok) throw new PublisherRefusal(message);
}

export type PublisherOwner = { type: string; login: string; id: number };

export function sameOwner(actual: PublisherOwner, expected: PublisherOwner) {
  return (
    actual.id === expected.id &&
    actual.type === expected.type &&
    actual.login === expected.login
  );
}

type Answer = PublisherOwner & {
  full_name: string;
  default_branch: string;
  owner: PublisherOwner;
  permissions: { admin: boolean };
  id: number;
  sha: string;
  truncated: boolean;
  tree: { path: string }[];
  total_count: number;
  branch_policies: { type: string }[];
  secrets: { name: string }[];
  variables: { name: string }[];
  installations: { app_slug: string; app_id: number }[];
  name: string;
  value: string;
};

export function readApi(run: Runner, path: string) {
  const result = readJson(run, ['api', '--hostname', 'github.com', path]);
  ensure(result.ok, 'A required GitHub read failed. Check owner access.');
  return result.data as Answer;
}

export function preflight(
  run: Runner,
  repo: string,
  installed?: number,
  uploaded = false,
) {
  ensure(validRepo(repo) && repo.split('/')[0]!.length <= 39);
  const root = 'repos/' + repo;
  const get = (path: string) => readApi(run, root + '/' + path);
  const repository = readApi(run, root);
  ensure(
    repository.full_name === repo &&
      repository.default_branch === 'main' &&
      (repository.owner.type === 'Organization' ||
        repository.owner.type === 'User') &&
      repository.owner.login === repo.split('/')[0] &&
      repository.permissions.admin === true &&
      Number.isSafeInteger(repository.id) &&
      Number.isSafeInteger(repository.owner.id) &&
      repository.owner.id > 0,
    'Expected the approved repository, main and admin access.',
  );
  const { login, type, id } = repository.owner;
  const owner = { login, type, id };
  if (type === 'User')
    ensure(
      sameOwner(readApi(run, 'user'), owner),
      'Sign in to GitHub CLI as the personal repository owner. Collaborators cannot register this App.',
    );
  const sha = get('commits/main').sha;
  ensure(typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha));
  function file(path: string) {
    const result = readRepoFile(run, repo, sha, path, { regular: true });
    ensure(result.state === 'file');
    return result.text;
  }
  const config = checkProjectText(file(PROJECT_FILE_PATH), repo, 'main').config;
  const gate = config?.factory.gateCheck;
  ensure(
    gate &&
      gate.app.slug.length <= 34 &&
      config.factory.repo === repo &&
      config.factory.base === 'main' &&
      gate.environment === 'review-gates' &&
      gate.name === 'Review gates' &&
      gate.workflow === 'review-gates.yml' &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(gate.app.slug),
    'Project or publisher configuration mismatch.',
  );
  const tree = get('git/trees/' + sha + '?recursive=1');
  ensure(
    tree.truncated === false && Array.isArray(tree.tree),
    'Main tree is incomplete.',
  );
  const paths = tree.tree.map((entry) => entry.path);
  ensure(paths.every((path) => typeof path === 'string' && path.length > 0));
  const missing = missingProtection(config.review, paths);

  ensure(
    !missing.length,
    'Repair full G6 coverage manually on main:\n' +
      missing
        .map((path) => JSON.stringify(path).replaceAll('@', '\\u0040'))
        .join('\n'),
  );
  ensure(
    pinsMatch(
      file('.mergify.yml'),
      file('.github/workflows/' + gate.workflow),
      gate,
      'main',
    ),
    'Repair queue and workflow pins manually.',
  );
  const api: GuardApi = <T>(path: string) => {
    const data = get(path);
    if (path.includes('deployment-branch-policies?'))
      ensure(
        data.total_count === 1 && data.branch_policies[0].type === 'branch',
      );
    return data as unknown as T;
  };
  ensure(
    !guardProblem(api, 'main', gate, config.factory.requiredChecks[0]!),
    'Repair main and environment protections manually.',
  );
  const finalRepo = readApi(run, root);
  ensure(
    finalRepo.id === repository.id &&
      finalRepo.full_name === repo &&
      sameOwner(finalRepo.owner, owner) &&
      finalRepo.default_branch === 'main',
  );
  const env = 'environments/review-gates';
  const secrets = get(env + '/secrets');
  const variables = get(env + '/variables');
  ensure(
    secrets.total_count === Number(uploaded) &&
      secrets.secrets.length === Number(uploaded) &&
      (!uploaded || secrets.secrets[0]?.name === 'REVIEW_GATES_APP_KEY') &&
      variables.total_count === variables.variables.length &&
      variables.total_count < 30 &&
      variables.variables.every(
        (item) => item.name.toUpperCase() !== 'REVIEW_GATES_APP_ID' || uploaded,
      ),
    'Environment already configured. Run the publisher doctor or repair manually.',
  );
  // GET /user/installations requires an App user token. For personal
  // accounts the new App's JWT proves the installation before upload.
  if (type === 'Organization') {
    const installs = readApi(
      run,
      'orgs/' + login + '/installations?per_page=100',
    );
    ensure(
      installs.total_count === installs.installations.length &&
        installs.installations.every(
          (app: { app_slug: string; app_id: number }) =>
            typeof app.app_slug === 'string' &&
            (app.app_slug !== gate.app.slug ||
              (app.app_id === installed && installed !== undefined)),
        ),
    );
    if (installed !== undefined)
      ensure(
        installs.installations.some(
          (item) =>
            item.app_id === installed && item.app_slug === gate.app.slug,
        ),
      );
  }
  ensure(get('commits/main').sha === sha, 'Main moved during preflight.');
  return {
    repo,
    owner,
    id: repository.id,
    sha,
    slug: gate.app.slug,
    placeholder: gate.app.id,
  };
}

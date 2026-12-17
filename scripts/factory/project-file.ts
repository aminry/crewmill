import { createRequire } from 'node:module';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { checkoutGit, defaultBranch } from './project-bootstrap.ts';
import schema from './project.schema.json' with { type: 'json' };
import { modelRouteOrder } from './model-routes.ts';
import { withSecondSeats } from './project-roles.ts';
import type { ProjectFile } from './project-types.ts';

const PROJECT_FILE = '.factory/project.yml';
export const GITHUB_ACTIONS_APP_ID = 15368;

const require = createRequire(import.meta.url);
let validate: ValidateFunction<ProjectFile> | undefined;

function validator() {
  if (!validate) {
    const { default: Ajv2020 } =
      require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
    validate = new Ajv2020({ ownProperties: true })
      .addFormat('regex', (source: string) => {
        try {
          new RegExp(source);
          return true;
        } catch {
          return false;
        }
      })
      .compile<ProjectFile>(schema);
  }
  return validate;
}

// Keep diagnostics to schema paths and constraints. An unknown key may itself
// contain sensitive text, so do not include it or the rejected value.
function schemaIssue(error: ErrorObject) {
  const path =
    'project' +
    error.instancePath.replace(/\/(\d+)(?=\/|$)/g, '[$1]').replaceAll('/', '.');
  if (error.keyword === 'required')
    return path + '.' + error.params.missingProperty + ' is required';
  if (error.keyword === 'additionalProperties')
    return path + ' contains an unknown field';
  if (error.keyword === 'pattern') return path + ' has an invalid format';
  if (error.keyword === 'format')
    return path.replace(/\.source$/, '') + ' is not a valid regular expression';
  return path + ' ' + (error.message ?? 'fails the project schema');
}

function assertDistinct(values: string[], path: string) {
  if (new Set(values).size !== values.length)
    throw new Error(path + ' contains duplicate values');
}

export function validateProjectConfig(
  data: unknown,
  branch: string,
): ProjectFile {
  const validate = validator();
  if (!validate(data)) throw new Error(schemaIssue(validate.errors![0]));
  const config = data;
  if (config.product.base !== branch)
    throw new Error(
      'project.product.base must match the default branch ' + branch,
    );
  if (config.product.repo.split('/')[0] !== config.product.owner)
    throw new Error('project.product.repo must match project.product.owner');
  // The factory reads carried approvals from the review gates check, and any
  // branch's workflow can publish a GitHub Actions check of any name.
  if (config.product.reviewGates.appId === GITHUB_ACTIONS_APP_ID)
    throw new Error(
      'project.product.reviewGates.appId must not be GitHub Actions',
    );
  const { g5, g6 } = config.review.roles;
  for (const { endsAt } of Object.values(config.usage.accounts ?? {})) {
    const ms = Date.parse(endsAt);
    const canonical =
      endsAt.length === 20 ? endsAt.replace('Z', '.000Z') : endsAt;
    if (!Number.isFinite(ms) || new Date(ms).toISOString() !== canonical)
      throw new Error('project.usage.accounts contains an invalid endsAt');
  }
  const builderRoles = config.builderSeats.map((seat) => seat.role);
  // A seat's second session takes a role, row and key of its own.
  const seats = withSecondSeats(config.builderSeats);
  const capabilities = config.task.capabilities ?? [];
  assertDistinct(
    capabilities.map(({ name }) => name),
    'project.task.capabilities names',
  );
  assertDistinct(
    capabilities.map(({ label }) => label),
    'project.task.capabilities labels',
  );
  for (const { slots } of capabilities)
    if (slots.some((slot) => !builderRoles.includes(slot)))
      throw new Error(
        'project.task.capabilities contains an unknown builder slot',
      );
  const capacityRoles = new Set([
    config.task.desk,
    g5.label,
    g6.label,
    ...builderRoles,
  ]);
  for (const roles of Object.values(config.usage.reserved ?? {}))
    if (roles.some((role) => !capacityRoles.has(role)))
      throw new Error(
        'project.usage.reserved contains an unknown routing role',
      );
  const lowerCap = config.task.maxBuilderSessionsWithoutAccount;
  if (lowerCap && lowerCap.limit > config.task.maxBuilderSessions)
    throw new Error(
      'project.task.maxBuilderSessionsWithoutAccount.limit exceeds maxBuilderSessions',
    );
  assertDistinct(
    [
      'lead',
      'rm',
      'release-manager',
      'collector',
      'owner',
      'seed',
      ...(config.task.desk === 'lead' ? [] : [config.task.desk]),
      'g5',
      'g6',
      g5.label,
      g6.label,
      ...seats.map((seat) => seat.role),
    ],
    'project builder and gate roles',
  );
  assertDistinct(
    [
      'Lead',
      'Release manager',
      'G5 reviewer',
      'G6 security reviewer',
      ...seats.map((seat) => seat.row),
    ],
    'project roster rows',
  );
  assertDistinct(
    [
      'lead',
      'releaseManager',
      'qualityReviewer',
      'securityReviewer',
      ...seats.map((seat) => seat.key),
    ],
    'project roster keys',
  );
  assertDistinct(
    [
      ...config.ops.scheduled,
      ...config.ops.watchProbes,
      ...(config.ops.queueGate ? [config.ops.queueGate] : []),
    ].map((hook) => hook.id),
    'project.ops hook IDs',
  );
  modelRouteOrder(config);
  return config;
}

export function loadProjectSnapshot(
  checkout: string,
  candidate?: { branch: string; commit: string },
): { config: ProjectFile; commit: string } {
  let location = PROJECT_FILE + ' (' + checkout + ')';
  try {
    const loaded = candidate ?? defaultBranch(checkout);
    const { branch, commit } = loaded;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
      throw new Error('Expected a full commit SHA');
    const ref = 'ref' in loaded ? loaded.ref : commit;
    location = ref + ':' + PROJECT_FILE + ' (' + checkout + ')';
    const tree = checkoutGit(checkout, 'ls-tree', commit, '--', PROJECT_FILE);
    const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(tree)?.[1];
    if (!blob)
      throw new Error(
        tree
          ? 'Expected a regular YAML file'
          : 'Required configuration is missing',
      );
    let source: string;
    try {
      source = checkoutGit(checkout, 'cat-file', 'blob', blob);
    } catch {
      throw new Error('Cannot read configuration blob (maximum 256 KiB)');
    }

    let yaml: typeof import('yaml');
    try {
      yaml = require('yaml') as typeof import('yaml');
      validator();
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'MODULE_NOT_FOUND'
      )
        throw new Error(
          'Factory dependencies are unavailable. Run pnpm install --frozen-lockfile in the factory checkout.',
          { cause: error },
        );
      throw error;
    }
    const document = yaml.parseDocument(source, {
      schema: 'core',
      uniqueKeys: true,
    });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw new Error('Invalid YAML: ' + problem.code);
    let data: unknown;
    try {
      data = document.toJS({ maxAliasCount: 0 });
    } catch {
      throw new Error('Invalid YAML: aliases are unsupported');
    }
    const config = validateProjectConfig(data, branch);
    return { config, commit };
  } catch (error) {
    throw new Error(
      location +
        ': ' +
        (error instanceof Error ? error.message : 'Cannot load configuration'),
      { cause: error },
    );
  }
}

export function loadProjectFile(
  checkout: string,
  candidate?: { branch: string; commit: string },
): ProjectFile {
  return loadProjectSnapshot(checkout, candidate).config;
}

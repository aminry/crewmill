import { createRequire } from 'node:module';
import type { ErrorObject, ValidateFunction } from 'ajv';
import {
  checkoutGit,
  defaultBranch,
  refRecovery,
} from './project-bootstrap.ts';
import schema from './project.schema.json' with { type: 'json' };
import {
  KNOWN_ACCOUNTS,
  MODEL_ENTRIES,
  modelRouteOrder,
} from './model-routes.ts';
import { withSecondSeats } from './project-roles.ts';
import { validateReviewPolicy } from './review-policy.ts';
import { FACTORY_WATCH_KINDS } from './watch-routes.ts';
import {
  GITHUB_ACTIONS_APP_ID,
  factoryLandingQueue,
  productLandingQueue,
  withProjectDefaults,
  type ProjectFileInput,
} from './project-defaults.ts';
import type { ProjectFile } from './project-types.ts';

const PROJECT_FILE = '.factory/project.yml';
export { GITHUB_ACTIONS_APP_ID };

const require = createRequire(import.meta.url);
type Validator = ValidateFunction<ProjectFileInput>;
type Schema = { [keyword: string]: unknown };
let strictValidator: Validator | undefined;
let knownSchemas: ((pointer: string) => Validator) | undefined;

const KNOWN_ID = 'project-known-fields';

function ajv(strictTypes: boolean) {
  const { default: Ajv2020 } =
    require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
  // Every command compiles the schema once as it starts. Ajv's optimizing
  // passes about double that compile and only shorten the generated code,
  // which checks one small file per process.
  return new Ajv2020({
    ownProperties: true,
    strictTypes,
    code: { optimize: false },
  }).addFormat('regex', (source: string) => {
    try {
      new RegExp(source);
      return true;
    } catch {
      return false;
    }
  });
}

/** The schema as written, which rejects a field it does not know. */
function validator() {
  strictValidator ??= ajv(true).compile<ProjectFileInput>(schema);
  return strictValidator;
}

function withoutClosedObjects(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutClosedObjects);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) =>
      key === 'additionalProperties' && child === false
        ? []
        : [[key, withoutClosedObjects(child)]],
    ),
  );
}

/**
 * The schema with every `additionalProperties: false` taken out, which checks
 * only the fields it knows, at a JSON pointer into it ('' for the whole file).
 * strictTypes is off: a branch of anyOf or oneOf checked on its own has no
 * type of its parent, and the schema as written is checked with it on.
 */
function knownFields(pointer: string): Validator {
  if (!knownSchemas) {
    const known = ajv(false).addSchema({
      ...(withoutClosedObjects(schema) as Schema),
      $id: KNOWN_ID,
    });
    knownSchemas = (at) => {
      const found = known.getSchema<ProjectFileInput>(KNOWN_ID + '#' + at);
      if (!found) throw new Error('The project schema has no ' + at);
      return found;
    };
  }
  return knownSchemas(pointer);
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

/** The watch probe ids the factory runs by name, each with its own arguments. */
export const FACTORY_CALLED_PROBES: readonly string[] = [
  'actions',
  'deploys-and-health',
  'fleet-readiness',
  'hardware',
  'merge-freeze',
  'mergify-bypass',
  'mergify-queue',
  'push-and-nightly',
  'release-freeze',
];

function assertDistinct(values: string[], path: string) {
  if (new Set(values).size !== values.length)
    throw new Error(path + ' contains duplicate values');
}

/**
 * What a reader does with a field this app's schema does not know. A job
 * ignores it: it reads the project's default branch, which can carry a field
 * that a later factory version added before this installation runs that
 * version (issue 393). A check of the file itself rejects it.
 */
export type UnknownFields = 'ignore' | 'reject';

function jsonPointer(key: string) {
  return '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
}

function schemaAt(ref: string): { pointer: string; node: Schema } {
  if (!ref.startsWith('#/')) throw new Error('Unsupported schema reference');
  const pointer = ref.slice(1);
  let node: unknown = schema;
  for (const part of pointer.slice(1).split('/'))
    node = (node as Schema)[part.replaceAll('~1', '/').replaceAll('~0', '~')];
  return { pointer, node: node as Schema };
}

/**
 * Takes out of `data` each field that `node` (at `pointer` in the schema) does
 * not know, and adds the path of the object that held it to `dropped`. The
 * branches of anyOf and oneOf that `data` fits decide what is known there.
 */
function dropUnknownFields(
  data: unknown,
  node: Schema,
  pointer: string,
  path: string,
  dropped: Set<string>,
) {
  if (typeof node.$ref === 'string') {
    const target = schemaAt(node.$ref);
    dropUnknownFields(data, target.node, target.pointer, path, dropped);
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    const branches = node[keyword];
    if (!Array.isArray(branches)) continue;
    const fitting = branches.flatMap((branch: Schema, index) => {
      const at = `${pointer}/${keyword}/${index}`;
      return keyword === 'allOf' || knownFields(at)(data)
        ? [{ branch, at }]
        : [];
    });
    for (const { branch, at } of fitting)
      dropUnknownFields(data, branch, at, path, dropped);
  }
  if (Array.isArray(data)) {
    const items = node.items;
    if (items && typeof items === 'object')
      data.forEach((item, index) =>
        dropUnknownFields(
          item,
          items as Schema,
          pointer + '/items',
          `${path}[${index}]`,
          dropped,
        ),
      );
    return;
  }
  if (!data || typeof data !== 'object') return;
  const record = data as Record<string, unknown>;
  const properties = (node.properties ?? {}) as Record<string, Schema>;
  const rest = node.additionalProperties;
  for (const key of Object.keys(record)) {
    if (Object.hasOwn(properties, key))
      dropUnknownFields(
        record[key],
        properties[key]!,
        pointer + '/properties' + jsonPointer(key),
        path + '.' + key,
        dropped,
      );
    else if (rest === false) {
      delete record[key];
      dropped.add(path);
    } else if (rest && typeof rest === 'object')
      dropUnknownFields(
        record[key],
        rest as Schema,
        pointer + '/additionalProperties',
        path + '.' + key,
        dropped,
      );
  }
}

/**
 * Checks `data` against the schema. With unknown fields ignored, a file that
 * fails only for fields this app does not know loses those fields and passes;
 * a field it knows must still be valid. Returns the paths of the objects that
 * lost a field, without the field names (see schemaIssue).
 */
function schemaChecked(
  data: unknown,
  unknownFields: UnknownFields,
): { config: ProjectFileInput; ignored: string[] } {
  const strict = validator();
  if (strict(data)) return { config: data, ignored: [] };
  if (unknownFields === 'reject')
    throw new Error(schemaIssue(strict.errors![0]!));
  const known = knownFields('');
  if (!known(data)) throw new Error(schemaIssue(known.errors![0]!));
  const copy = structuredClone(data);
  const dropped = new Set<string>();
  dropUnknownFields(copy, schema as Schema, '', 'project', dropped);
  if (!strict(copy)) throw new Error(schemaIssue(strict.errors![0]!));
  return { config: copy, ignored: [...dropped].sort() };
}

/**
 * Checks a whole project file as `loadProjectSnapshot` does, unknown fields
 * rejected or ignored, and returns the paths of the objects that lost a field.
 */
export function checkProjectData(
  data: unknown,
  branch: string,
  unknownFields: UnknownFields,
): { config: ProjectFile; ignored: string[]; warnings: string[] } {
  const { config, ignored, warnings } = checkProjectConfig(
    data,
    branch,
    unknownFields,
  );
  return { config, ignored, warnings };
}

/** Checks a whole project file and rejects a field this app does not know. */
export function validateProjectConfig(
  data: unknown,
  branch: string,
): ProjectFile {
  return checkProjectConfig(data, branch, 'reject').config;
}

function checkProjectConfig(
  data: unknown,
  branch: string,
  unknownFields: UnknownFields,
): {
  config: ProjectFile;
  ignored: string[];
  deprecations: string[];
  warnings: string[];
} {
  const checked = schemaChecked(data, unknownFields);
  const { ignored } = checked;
  const hasProductQueue = checked.config.product.mergeQueue !== undefined;
  const hasFactoryQueue = checked.config.factory?.mergeQueue !== undefined;
  const legacyQueueBlocks = [
    ...(hasProductQueue ? ['product.mergeQueue'] : []),
    ...(hasFactoryQueue ? ['factory.mergeQueue'] : []),
  ];
  if (checked.config.landing !== undefined && legacyQueueBlocks.length)
    throw new Error(
      `project.landing.queue cannot be combined with deprecated ${legacyQueueBlocks.join(' and ')}; remove the old ${legacyQueueBlocks.length > 1 ? 'blocks' : 'block'}`,
    );
  const separateFactoryRepo =
    checked.config.factory !== undefined &&
    checked.config.factory.repo.toLowerCase() !==
      checked.config.product.repo.toLowerCase();
  const deprecations: string[] = [];
  if (checked.config.landing === undefined) {
    if (!legacyQueueBlocks.length) {
      deprecations.push(
        'omitting landing.queue keeps the legacy variable-gated Mergify default for the product repository for one release; declare landing.queue explicitly',
      );
    } else if (hasFactoryQueue && separateFactoryRepo) {
      if (hasProductQueue)
        deprecations.push(
          'product.mergeQueue is deprecated and will be removed in a future release; use landing.queue instead',
        );
      deprecations.push(
        'factory.mergeQueue is deprecated; landing.queue in this file applies only to product.repo, so configure the separate factory repository in its own project file',
      );
    } else {
      deprecations.push(
        `${legacyQueueBlocks.join(' and ')} ${legacyQueueBlocks.length > 1 ? 'are' : 'is'} deprecated and will be removed in a future release; use landing.queue instead`,
      );
    }
  }
  // What the file leaves out takes its default (project-defaults.ts); the
  // checks below see the settings the factory runs with.
  const config = withProjectDefaults(checked.config);
  // Settings the factory runs with but that a reader should know of.
  const warnings: string[] = [];
  if (config.mainHealth) {
    const { sources } = config.mainHealth;
    if (!sources?.push)
      warnings.push(
        'Main health reads no base branch pushes. Add mainHealth.sources.push.evidenceJob.',
      );
    if (!sources?.queue && productLandingQueue(config).engine !== 'none')
      warnings.push(
        'Main health reads no merge queue drafts. Add mainHealth.sources.queue.evidenceJob.',
      );
  }
  // A value derived from another (the checkout from the repository's name)
  // holds to its own field's pattern, as it would if the file stated it.
  if (!validator()(config))
    throw new Error(schemaIssue(validator().errors![0]!));
  for (const pattern of config.scratchSweep?.patterns ?? []) {
    const prefix = config.task.prefix + '-';
    if (
      !pattern.startsWith(prefix) ||
      pattern === prefix + '*' ||
      /^(review|contract|factory|crewmill|dash|checkout|validate|doctor|mergify|pr|main|sweep|bundle|release|branch|recycle)-/.test(
        pattern,
      )
    )
      throw new Error(
        'scratchSweep.patterns must use a project task prefix and a specific purpose outside factory names',
      );
  }
  if (config.product.base !== branch)
    throw new Error(
      'project.product.base must match the default branch ' + branch,
    );
  if (config.product.repo.split('/')[0] !== config.product.owner)
    throw new Error('project.product.repo must match project.product.owner');
  // pr-priority.ts counts a pull request's own train-priority, release-critical
  // and main-red labels (main-health.ts MAIN_RED_LABEL) as priority, so a queue
  // label equal to one would derive priority from its own write and never come
  // off (G6 on issue 505).
  const { queuePriority, trainPriority, releaseCritical } =
    config.product.labels;
  if (
    queuePriority !== undefined &&
    [trainPriority, releaseCritical, 'main-red'].includes(queuePriority)
  )
    throw new Error(
      'project.product.labels.queuePriority must differ from trainPriority, releaseCritical and main-red',
    );
  const checkRequest = config.checks?.request;
  if (checkRequest?.kind === 'label' && !checkRequest.label)
    throw new Error('project.checks.request needs a label for kind label');
  if (checkRequest?.kind === 'dispatch' && !checkRequest.workflow)
    throw new Error(
      'project.checks.request needs a workflow for kind dispatch',
    );
  // A dispatch run tests the branch head, not its merge with the base, and
  // the factory reads back only pull request runs (base-recheck.ts).
  if (checkRequest?.sourcePaths && checkRequest.kind !== 'label')
    throw new Error(
      'project.checks.request.sourcePaths needs kind label: a dispatch run does not test the merge with the base',
    );
  // What the schema cannot say of product.ci: a roll-up job, or a propagated
  // (job, step), named twice would drop one entry; a checkout template must
  // match one step name per pull request and head; the run's result job, its
  // paths job, its checkout step and its lane selector only work together; and
  // a lane every pick holds but no pick can hold would make every lane record
  // unreadable.
  const ci = config.product.ci;
  assertDistinct(
    (ci?.rollUps ?? []).map(({ job }) => job),
    'project.product.ci.rollUps jobs',
  );
  assertDistinct(
    (ci?.queuePropagation ?? []).map(({ job, step }) => `${job}\n${step}`),
    'project.product.ci.queuePropagation (job, step) pairs',
  );
  const template = ci?.equivalentCheckoutStep;
  if (
    template !== undefined &&
    (template.split('{pr}').length !== 2 ||
      template.split('{sha}').length !== 2)
  )
    throw new Error(
      'project.product.ci.equivalentCheckoutStep must hold {pr} once and {sha} once',
    );
  const together = [
    'resultJob',
    'pathsJob',
    'equivalentCheckoutStep',
    'laneSelector',
  ] as const;
  const set = together.filter((field) => ci?.[field] !== undefined);
  if (set.length > 0 && set.length < together.length)
    throw new Error(
      `project.product.ci sets ${set.join(', ')} without ${together.filter((field) => !set.includes(field)).join(', ')}; these four work only together`,
    );
  const stray = ci?.laneSelector?.always.find(
    (lane) => !ci.laneSelector!.lanes.includes(lane),
  );
  if (stray !== undefined)
    throw new Error(
      `project.product.ci.laneSelector.always holds ${stray}, which laneSelector.lanes does not`,
    );
  // The factory reads carried approvals from the review gates check, and any
  // branch's workflow can publish a GitHub Actions check of any name.
  if (config.product.reviewGates.appId === GITHUB_ACTIONS_APP_ID)
    throw new Error(
      'project.product.reviewGates.appId must not be GitHub Actions',
    );
  // The same for the factory's own review-gates check, which Mergify's queue
  // rules require from its app alone (review-gates-guard.ts).
  const gateApp = config.factory.gateCheck?.app;
  if (
    gateApp &&
    (gateApp.id === GITHUB_ACTIONS_APP_ID || gateApp.slug === 'github-actions')
  )
    throw new Error('project.factory.gateCheck.app must not be GitHub Actions');
  // Only Mergify's queue rules require the check, so with any other queue the
  // check would hold admissions and keep nothing out.
  if (
    config.factory.gateCheck &&
    factoryLandingQueue(config).engine !== 'mergify'
  )
    throw new Error(
      "project.factory.gateCheck needs Mergify as the factory repository's merge queue, whose queue rules require the check",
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
  const policy = config.usage.routingPolicy;
  const reviewedProviders = new Set(
    Object.values(MODEL_ENTRIES).map((entry) => entry.provider),
  );
  for (const name of policy?.builderFallbackOrder ?? []) {
    if (!KNOWN_ACCOUNTS.includes(name) && !reviewedProviders.has(name))
      throw new Error(
        'project.usage.routingPolicy.builderFallbackOrder contains an unknown account or provider',
      );
  }
  let floors = 0;
  for (const [provider, bounds] of Object.entries(
    policy?.outcomes?.providers ?? {},
  )) {
    if (!reviewedProviders.has(provider))
      throw new Error(
        'project.usage.routingPolicy.outcomes.providers contains an unknown provider',
      );
    if ((bounds.floorPct ?? 0) > (bounds.ceilingPct ?? 100))
      throw new Error(
        'project.usage.routingPolicy.outcomes floorPct exceeds ceilingPct',
      );
    floors += bounds.floorPct ?? 0;
  }
  if (floors > 100)
    throw new Error(
      'project.usage.routingPolicy.outcomes floors exceed 100 percent',
    );

  const reserved = Object.entries(policy?.reserved ?? {});
  if (
    [
      ...(policy?.preferred ?? []),
      ...(policy?.builderLastResort ?? []),
      ...reserved.map(([account]) => account),
    ].some((account) => !KNOWN_ACCOUNTS.includes(account))
  )
    throw new Error('project.usage.routingPolicy contains an unknown account');
  for (const [account, roles] of reserved) {
    if (roles.some((role) => !capacityRoles.has(role)))
      throw new Error(
        'project.usage.routingPolicy.reserved contains an unknown routing role',
      );
    if (account === 'codex' && roles.includes(g6.label))
      throw new Error(
        'project.usage.routingPolicy.reserved cannot assign G6 to Codex',
      );
  }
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
      ...(config.ops.testAreas ? [config.ops.testAreas] : []),
      ...(config.ops.fullRunReport ? [config.ops.fullRunReport] : []),
    ].map((hook) => hook.id),
    'project.ops hook IDs',
  );
  assertDistinct(
    config.ops.watchProbes.flatMap(({ alerts }) =>
      (alerts ?? []).map(({ kind }) => kind),
    ),
    'project.ops.watchProbes alert kinds',
  );
  // The factory runs these probes by name with arguments of their own; a
  // declared alert would run the same entrypoint again with the watch's.
  for (const probe of config.ops.watchProbes)
    if (probe.alerts && FACTORY_CALLED_PROBES.includes(probe.id))
      throw new Error(
        `project.ops.watchProbes ${probe.id} is run by the factory by name and cannot declare alerts`,
      );
  for (const [ruleIndex, rule] of (config.workKinds?.rules ?? []).entries()) {
    for (const [pathIndex, spec] of (rule.paths ?? []).entries()) {
      try {
        new RegExp(spec.source, spec.flags);
      } catch {
        throw new Error(
          `project.workKinds.rules[${ruleIndex}].paths[${pathIndex}] is not a valid regular expression`,
        );
      }
    }
  }
  validateReviewPolicy(config.review);
  for (const kind of Object.keys(config.watch?.routes ?? {}))
    if (!FACTORY_WATCH_KINDS.has(kind))
      throw new Error(
        'project.watch.routes contains an unknown factory watch kind',
      );
  modelRouteOrder(config);
  return { config, ignored, deprecations, warnings };
}

/**
 * The commits of the project files whose ignored fields this process or the
 * job that started it has reported, comma-separated (project-env.sh exports
 * it), so a job's tick reports them once and not in each command it runs. An
 * installation of several projects can read a few files that each have one.
 */
export const FIELDS_WARNED_ENV = 'FACTORY_PROJECT_FIELDS_WARNED';
/**
 * The commits of the project files whose deprecated fields this process has
 * reported, comma-separated, so repeated loads of one commit warn once.
 */
export const DEPRECATED_WARNED_ENV = 'FACTORY_PROJECT_DEPRECATED_WARNED';
const FIELDS_WARNED_LIMIT = 16;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The warned commits in an environment value, without anything else. */
export function fieldsWarned(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .filter((commit) => COMMIT.test(commit))
    .slice(-FIELDS_WARNED_LIMIT);
}

function warnIgnored(location: string, commit: string, ignored: string[]) {
  const warned = fieldsWarned(process.env[FIELDS_WARNED_ENV]);
  if (!ignored.length || warned.includes(commit)) return;
  process.env[FIELDS_WARNED_ENV] = [...warned, commit]
    .slice(-FIELDS_WARNED_LIMIT)
    .join(',');
  process.stderr.write(
    `${location}: warning: this factory version does not know a field in ${ignored.join(', ')} and ignores it until the installation runs a version that knows it\n`,
  );
}

function warnNotices(
  commit: string,
  deprecations: string[],
  warnings: string[],
) {
  const warned = fieldsWarned(process.env[DEPRECATED_WARNED_ENV]);
  if ((!deprecations.length && !warnings.length) || warned.includes(commit))
    return;
  process.env[DEPRECATED_WARNED_ENV] = [...warned, commit]
    .slice(-FIELDS_WARNED_LIMIT)
    .join(',');
  for (const line of deprecations)
    process.stderr.write(`deprecation: ${line}\n`);
  for (const line of warnings) process.stderr.write(`warning: ${line}\n`);
}

/**
 * The project file of `checkout` at `candidate`: a commit of its default
 * branch, or, when it is the branch's tip as `defaultBranch` gives it (with
 * its `ref`), that tip. Without one it reads the default branch's tip.
 */
export function loadProjectSnapshot(
  checkout: string,
  candidate?: { branch: string; commit: string; ref?: string },
  {
    unknownFields = 'ignore',
    warnDeprecations = false,
  }: { unknownFields?: UnknownFields; warnDeprecations?: boolean } = {},
): {
  config: ProjectFile;
  commit: string;
  deprecations: string[];
  warnings: string[];
} {
  let location = PROJECT_FILE + ' (' + checkout + ')';
  let recovery = '';
  try {
    const loaded = candidate ?? defaultBranch(checkout);
    const { branch, commit, ref } = loaded;
    if (!COMMIT.test(commit)) throw new Error('Expected a full commit SHA');
    location = (ref ?? commit) + ':' + PROJECT_FILE + ' (' + checkout + ')';
    // A tip of the default branch can be wrong only through its ref.
    if (ref !== undefined)
      recovery = ` Check with crewmill doctor. ${refRecovery}`;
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
    const { config, ignored, deprecations, warnings } = checkProjectConfig(
      data,
      branch,
      unknownFields,
    );
    warnIgnored(location, commit, ignored);
    if (warnDeprecations) warnNotices(commit, deprecations, warnings);
    return { config, commit, deprecations, warnings };
  } catch (error) {
    throw new Error(
      location +
        ': ' +
        (error instanceof Error ? error.message : 'Cannot load configuration') +
        recovery,
      { cause: error },
    );
  }
}

export function loadProjectFile(
  checkout: string,
  candidate?: { branch: string; commit: string },
  options?: { unknownFields?: UnknownFields; warnDeprecations?: boolean },
): ProjectFile {
  return loadProjectSnapshot(checkout, candidate, options).config;
}

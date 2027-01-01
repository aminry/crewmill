// Per-path review policy evaluation (owner decision 2026-12-19, issue 413).
// Kept free of project.ts imports so schema validation, operating settings,
// project.ts, review-gates-owed.ts and factory-merge.ts share one rule set.
import { posix } from 'node:path';
import type { ProjectFile, ReviewPolicy } from './project-types.ts';

export type ReviewGate = keyof ProjectFile['review']['roles'];

const GATE_ORDER: readonly ReviewGate[] = ['g5', 'g6'];

/**
 * GitHub's compare API caps changed files at 300. When a product PR reaches
 * this limit, Review gates cannot rule out G6, so the factory fails closed too.
 */
export const REVIEW_GATE_FILE_LIMIT = 300;
export const PROJECT_CONFIG_PATH = '.factory/project.yml';
const GUARDED_PATH_CHUNK = 100;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The effective review policy: the configured `review.policy` when present, or
 * today's behaviour when absent (`review.exempt` as a class with `[g5]`,
 * `default: [g5, g6]`, `maxRounds: null`).
 */
export function effectiveReviewPolicy(
  review: ProjectFile['review'],
): ReviewPolicy {
  if (review.policy) return review.policy;
  return {
    maxRounds: null,
    default: ['g5', 'g6'],
    classes: [
      {
        name: 'exempt',
        paths: review.exempt,
        gates: ['g5'],
      },
    ],
  };
}

/**
 * Validate `review.policy` semantics against `review.roles`:
 * - every class name is distinct;
 * - every gate name in `default` and every class is a `review.roles` key;
 * - `default` is the strictest set (includes every gate any class names);
 * - every path regular expression compiles.
 */
export function validateReviewPolicy(review: ProjectFile['review']): void {
  const policy = review.policy;
  if (!policy) return;
  if (
    policy.needsG6Delta !== undefined &&
    typeof policy.needsG6Delta !== 'boolean'
  )
    throw new Error('project.review.policy.needsG6Delta must be a boolean');
  for (const path of policy.carryPaths ?? []) {
    const folded = path.toLowerCase();
    if (
      path.split('/').some((part) => !part || part === '.' || part === '..') ||
      /[\\*?]/.test(path) ||
      path.includes('\uFFFD') ||
      [...path].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      folded === PROJECT_CONFIG_PATH ||
      folded === '.github/workflows' ||
      folded.startsWith('.github/workflows/') ||
      review.scriptReadMarkdown.some((name) => name.toLowerCase() === folded)
    )
      throw new Error(
        'project.review.policy.carryPaths contains a protected or invalid path',
      );
  }
  const knownGates = new Set(Object.keys(review.roles));
  const seenNames = new Set<string>();
  for (const gate of policy.default) {
    if (!knownGates.has(gate))
      throw new Error('project.review.policy.default contains an unknown gate');
  }
  const defaultSet = new Set(policy.default);
  for (const gate of Object.keys(policy.delta ?? {}))
    if (!knownGates.has(gate))
      throw new Error('project.review.policy.delta names an unknown gate');
  for (const gate of Object.keys(policy.guardedDelta ?? {}))
    if (!knownGates.has(gate))
      throw new Error(
        'project.review.policy.guardedDelta names an unknown gate',
      );
  for (const gate of policy.defaultRisk ?? [])
    if (!knownGates.has(gate))
      throw new Error(
        'project.review.policy.defaultRisk contains an unknown gate',
      );
  for (const [index, pattern] of (policy.declarationPaths ?? []).entries())
    if (!declarationPattern(pattern))
      throw new Error(
        `project.review.policy.declarationPaths[${index}] must be a relative glob that does not match every path`,
      );
  for (const [classIndex, cls] of policy.classes.entries()) {
    if (seenNames.has(cls.name))
      throw new Error(
        'project.review.policy.classes names contains duplicate values',
      );
    seenNames.add(cls.name);
    for (const gate of cls.gates) {
      if (!knownGates.has(gate))
        throw new Error(
          `project.review.policy.classes[${classIndex}].gates contains an unknown gate`,
        );
      if (!defaultSet.has(gate))
        throw new Error(
          `project.review.policy.default must include every gate used by class ${cls.name}`,
        );
    }
    for (const gate of cls.risk ?? [])
      if (!knownGates.has(gate))
        throw new Error(
          `project.review.policy.classes[${classIndex}].risk contains an unknown gate`,
        );
    for (const [pathIndex, spec] of cls.paths.entries()) {
      try {
        new RegExp(spec.source, spec.flags);
      } catch {
        throw new Error(
          `project.review.policy.classes[${classIndex}].paths[${pathIndex}] is not a valid regular expression`,
        );
      }
    }
  }
}

/**
 * A declaration path pattern: a relative glob of plain path parts with `*`
 * and `?`, no `.` or `..` part, and not one that matches every path (every
 * part only wildcards), which would exempt every added limit line.
 */
function declarationPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 240)
    return false;
  const parts = pattern.split('/');
  return (
    parts.every(
      (part) =>
        part !== '.' && part !== '..' && /^[A-Za-z0-9_.@*?-]+$/.test(part),
    ) && !parts.every((part) => /^[?*.]+$/.test(part))
  );
}

export interface CompiledReviewPolicy {
  readonly policy: ReviewPolicy;
  /** Whether `review.policy` was explicitly set in config or operating settings. */
  readonly hasExplicitPolicy: boolean;
  /**
   * Whether the product's `guarded-paths` hook acts as a G6 floor under an
   * explicit `review.policy` (always `false` when no explicit policy is set).
   */
  readonly guardedPathsFloor: boolean;
  /** Stable fingerprint covering `review.policy` and `review.scriptReadMarkdown` for cache invalidation. */
  readonly fingerprint: string;
  /** Whether a path sits on the floor no class or config shortcut can lower. */
  isFloorPath(path: string): boolean;
  /** Gates required for a single changed path. */
  gatesForPath(path: string): readonly ReviewGate[];
  /** Union of gates required across all changed paths; fails closed to `default` when incomplete/empty. */
  gatesForPaths(paths: readonly string[], incomplete?: boolean): ReviewGate[];
  /**
   * Path predicate for `Reviewer.needed`, or `undefined` when every path
   * requires this gate (including all classes and `default`).
   */
  gateNeeded(gate: ReviewGate): ((path: string) => boolean) | undefined;
  /** Whether this gate is part of `policy.default` (used when a file list is incomplete). */
  gateInDefault(gate: ReviewGate): boolean;
  /**
   * Maximum consecutive CHANGES rounds allowed before needing the lead's
   * `--extra-round`, or `null` for no limit. When `review.policy` is absent,
   * keeps legacy one-review mode (G5 capped at 2, G6 uncapped).
   */
  maxRoundsFor(gate: ReviewGate): number | null;
  /**
   * Whether a review this gate is asked for after it approved an earlier head
   * covers only the change since that head (`review.policy.delta`, on unless
   * the policy turns it off for the gate).
   */
  deltaReviews(gate: ReviewGate): boolean;
  readonly needsG6Delta: boolean;
  guardedDelta(gate: ReviewGate): boolean;
  /**
   * Why a change to this path needs a full review from this gate rather than a
   * delta review, or undefined when it does not: a floor path, a path of a
   * class whose `risk` names the gate, or a path no class matches when
   * `defaultRisk` names it.
   */
  riskFor(gate: ReviewGate, path: string): string | undefined;
  /**
   * Whether a path holds per-change declarations (`declarationPaths`), which
   * the review tier's limit rule judges by the lines it removes. No path does
   * without the setting.
   */
  isDeclarationPath(path: string): boolean;
}

function orderedGates(gates: Iterable<string>): ReviewGate[] {
  const set = new Set(gates);
  return GATE_ORDER.filter((gate) => set.has(gate));
}

export function withGuardedFloor(
  gates: readonly ReviewGate[],
  guarded: boolean,
): ReviewGate[] {
  if (!guarded || gates.includes('g6')) return [...gates];
  return GATE_ORDER.filter((gate) => gate === 'g6' || gates.includes(gate));
}

/**
 * Evaluate the product's `guarded-paths` hook in bounded chunks, failing closed
 * (`true`) on any hook error so G6 stays owed. Passes `head` only when the
 * entire file list is a single path so `.factory/project.yml`'s single-file
 * `guarded-config` shortcut never triggers on a multi-file PR.
 */
export function checkGuardedPathsFailClosed(
  paths: readonly string[],
  head: string | undefined,
  checkGuarded: (files: string[], head?: string) => boolean,
): boolean {
  if (paths.length === 0) return false;
  try {
    if (paths.length <= GUARDED_PATH_CHUNK)
      return (
        checkGuarded([...paths], paths.length === 1 ? head : undefined) !==
        false
      );
    for (let i = 0; i < paths.length; i += GUARDED_PATH_CHUNK) {
      if (
        checkGuarded(paths.slice(i, i + GUARDED_PATH_CHUNK), undefined) !==
        false
      )
        return true;
    }
    return false;
  } catch {
    return true;
  }
}

export interface ProductPolicyProofs {
  /**
   * Optional exact-blob proof for a single-file `.factory/project.yml` edit
   * against the default base branch: returns `false` only when the product
   * proves G6 is not needed. Absent, non-`false`, or throwing checks fail
   * closed (`true`).
   */
  checkGuardedConfig?: (head?: string) => boolean;
  /**
   * Whether the pull request is confirmed to target the product's default base
   * branch. Omitted or `false` fails closed so `guarded-config` never compares
   * against the wrong base.
   */
  defaultBase?: boolean;
}

/**
 * Whether a single-file `.factory/project.yml` change at `head` is proven safe
 * from G6 by the product's optional `guarded-config` exact-blob comparison.
 */
export function safeProjectConfigEdit(
  policy: CompiledReviewPolicy,
  paths: readonly string[],
  incomplete: boolean,
  head: string | undefined,
  proofs?: ProductPolicyProofs,
): boolean {
  if (
    incomplete ||
    paths.length !== 1 ||
    paths[0] !== PROJECT_CONFIG_PATH ||
    policy.isFloorPath(PROJECT_CONFIG_PATH) ||
    !head ||
    !FULL_SHA.test(head) ||
    proofs?.defaultBase !== true ||
    !proofs?.checkGuardedConfig
  )
    return false;
  try {
    return proofs.checkGuardedConfig(head) === false;
  } catch {
    return false;
  }
}

/**
 * Gates required for a product pull request's changed paths under an explicit
 * `review.policy`, honouring the product's optional `guarded-config` proof for
 * single-file `.factory/project.yml` edits and unioning G6 whenever
 * `guardedPathsFloor` is enabled and the file list is incomplete/empty or the
 * product's `guarded-paths` hook guards a path or errors.
 */
export function productPolicyGates(
  policy: CompiledReviewPolicy,
  paths: readonly string[],
  incomplete: boolean,
  head: string | undefined,
  checkGuarded: (files: string[], head?: string) => boolean,
  proofs?: ProductPolicyProofs,
): ReviewGate[] {
  const gates = policy.gatesForPaths(paths, incomplete);
  // Single-file `.factory/project.yml` edits that the product's exact-blob
  // `guarded-config` hook proves do not need G6 drop G6 and require G5 when
  // `g5` is part of the policy's default gates.
  if (
    gates.includes('g6') &&
    safeProjectConfigEdit(policy, paths, incomplete, head, proofs)
  )
    return policy.gateInDefault('g5') ? ['g5'] : [];
  if (!policy.guardedPathsFloor || gates.includes('g6')) return gates;
  if (incomplete || paths.length === 0) return withGuardedFloor(gates, true);
  return withGuardedFloor(
    gates,
    checkGuardedPathsFailClosed(
      paths,
      proofs?.defaultBase === true ? head : undefined,
      checkGuarded,
    ),
  );
}

export function compiledReviewPolicy(
  review: ProjectFile['review'],
): CompiledReviewPolicy {
  validateReviewPolicy(review);
  const hasExplicitPolicy = review.policy !== undefined;
  const guardedPathsFloor =
    hasExplicitPolicy && review.policy?.guardedPathsFloor === true;
  const policy = effectiveReviewPolicy(review);
  const defaultGates = orderedGates(policy.default);
  const scriptReadMarkdown = new Set(review.scriptReadMarkdown);
  const fingerprint = JSON.stringify({
    policy: hasExplicitPolicy ? { ...policy, guardedPathsFloor } : null,
    scriptReadMarkdown: [...review.scriptReadMarkdown],
  });
  const classes = policy.classes.map((cls, classIndex) => ({
    name: cls.name,
    paths: cls.paths.map((spec, pathIndex) => {
      try {
        return new RegExp(spec.source, spec.flags);
      } catch {
        throw new Error(
          `project.review.policy.classes[${classIndex}].paths[${pathIndex}] is not a valid regular expression`,
        );
      }
    }),
    gates: orderedGates(cls.gates),
    risk: new Set(cls.risk ?? []),
  }));
  const defaultRisk = new Set(policy.defaultRisk ?? []);

  const isFloorPath = (path: string): boolean =>
    path.split('/').includes('..') || scriptReadMarkdown.has(path);

  const gatesForPath = (path: string): readonly ReviewGate[] => {
    // Floor no class can lower: traversal segments and script-read Markdown
    // always require the strictest set (`default`).
    if (isFloorPath(path)) return defaultGates;
    for (const cls of classes) {
      if (cls.paths.some((re) => re.test(path))) return cls.gates;
    }
    return defaultGates;
  };

  const gatesForPaths = (
    paths: readonly string[],
    incomplete = false,
  ): ReviewGate[] => {
    if (incomplete || paths.length === 0) return [...defaultGates];
    const union = new Set<ReviewGate>();
    for (const path of paths) {
      for (const gate of gatesForPath(path)) union.add(gate);
    }
    return orderedGates(union);
  };

  const gateInDefault = (gate: ReviewGate): boolean =>
    defaultGates.includes(gate);

  const gateNeeded = (
    gate: ReviewGate,
  ): ((path: string) => boolean) | undefined => {
    if (
      defaultGates.includes(gate) &&
      classes.every((cls) => cls.gates.includes(gate))
    )
      return undefined;
    return (path: string) => gatesForPath(path).includes(gate);
  };

  const maxRoundsFor = (gate: ReviewGate): number | null => {
    if (hasExplicitPolicy) return policy.maxRounds;
    return gate === 'g5' ? 2 : null;
  };

  const deltaReviews = (gate: ReviewGate): boolean =>
    policy.delta?.[gate] !== false;

  const riskFor = (gate: ReviewGate, path: string): string | undefined => {
    if (path.split('/').includes('..')) return `${path} has a .. segment`;
    if (scriptReadMarkdown.has(path)) return `${path} is script-read Markdown`;
    for (const cls of classes)
      if (cls.paths.some((re) => re.test(path)))
        return cls.risk.has(gate)
          ? `${path} is in the ${cls.name} class, a risk tier for ${gate.toUpperCase()}`
          : undefined;
    return defaultRisk.has(gate)
      ? `${path} matches no class, and unmatched paths are a risk tier for ${gate.toUpperCase()}`
      : undefined;
  };

  const declarationPaths = hasExplicitPolicy
    ? [...(policy.declarationPaths ?? [])]
    : [];
  const isDeclarationPath = (path: string): boolean =>
    !path.split('/').includes('..') &&
    declarationPaths.some((pattern) => posix.matchesGlob(path, pattern));

  return {
    policy,
    hasExplicitPolicy,
    guardedPathsFloor,
    fingerprint,
    isFloorPath,
    gatesForPath,
    gatesForPaths,
    gateNeeded,
    gateInDefault,
    maxRoundsFor,
    deltaReviews,
    needsG6Delta: policy.needsG6Delta === true,
    guardedDelta: (gate) => policy.guardedDelta?.[gate] === true,
    riskFor,
    isDeclarationPath,
  };
}

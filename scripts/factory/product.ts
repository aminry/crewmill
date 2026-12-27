// Resolve the checkout and private program data for the configured project.
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { PRODUCT, rosterRoleFor, type Role } from './project.ts';
export { rosterRoleFor };
import { rosterPath } from './seat-state.ts';

import { checkoutGit, PRODUCT_DIR } from './project-bootstrap.ts';
export { PRODUCT_DIR, productDirectory } from './project-bootstrap.ts';
export const productPath = (...parts: string[]) => join(PRODUCT_DIR, ...parts);

export type { Role } from './project.ts';
/** Every role the table lists; the lead is always there. */
export type Roster = Partial<Record<Role, string>> & { lead: string };

const AGENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The Role, Agent ID and Model cells of the roster table's rows, from the first table in the section. */
function rosterRows(markdown: string): [string, string, string][] {
  const heading = /^## Roster\b.*$/m.exec(markdown);
  if (!heading) return [];
  const rest = markdown.slice(heading.index + heading[0].length);
  const body = rest.slice(0, /^## /m.exec(rest)?.index ?? rest.length);
  const section = /^((?:\|.*(?:\n|$))+)/m.exec(body);
  if (!section) return [];
  return section[1]
    .trim()
    .split('\n')
    .slice(2)
    .map((row) => {
      const [label = '', id = '', model = ''] = row
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      return [label, id, model];
    });
}

/**
 * Read the active roles and the issue each builder session is on (the
 * `(task #N)` roster.ts writes after its model), failing closed on a malformed
 * or duplicate active row. One parse, so an ID and its task always come from
 * the same row of the same read.
 */
export function parseRosterWithTasks(
  markdown: string,
): { roster: Roster; tasks: Partial<Record<Role, string>> } | null {
  const found: Partial<Roster> = {};
  const tasks: Partial<Record<Role, string>> = {};
  for (const [label, id, model] of rosterRows(markdown)) {
    const role = rosterRoleFor(label);
    if (!role) continue;
    if (found[role] !== undefined || !AGENT_ID.test(id)) return null;
    found[role] = id;
    const task = /\(task #([1-9]\d{0,9})\)\s*$/.exec(model)?.[1];
    if (task) tasks[role] = task;
  }
  return found.lead ? { roster: { ...found, lead: found.lead }, tasks } : null;
}

/** Read the active roles, failing closed on a malformed or duplicate active row. */
export function parseRoster(markdown: string): Roster | null {
  return parseRosterWithTasks(markdown)?.roster ?? null;
}

/** Where the builder worktrees live after the factory product checkout is isolated. */
export function productWorktreeRepository(checkout = PRODUCT_DIR) {
  let root: string;
  try {
    root = checkoutGit(
      checkout,
      'config',
      '--local',
      '--get',
      'crewmill.programRoot',
    ).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return checkout;
    throw new Error(`Could not read crewmill.programRoot in ${checkout}`, {
      cause: error,
    });
  }
  if (!isAbsolute(root))
    throw new Error(`Expected an absolute crewmill.programRoot in ${checkout}`);
  return root;
}

/** Resolve the product's program data independently of the private roster. */
export function programDirectory(
  env: NodeJS.ProcessEnv = process.env,
  checkout = PRODUCT_DIR,
  programDir = PRODUCT.programDir,
) {
  if (env.FACTORY_PROGRAM_DIR) return resolve(env.FACTORY_PROGRAM_DIR);
  try {
    const common = checkoutGit(
      productWorktreeRepository(checkout),
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ).trim();
    return join(dirname(common), programDir);
  } catch {
    return null;
  }
}

/** The current roster with each builder's task, from one read of the file, or null when it cannot be read or parsed. */
export function readRosterWithTasks(path?: string) {
  try {
    return parseRosterWithTasks(readFileSync(path ?? rosterPath(), 'utf8'));
  } catch {
    return null;
  }
}

/** The current roster, or null when the private file cannot be read or parsed. */
export function readRoster(path?: string): Roster | null {
  try {
    return parseRoster(readFileSync(path ?? rosterPath(), 'utf8'));
  } catch {
    return null;
  }
}

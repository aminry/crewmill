// The roster in factory home, generated from the live team listing and the
// previous assignments. Gate and lead assignments are explicit operator decisions.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isBuilderRole, seatOf } from './builders.ts';
import {
  parseRoster,
  rosterRoleFor,
  type Role,
  type Roster,
} from './product.ts';
import {
  GATE_ROLES,
  KEY,
  PROJECT,
  REVIEW_ROLES,
  ROLE_LABEL,
  ROW,
} from './project.ts';
export { GATE_ROLES, KEY, ROW };
import { rosterPath, stoppedSeats, writePrivate } from './seat-state.ts';
import { labelledTask } from './task-runner.ts';
import { REVIEW_LABEL, reviewsEnabled } from './review-request.ts';

export interface PaseoAgent {
  id: string;
  name: string;
  provider: string;
  status: string;
  labels?: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROVIDER = /^[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;

export const BEGIN = '<!-- roster:begin -->';
export const END = '<!-- roster:end -->';
const TABLE = [
  '| Role or slot | Current agent ID | Model |',
  '| --- | --- | --- |',
];

/** `claude/claude-opus-5-5` as the brief writes it: "Claude Opus 5.5". */
export function modelText(provider: string): string {
  const [vendor, model = ''] = provider.split('/');
  const name = vendor.charAt(0).toUpperCase() + vendor.slice(1);
  const match = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model);
  if (match)
    return `${name} ${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}.${match[3]}`;
  return model ? `${name} ${model}` : name;
}

export interface Built {
  rows: string[];
  problems: string[];
  warnings: string[];
}

/**
 * The table's rows. `lead` is the existing Lead row, kept verbatim.
 *
 * A session Paseo closed is idle, not gone: it resumes on the next prompt, and
 * the train bot's notifier needs its row (the lead, 2026-12-01). `paseo ls`
 * leaves archived sessions out, so every listed session of a role is a
 * candidate. The rule, in this order:
 *   1. the brief's current agent is kept, whatever its status;
 *   2. else the one awake session (running, idle or error); two awake sessions
 *      are a problem (a wrong label could re-point a review request);
 *   3. else the newest closed one: `paseo ls` lists each status newest first
 *      (its `created` field is relative text, so the order is the signal; it is
 *      not newest-first across statuses, so awake is chosen before age).
 * An empty builder slot has a display row that the routing parser skips.
 */
export function buildRoster(
  agents: PaseoAgent[],
  lead: string,
  current: Record<string, string | undefined> | null = null,
  omitted: ReadonlySet<string> = new Set(),
): Built {
  const leadId = /^\| Lead \| ([0-9a-f-]+) \|/.exec(lead)?.[1];
  const liveLead = agents.find((agent) => agent.id === leadId);
  const rows = [
    liveLead && PROVIDER.test(liveLead.provider)
      ? `| Lead | ${liveLead.id} | ${modelText(liveLead.provider)} |`
      : lead,
  ];
  const problems: string[] = [];
  const warnings: string[] = [];
  const team = agents.filter(
    (agent) =>
      agent.labels?.team === PROJECT.team && !agent.labels?.[REVIEW_LABEL],
  );
  const awake = (agent: PaseoAgent) => agent.status !== 'closed';
  // A session with a label outside the roster gets no row and a warning: it is
  // no reason to leave the whole table stale (lead, 2026-12-04). The lead's own
  // session carries role=lead since 2026-12-02: its row is the one fixed Lead
  // row, so it is skipped without a word.
  const unknown = team.filter(
    (agent) =>
      awake(agent) &&
      agent.labels?.role !== 'lead' &&
      !Object.hasOwn(ROW, agent.labels?.role ?? ''),
  );
  for (const agent of unknown)
    warnings.push(
      `agent ${agent.id.slice(0, 8)} has role label "${agent.labels?.role ?? ''}", which is not a roster role: ignored`,
    );
  for (const [label, title] of Object.entries(ROW)) {
    if (omitted.has(label)) continue;
    let found = team.filter((agent) => agent.labels?.role === label);
    if (found.length > 1) {
      // A retired session revives on any message (RM 4, 2026-12-01), so another
      // awake session never displaces the brief's current one: it is kept, and
      // the others are named for archiving.
      const kept = found.find((agent) => agent.id === current?.[KEY[label]]);
      if (kept) {
        const others = found.filter((agent) => agent !== kept && awake(agent));
        if (others.length)
          warnings.push(
            `role ${label} also has other live sessions (${others
              .map((agent) => agent.id.slice(0, 8))
              .join(
                ', ',
              )}): the brief's current agent is kept; archive the others`,
          );
        found = [kept];
      } else if (found.filter(awake).length > 1) {
        const many = found.filter(awake);
        problems.push(
          `role ${label} has ${many.length} live agents (${many.map((agent) => agent.id.slice(0, 8)).join(', ')}), none of them the brief's current one: archive the retired ones (an agent in error status counts as live)`,
        );
        continue;
      } else {
        found = [found.find(awake) ?? found[0]];
      }
    }
    if (!found.length) {
      // A seat shows one empty slot: a second session has a row while it runs.
      if (isBuilderRole(label)) {
        if (seatOf(label) === label)
          rows.push(`| ${title} (task slot) | - | - |`);
      } else warnings.push(`role ${label} has no live agent: no row`);
      continue;
    }
    const [agent] = found;
    // Cells have a fixed shape: nothing Paseo says can add a column or a row.
    if (!UUID.test(agent.id) || !PROVIDER.test(agent.provider)) {
      problems.push(
        `agent ${agent.id.slice(0, 8)} has an ID or model that is not a plain UUID and vendor/model name`,
      );
      continue;
    }
    const number =
      label === 'release-manager'
        ? / (\d+) \(/.exec(agent.name)?.[1]
        : undefined;
    const issue = isBuilderRole(label) ? labelledTask(agent) : null;
    rows.push(
      `| ${title}${number ? ` (RM ${number})` : ''} | ${agent.id} | ${modelText(agent.provider)}${issue ? ` (task #${issue})` : ''} |`,
    );
  }
  return { rows, problems, warnings };
}

/** The brief with only the marked block replaced, or why it cannot be. */
export function rewrite(
  brief: string,
  rows: string[],
): string | { problem: string } {
  const start = brief.indexOf(BEGIN);
  const end = brief.indexOf(END);
  if (start < 0 || end < start)
    return {
      problem: `roster has no ${BEGIN} ... ${END} block`,
    };
  const block = [...TABLE, ...rows].join('\n');
  return `${brief.slice(0, start + BEGIN.length)}\n${block}\n${brief.slice(end)}`;
}

/** The Lead row of the table now in the brief. */
export function leadRow(brief: string): string | undefined {
  return brief.split('\n').find((line) => /^\| Lead \|/.test(line));
}

/** Normalize the legacy table to the private generated format before first use. */
export function seedRoster(legacy: string) {
  const parsed = parseRoster(legacy);
  if (!parsed) throw new Error('the legacy roster is invalid');
  const rows = legacy.split('\n').filter((line) => {
    const [label, id, model] = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    const role = rosterRoleFor(label ?? '');
    return (
      role &&
      id &&
      parsed[role] === id &&
      model &&
      /^[A-Za-z0-9 ._/-]+$/.test(model)
    );
  });
  const text = rewrite(
    `# Factory roster\n\n## Roster\n${BEGIN}\n${END}\n`,
    rows,
  );
  if (
    typeof text !== 'string' ||
    JSON.stringify(parseRoster(text)) !== JSON.stringify(parsed)
  )
    throw new Error('could not preserve the legacy roster assignments');
  return text;
}

/** Exact lead or reviewer assignment after checking the current Paseo listing. */
export function assignRoster(
  root: string,
  role: Role,
  id: string,
  agents: PaseoAgent[],
  /**
   * The session teams a Lead may belong to: this project's, and with several
   * projects in one installation the other projects', because one desk is the
   * Lead of them all.
   */
  leadTeams: string[] = [PROJECT.team],
) {
  const label = ROLE_LABEL[role];
  const title =
    role === 'lead'
      ? 'Lead'
      : label && Object.hasOwn(GATE_ROLES, label) && role !== 'releaseManager'
        ? ROW[label]
        : undefined;
  if (!title) throw new Error('seat assign is for the lead, G5 and G6');
  const session = agents.find(
    (agent) =>
      agent.id === id &&
      agent.status !== 'closed' &&
      agent.labels !== undefined &&
      (role === 'lead'
        ? [PROJECT.team, ...leadTeams].includes(agent.labels.team ?? '')
        : agent.labels.team === PROJECT.team) &&
      (label
        ? agent.labels.role === label
        : [undefined, 'lead'].includes(agent.labels.role)),
  );
  if (!session || !UUID.test(id) || !PROVIDER.test(session.provider))
    throw new Error(
      'the selected Paseo session is not live under that team role',
    );
  const path = rosterPath(root);
  let text: string;
  let fresh = false;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // A project that has no roster yet (one just onboarded) gets one with its Lead.
    if (role !== 'lead' || (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
    text = `# Factory roster\n\n## Roster\n${BEGIN}\n${END}\n`;
    fresh = true;
  }
  if (!fresh && !parseRoster(text))
    throw new Error('the factory roster is invalid');
  const rows = text
    .slice(text.indexOf(BEGIN) + BEGIN.length, text.indexOf(END))
    .trim()
    .split('\n')
    .slice(2)
    .filter((row) => !row.startsWith(`| ${title} |`));
  rows.push(`| ${title} | ${id} | ${modelText(session.provider)} |`);
  const next = rewrite(text, rows);
  if (typeof next !== 'string' || !parseRoster(next))
    throw new Error('could not update the factory roster');
  writePrivate(path, next);
}

function printRoster(
  root: string,
  rows: string[],
  out: (line: string) => void,
) {
  for (const row of [...TABLE, ...rows]) out(row);
  for (const [role, decision] of stoppedSeats(root)) {
    const label = ROLE_LABEL[role];
    out(
      `${label ? ROW[label] : role}: stopped at ${decision.at} (${decision.reason})`,
    );
  }
}

const REFUSAL_FILE = 'roster-refused-since';
const WATCH_TICK_MINUTES = 2;

function refusalSince(root: string): number {
  try {
    return Date.parse(readFileSync(join(root, REFUSAL_FILE), 'utf8').trim());
  } catch {
    return NaN;
  }
}

export function rosterRefusalLines(root: string, now: Date): string[] {
  const age = (now.getTime() - refusalSince(root)) / 60_000;
  return age > WATCH_TICK_MINUTES
    ? [`ACTION roster-refused roster:factory stale ${Math.floor(age)}`]
    : [];
}

interface RosterOptions {
  write: boolean;
  path: string;
  observed?: Partial<Roster>;
  now?: Date;
}

export function run(
  agents: PaseoAgent[],
  options: RosterOptions,
  out: (line: string) => void,
): number {
  const result = rebuild(agents, options, out);
  if (options.write) {
    const root = dirname(options.path);
    const refused = Number.isFinite(refusalSince(root));
    // Keep the first refusal across retries. Only a successful write clears it.
    if (result !== 0 && !refused)
      writePrivate(
        join(root, REFUSAL_FILE),
        (options.now ?? new Date()).toISOString() + '\n',
      );
    else if (result === 0 && refused)
      writePrivate(join(root, REFUSAL_FILE), '');
  }
  return result;
}

function rebuild(
  agents: PaseoAgent[],
  options: RosterOptions,
  out: (line: string) => void,
): number {
  const { path } = options;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    out(
      'crewmill roster could not be read; initialize it with crewmill seat import',
    );
    return 1;
  }
  const lead = leadRow(text);
  const current = parseRoster(text);
  if (!lead || !current) {
    out('the factory roster is invalid');
    return 1;
  }
  const root = dirname(path);
  const stopped = reviewsEnabled({ root }) ? stoppedSeats(root) : new Map();
  const omitted = new Set<string>(
    Object.values(REVIEW_ROLES)
      .filter(({ role }) => stopped.has(role))
      .map(({ label }) => label),
  );
  const built = buildRoster(
    agents,
    lead,
    { ...options.observed, ...current },
    omitted,
  );
  for (const warning of built.warnings) out(`warning: ${warning}`);
  if (built.problems.length) {
    for (const problem of built.problems) out(`REFUSED: ${problem}`);
    return 1;
  }
  const proposed = parseRoster(
    ['## Roster', ...TABLE, ...built.rows].join('\n'),
  );
  // A gate role with no live agent counts as a move too.
  const moved = Object.entries(GATE_ROLES).filter(
    ([label, key]) => !omitted.has(label) && proposed?.[key] !== current[key],
  );
  if (moved.length) {
    if (options.write)
      writePrivate(
        join(root, 'roster.generated.md'),
        [...TABLE, ...built.rows].join('\n') + '\n',
      );
    else printRoster(root, built.rows, out);
    out(
      `REFUSED: ${moved.map(([label]) => label).join(', ')} would change its assigned session; use crewmill seat assign.`,
    );
    return 1;
  }
  const next = rewrite(text, built.rows);
  if (typeof next !== 'string') {
    out(`REFUSED: ${next.problem}`);
    if (!options.write) printRoster(root, built.rows, out);
    return 1;
  }
  if (next === text) {
    out('the roster is current');
    if (!options.write) printRoster(root, built.rows, out);
    return 0;
  }
  if (!options.write) {
    out('the roster would change (run with --write):');
    printRoster(root, built.rows, out);
    return 0;
  }
  writePrivate(path, next);
  out(`crewmill roster rewritten (${built.rows.length} rows)`);
  return 0;
}

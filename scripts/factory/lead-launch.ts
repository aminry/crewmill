// `crewmill seat launch lead --model <route>`: start a project's first lead
// session through the agent runtime and seat it on the roster, which replaces
// starting a session by hand and running `crewmill seat assign lead`. The
// `lead` setup step plans this command (setup/steps/lead.ts).
//
// The session starts as the recycle job's desk restart starts one: a local
// workspace on the product checkout in the team's Paseo project, an entry of
// the reviewed route table for the desk role, and the team and role labels.
// A lead the roster already names, while its session is listed, is kept; a
// live session that already runs as the lead is never started beside.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { sharedRoot, type Paths } from './log.ts';
import { paseoProjectIdAt } from './local-settings.ts';
import {
  MODEL_ENTRIES,
  modelRouteOrder,
  type ModelRoute,
} from './model-routes.ts';
import { programDirectory, readRoster } from './product.ts';
import { PRODUCT, PROJECT_CONFIG, TASK_PROJECT } from './project.ts';
import { assignRoster, type PaseoAgent } from './roster.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import type { RuntimeSession } from './runtime/runtime.ts';
import type { Runner } from './runner.ts';
import { defaultScratchRoot, ensureScratchRoot } from './scratch.ts';
import { rosterLockPath, rosterPath } from './seat-state.ts';
import { hasParent } from './session-caps.ts';
import { projectScope } from './session-listing.ts';

const SESSION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLACEHOLDER_PROJECT = /^prj_0+$/;
/** How often, and how far apart, the listing is read for the new session. */
const LISTING_TRIES = 5;
const LISTING_PAUSE_MS = 2_000;

/** The desk role's reviewed routes, in the project's order. */
export function leadRoutes(): ModelRoute[] {
  return modelRouteOrder(PROJECT_CONFIG)[TASK_PROJECT.desk] ?? [];
}

/** Whether a listed session is this project's lead by its labels (roster.ts takes the same). */
export function leadLabelled(session: RuntimeSession | PaseoAgent): boolean {
  const labels = session.labels;
  return (
    labels?.team === TASK_PROJECT.team &&
    (labels.role === undefined || labels.role === TASK_PROJECT.desk) &&
    !hasParent(labels)
  );
}

/**
 * The sessions that already run as this project's lead without being seated:
 * live, labelled as the lead and not the one the roster names.
 */
export function unseatedLeads(
  sessions: readonly RuntimeSession[],
  seated: string | undefined,
): RuntimeSession[] {
  return sessions.filter(
    (one) =>
      SESSION.test(one.id) &&
      one.id !== seated &&
      one.status !== 'closed' &&
      leadLabelled(one),
  );
}

/** The first prompt of a project's first lead session. */
export function firstLeadPrompt(program: string) {
  return [
    `You are the ${TASK_PROJECT.name} owner’s desk (the lead), the first lead session of this installation.`,
    `Read ${TASK_PROJECT.rules} and ${TASK_PROJECT.areas} from your checkout, and for factory operations see ${TASK_PROJECT.factoryNotes}.`,
    `Keep your handover at ${program}/handover/lead.md: its current section holds the current state and ends with a ## History line, so a fresh session continues from it. Create it now.`,
    'Run crewmill roster for the current seats and crewmill status for the factory, then tell the owner you are ready and how to give you the first work (crewmill setup --only first-work prints the issue template).',
  ].join('\n');
}

export interface LaunchDeps {
  paths: Paths;
  env: NodeJS.ProcessEnv;
  run: Runner;
  out: (line: string) => void;
  runtime?: AgentRuntime;
  /** The product checkout the lead works in; defaults to the program's. */
  checkout?: string;
  /** Waits between listing reads; tests pass a no-op. */
  pause?: (ms: number) => void;
}

const sleep = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function productCheckout(env: NodeJS.ProcessEnv) {
  const program = programDirectory(env);
  return program ? join(program, PRODUCT.checkoutFromProgram) : undefined;
}

/** Start and seat the project's first lead on a route of the desk's table: the exit status. */
export function launchLead(deps: LaunchDeps, route: string): number {
  const { out } = deps;
  const routes = leadRoutes();
  if (!(routes as string[]).includes(route)) {
    out(
      `crewmill seat launch: the lead starts on one of its reviewed routes: ${routes.join(', ')}`,
    );
    return 2;
  }
  const entry = MODEL_ENTRIES[route as ModelRoute];
  const root = deps.paths.root;
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths, deps.env),
    env: deps.env,
  });
  const listing = () =>
    runtime.list({ lateStarts: projectScope() }) as RuntimeSession[];
  return withLock(rosterLockPath(root), () => {
    const seated = readRoster(rosterPath(root))?.lead;
    const sessions = listing();
    if (
      seated &&
      sessions.some((one) => one.id === seated && leadLabelled(one))
    ) {
      out(`kept: the roster's lead ${seated} is listed`);
      return 0;
    }
    const running = unseatedLeads(sessions, seated);
    if (running.length) {
      out(
        `REFUSED: ${running.map((one) => one.id).join(', ')} already runs as the lead: seat it with crewmill seat assign lead <session>, or archive it`,
      );
      return 1;
    }
    const checkout = deps.checkout ?? productCheckout(deps.env);
    if (!checkout) {
      out('REFUSED: the product checkout could not be found');
      return 1;
    }
    const project =
      PRODUCT.paseoProjectId || paseoProjectIdAt(runtime.projects(), checkout);
    if (!project || PLACEHOLDER_PROJECT.test(project)) {
      out(
        `REFUSED: no one Paseo project has ${checkout} as its folder, and no product.paseoProjectId is set: add the checkout as a Paseo project first`,
      );
      return 1;
    }
    const made = ensureScratchRoot(
      deps.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
      { uid: process.getuid!(), home: homedir() },
    );
    if ('refused' in made)
      out(`the lead starts without a scratch root: ${made.refused}`);
    const role = TASK_PROJECT.desk;
    const workspace = runtime.workspace.create({
      isolation: 'local',
      path: checkout,
      project,
      title: `${TASK_PROJECT.prefix.toUpperCase()} ${role}`,
    });
    const started = runtime.start({
      role,
      entry,
      workspace: workspace.id!,
      title: `${TASK_PROJECT.name} lead`,
      labels: { team: TASK_PROJECT.team, role, phase: '2' },
      env: {
        FACTORY_AGENT_ROLE: role,
        ...('root' in made ? { FACTORY_SCRATCH: made.root } : {}),
        ...(deps.env.FACTORY_PROJECT_ID
          ? { FACTORY_PROJECT_ID: deps.env.FACTORY_PROJECT_ID }
          : {}),
      },
      prompt: firstLeadPrompt(root),
    });
    out(
      `started lead ${started.id} on ${entry.provider}/${entry.model} in ${workspace.id}`,
    );
    for (let attempt = 0; attempt < LISTING_TRIES; attempt++) {
      if (attempt) (deps.pause ?? sleep)(LISTING_PAUSE_MS);
      const agents = listing() as PaseoAgent[];
      if (!agents.some((one) => one.id === started.id)) continue;
      assignRoster(root, 'lead', started.id, agents);
      out(`assigned lead in the private factory roster`);
      return 0;
    }
    out(
      `REFUSED: ${started.id} is not listed yet: once it is, run crewmill seat assign lead ${started.id}`,
    );
    return 1;
  });
}

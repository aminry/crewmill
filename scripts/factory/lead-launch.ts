import { commitEnvironment } from './commit-identity.ts';
import { sessionSpec } from './session-scratch.ts';
// `crewmill seat launch lead --model <route>`: start a project's first lead
// session through the agent runtime and seat it on the roster, which replaces
// starting a session by hand and running `crewmill seat assign lead`. The
// `lead` setup step plans this command (setup/steps/lead.ts).
//
// The session starts as the recycle job's desk restart starts one: a local
// workspace on the product checkout (in the team's Paseo project on Paseo; a
// standalone workspace is its folder alone), an entry of
// the reviewed route table for the desk role, and the team and role labels.
// A lead the roster already names, while its session is listed, is kept; a
// live session that already runs as the lead is never started beside.
//
// Paseo can give up on a start and make the session minutes later, so a
// launch records itself (`lead-launch.json`) before the runtime's start, and
// no new launch starts within the grace recycle gives a late start
// (LATE_START_GRACE_MS): the late session is then seated, not doubled. Once
// the grace has ended, the next launch archives the workspace of the earlier
// one when no listed session runs in it.
import { readFileSync, rmSync } from 'node:fs';
import { liveModels, liveEntry } from './setup/lead-models.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { accountExclusion } from './capacity.ts';
import { withLock } from './lock.ts';
import { sharedRoot, type Paths } from './log.ts';
import { paseoProjectIdAt } from './local-settings.ts';
import {
  accountOf,
  MODEL_ENTRIES,
  modelRouteOrder,
  type ModelRoute,
} from './model-routes.ts';
import { programDirectory, readRoster } from './product.ts';
import {
  COMMIT_IDENTITY,
  PRODUCT,
  PROJECT_CONFIG,
  withRoleReminders,
  TASK_PROJECT,
} from './project.ts';
import { assignRoster, type PaseoAgent } from './roster.ts';
import {
  runtimeFor,
  WORKSPACE_ID,
  type AgentRuntime,
} from './runtime/index.ts';
import type { RuntimeSession } from './runtime/runtime.ts';
import type { Runner } from './runner.ts';
import { sharedScratchRoot, ensureScratchRoot } from './scratch.ts';
import {
  readSeatState,
  rosterLockPath,
  rosterPath,
  writePrivate,
} from './seat-state.ts';
import { hasParent } from './session-caps.ts';
import { projectScope } from './session-listing.ts';

const SESSION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PLACEHOLDER_PROJECT = /^prj_0+$/;
/** How often, and how far apart, the listing is read for the new session. */
const LISTING_TRIES = 5;
const LISTING_PAUSE_MS = 2_000;
/** recycle.ts's LATE_START_GRACE_MS: how long a launch may still start late. */
export const LEAD_LAUNCH_GRACE_MS = 10 * 60_000;
export const LEAD_LAUNCH_FILE = 'lead-launch.json';

/** A lead launch that ran: its session may start late until `at` plus the grace. */
export interface LeadLaunch {
  at: string;
  workspace: string;
  /** The session the runtime's start named, when it named one. */
  session?: string;
}

const launchPath = (root: string) => join(root, LEAD_LAUNCH_FILE);

/** The last lead launch, or null; an unreadable or malformed record reads as none. */
export function readLeadLaunch(root: string): LeadLaunch | null {
  let body: Partial<LeadLaunch> | null;
  try {
    body = JSON.parse(readFileSync(launchPath(root), 'utf8')) as typeof body;
  } catch {
    return null;
  }
  return typeof body?.at === 'string' &&
    Number.isFinite(Date.parse(body.at)) &&
    typeof body.workspace === 'string' &&
    WORKSPACE_ID.test(body.workspace) &&
    (body.session === undefined ||
      (typeof body.session === 'string' && SESSION.test(body.session)))
    ? {
        at: body.at,
        workspace: body.workspace,
        ...(body.session ? { session: body.session } : {}),
      }
    : null;
}

/** The launch still within its grace at `now`, and when the grace ends. */
export function pendingLeadLaunch(root: string, now: Date) {
  const launch = readLeadLaunch(root);
  if (!launch) return null;
  const until = Date.parse(launch.at) + LEAD_LAUNCH_GRACE_MS;
  return now.getTime() < until
    ? { ...launch, until: new Date(until).toISOString() }
    : null;
}

const forgetLeadLaunch = (root: string) =>
  rmSync(launchPath(root), { force: true });

/**
 * Forget a launch whose grace has ended, archiving its workspace first when
 * no listed session runs in it: its start never came, and a new launch opens
 * a workspace of its own.
 */
function retireLeadLaunch(
  root: string,
  runtime: AgentRuntime,
  sessions: readonly RuntimeSession[],
  out: (line: string) => void,
) {
  const stale = readLeadLaunch(root);
  if (!stale) return;
  if (!sessions.some((one) => one.workspaceId === stale.workspace))
    try {
      runtime.workspace.archive(stale.workspace);
      out(
        `archived the workspace ${stale.workspace} of the lead launch at ${stale.at}: no session started in it`,
      );
    } catch (error) {
      out(
        `the workspace ${stale.workspace} of the lead launch at ${stale.at} was not archived (${firstLine(error)}): archive it by hand`,
      );
    }
  forgetLeadLaunch(root);
}

/** The lead's role label: the project's desk. */
export const leadRole = () => TASK_PROJECT.desk;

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
    `Read ${TASK_PROJECT.rules} and ${TASK_PROJECT.areas} from your checkout, and for factory operations see ${TASK_PROJECT.factoryNotes}. To set a repository up under the factory for the owner, follow ${TASK_PROJECT.setupNote}.`,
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
  now?: () => Date;
  /** The product checkout the lead works in; defaults to the program's, and null is none found. */
  checkout?: string | null;
  /** The Paseo project; defaults to `product.paseoProjectId`. */
  paseoProjectId?: string;
  /** Waits between listing reads; tests pass a no-op. */
  pause?: (ms: number) => void;
  /** Why the lead may not start on an account; defaults to the usage policy's `accountExclusion`. */
  exclusion?: (account: string, role: string, now: Date) => string | null;
}

const sleep = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function productCheckout(env: NodeJS.ProcessEnv) {
  const program = programDirectory(env);
  return program ? join(program, PRODUCT.checkoutFromProgram) : null;
}

const firstLine = (error: unknown) =>
  ((error as Error).message ?? String(error)).split('\n')[0]!.slice(0, 200);

/** Start and seat the project's first lead on a route of the desk's table: the exit status. */
export function launchLead(
  deps: LaunchDeps,
  route: string,
  setupModel = false,
): number {
  const { out } = deps;
  const routes = leadRoutes();
  if (!setupModel && !(routes as string[]).includes(route)) {
    out(
      `crewmill seat launch: the lead starts on one of its reviewed routes: ${routes.join(', ')}`,
    );
    return 2;
  }
  const entry = setupModel
    ? liveEntry(route)
    : MODEL_ENTRIES[route as ModelRoute];
  const root = deps.paths.root;
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths, deps.env),
    env: deps.env,
  });
  if (setupModel) {
    try {
      if (!liveModels(runtime.kind, deps.run, deps.env).has(route)) {
        out('REFUSED: the runtime no longer lists this lead model');
        return 2;
      }
    } catch {
      out('REFUSED: the runtime model catalog could not be checked');
      return 2;
    }
  }
  const listing = () =>
    runtime.list({ lateStarts: projectScope() }) as RuntimeSession[];
  const now = deps.now ?? (() => new Date());
  return withLock(rosterLockPath(root), () => {
    const seated = readRoster(rosterPath(root))?.lead;
    const sessions = listing();
    if (
      seated &&
      sessions.some((one) => one.id === seated && leadLabelled(one))
    ) {
      forgetLeadLaunch(root);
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
    const pending = pendingLeadLaunch(root, now());
    if (pending) {
      out(
        `REFUSED: the lead launch at ${pending.at} (workspace ${pending.workspace}${pending.session ? `, session ${pending.session}` : ''}) may still start late: no new launch before ${pending.until}; once it is listed, crewmill setup --only lead seats it`,
      );
      return 1;
    }
    try {
      if (!readSeatState(root)) {
        out(
          'REFUSED: the private seat state is missing: run crewmill seat init first',
        );
        return 1;
      }
    } catch (error) {
      out(`REFUSED: the private seat state is unreadable: ${firstLine(error)}`);
      return 1;
    }
    const excluded = (deps.exclusion ?? accountExclusion)(
      accountOf(entry.provider, entry.model),
      TASK_PROJECT.desk,
      now(),
    );
    if (excluded) {
      out(
        `REFUSED: the ${route} route's account is not for the lead: ${excluded}`,
      );
      return 1;
    }
    const checkout =
      deps.checkout === undefined ? productCheckout(deps.env) : deps.checkout;
    if (!checkout) {
      out('REFUSED: the product checkout could not be found');
      return 1;
    }
    // A Paseo workspace opens in a Paseo project; a standalone one is its folder alone.
    let project: string | undefined;
    if (runtime.kind === 'paseo') {
      const configured = deps.paseoProjectId ?? PRODUCT.paseoProjectId;
      project = configured || paseoProjectIdAt(runtime.projects(), checkout);
      if (!project || PLACEHOLDER_PROJECT.test(project)) {
        out(
          `REFUSED: no one Paseo project has ${checkout} as its folder, and no product.paseoProjectId is set: add the checkout as a Paseo project first`,
        );
        return 1;
      }
    }
    const made = ensureScratchRoot(
      sharedScratchRoot(deps.env.FACTORY_SCRATCH),
      { uid: process.getuid!(), home: homedir() },
    );
    if ('refused' in made)
      out(`the lead starts without a scratch root: ${made.refused}`);
    // No launch is within its grace (above): an earlier one is retired.
    retireLeadLaunch(root, runtime, sessions, out);
    const role = TASK_PROJECT.desk;
    let workspace: string;
    try {
      workspace = runtime.workspace.create({
        isolation: 'local',
        path: checkout,
        ...(project ? { project } : {}),
        title: `${TASK_PROJECT.prefix.toUpperCase()} ${role}`,
      }).id!;
    } catch (error) {
      out(`FAILED: the lead's workspace did not open: ${firstLine(error)}`);
      return 1;
    }
    // Recorded before the start, so a start that fails, times out or stops
    // this process still holds off a second launch while it may start late.
    const record = (launch: LeadLaunch) =>
      writePrivate(launchPath(root), `${JSON.stringify(launch)}\n`);
    const at = now().toISOString();
    record({ at, workspace });
    const retry = new Date(Date.parse(at) + LEAD_LAUNCH_GRACE_MS).toISOString();
    let started: string | undefined;
    try {
      started = runtime.start(
        sessionSpec(
          {
            role,
            entry,
            workspace,
            title: `${TASK_PROJECT.name} lead`,
            labels: {
              team: TASK_PROJECT.team,
              role,
              launchPath: setupModel ? 'setup' : 'reviewed',
              phase: '2',
            },
            env: {
              ...commitEnvironment(COMMIT_IDENTITY),
              FACTORY_AGENT_ROLE: role,
              ...('root' in made ? { FACTORY_SCRATCH: made.root } : {}),
              ...(deps.env.FACTORY_PROJECT_ID
                ? { FACTORY_PROJECT_ID: deps.env.FACTORY_PROJECT_ID }
                : {}),
            },
            prompt: withRoleReminders(
              firstLeadPrompt(root),
              role,
              new Date(at),
            ),
            // The owner talks to the lead: its turns never wait behind the others'.
            interactive: true,
          },
          undefined,
          out,
        ),
      ).id;
    } catch (error) {
      out(
        `FAILED: the lead's start in workspace ${workspace} was not confirmed (${firstLine(error)}): it may still start late, so no new launch before ${retry}; once it is listed, crewmill setup --only lead seats it`,
      );
      return 1;
    }
    if (!started) {
      out(
        `FAILED: the lead's start in workspace ${workspace} was not confirmed (the runtime named no session): it may still start late, so no new launch before ${retry}; once it is listed, crewmill setup --only lead seats it`,
      );
      return 1;
    }
    record({ at, workspace, session: started });
    out(
      `started lead ${started} on ${entry.provider}/${entry.model} in ${workspace}`,
    );
    const later = `once it is listed, run crewmill seat assign lead ${started}`;
    for (let attempt = 0; attempt < LISTING_TRIES; attempt++) {
      if (attempt) (deps.pause ?? sleep)(LISTING_PAUSE_MS);
      let agents: PaseoAgent[];
      try {
        agents = listing() as PaseoAgent[];
      } catch (error) {
        out(
          `REFUSED: the sessions could not be read (${firstLine(error)}): ${later}`,
        );
        return 1;
      }
      if (!agents.some((one) => one.id === started)) continue;
      assignRoster(root, 'lead', started, agents);
      forgetLeadLaunch(root);
      out(`assigned lead in the private factory roster`);
      return 0;
    }
    out(`REFUSED: ${started} is not listed yet: ${later}`);
    return 1;
  });
}

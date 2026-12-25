// The `lead` setup step (docs/plans/easy-setup-and-runtimes.md, "The steps",
// step 11): detect the seated lead and the private seat state, ask the lead's
// route when none is seated, and replace the manual session start,
// `crewmill seat assign lead` and `crewmill seat init` with planned factory
// commands. A lead the roster names while its session is listed is kept, and
// a live session that already runs as the lead is seated instead of starting
// another beside it.
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { RuntimeSession } from '../../runtime/runtime.ts';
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

const DEFAULT_FACTORY_CLI = fileURLToPath(
  new URL('../../factory.ts', import.meta.url),
);

export interface LeadRoute {
  /** The route's name in the reviewed table: `opus`, `antigravity-opus`. */
  route: string;
  /** `provider/model`. */
  entry: string;
  account: string;
  /** Why the lead may not use the route's account (`reserved for ...`), or null. */
  excluded: string | null;
  /** Whether the runtime has the route's account and the lead may use it. */
  available: boolean;
}

export interface LeadSession {
  id: string;
  provider: string | null;
  status: string;
}

export interface LeadFacts {
  /** Why the project's settings could not be read, or null. */
  projectError: string | null;
  root: string | null;
  seatState: 'present' | 'missing' | 'invalid' | null;
  seatStateError: string | null;
  /** The session the roster names as the lead. */
  rosterLead: string | null;
  /** Whether that session is listed with the project's lead labels. */
  seated: boolean;
  listingError: string | null;
  /** Live sessions labelled as the lead that the roster does not name. */
  unseated: LeadSession[];
  /** The desk role's reviewed routes; empty when not needed. */
  routes: LeadRoute[];
  /** Why the runtime's accounts could not be read, or null. */
  accountsError: string | null;
  /** A launch that may still start late, and when its grace ends. */
  pendingLaunch: {
    at: string;
    workspace: string;
    session?: string;
    until: string;
  } | null;
}

export interface LeadStepOptions {
  factoryCli?: string;
  userHome?: string;
  /** Why the lead may not start on an account; defaults to the usage policy's `accountExclusion`. */
  exclusion?: (account: string, role: string, now: Date) => string | null;
}

const short = (id: string) => id.slice(0, 8);

const sessionText = (one: LeadSession) =>
  `${one.id} (${one.provider ?? 'unknown provider'}, ${one.status})`;

async function detectLead(
  context: SetupContext,
  options: LeadStepOptions,
): Promise<Detected<LeadFacts>> {
  const facts: LeadFacts = {
    projectError: null,
    root: null,
    seatState: null,
    seatStateError: null,
    rosterLead: null,
    seated: false,
    listingError: null,
    unseated: [],
    routes: [],
    accountsError: null,
    pendingLaunch: null,
  };
  // These read the project's settings, which may refuse to load.
  let modules;
  try {
    modules = {
      log: await import('../../log.ts'),
      product: await import('../../product.ts'),
      seats: await import('../../seat-state.ts'),
      launch: await import('../../lead-launch.ts'),
      routes: await import('../../model-routes.ts'),
      capacity: await import('../../capacity.ts'),
      runtime: await import('../../runtime/index.ts'),
      probes: await import('../probes.ts'),
    };
  } catch (error) {
    facts.projectError = (error as Error).message;
    return {
      facts,
      lines: [`project: unknown (${facts.projectError})`],
    };
  }
  const { log, product, seats, launch, routes, capacity, runtime, probes } =
    modules;
  const root = log.factoryPaths(context.env).root;
  facts.root = root;
  const lines = [`project home: ${root}`];

  try {
    facts.seatState = seats.readSeatState(root) ? 'present' : 'missing';
  } catch (error) {
    facts.seatState = 'invalid';
    facts.seatStateError = (error as Error).message;
  }
  lines.push(
    facts.seatState === 'present'
      ? 'seat state: initialized'
      : facts.seatState === 'missing'
        ? 'seat state: not initialized'
        : `seat state: unreadable (${facts.seatStateError})`,
  );

  facts.rosterLead = product.readRoster(seats.rosterPath(root))?.lead ?? null;
  let sessions: RuntimeSession[] = [];
  try {
    sessions = runtime
      .createRuntime({ run: context.run, root: context.home, env: context.env })
      .list({ global: true });
  } catch (error) {
    facts.listingError = (error as Error).message;
  }
  const lead = sessions.find((one) => one.id === facts.rosterLead);
  facts.seated = Boolean(lead && launch.leadLabelled(lead));
  facts.unseated = facts.listingError
    ? []
    : launch
        .unseatedLeads(sessions, facts.rosterLead ?? undefined)
        .map((one) => ({
          id: one.id,
          provider: one.provider ?? null,
          status: one.status,
        }));
  if (facts.listingError)
    lines.push(`sessions: unreadable (${facts.listingError})`);
  if (facts.seated)
    lines.push(
      `lead: ${facts.rosterLead} is seated (${lead!.provider ?? 'unknown provider'}, ${lead!.status})`,
    );
  else if (facts.rosterLead && !facts.listingError)
    lines.push(
      `lead: the roster names ${facts.rosterLead}, which is not listed under this project's lead labels`,
    );
  else if (!facts.listingError) lines.push('lead: none seated');
  for (const one of facts.unseated)
    lines.push(`unseated lead session: ${sessionText(one)}`);

  // A launch that may still start late holds off another (lead-launch.ts).
  if (!facts.seated && !facts.listingError && facts.unseated.length === 0) {
    facts.pendingLaunch = launch.pendingLeadLaunch(root, new Date());
    if (facts.pendingLaunch)
      lines.push(
        `lead launch: started at ${facts.pendingLaunch.at} in ${facts.pendingLaunch.workspace}${facts.pendingLaunch.session ? ` as ${facts.pendingLaunch.session}` : ''}, not listed yet; it may still start late until ${facts.pendingLaunch.until}`,
      );
  }
  // A route is asked only when a session has to start.
  if (
    !facts.seated &&
    !facts.listingError &&
    facts.unseated.length === 0 &&
    !facts.pendingLaunch
  ) {
    let accounts: string[] = [];
    try {
      const probe = probes.probeRuntimes(
        context.run,
        context.env,
        options.userHome ?? context.env.HOME ?? homedir(),
      );
      accounts = probes.paseoAccountsFor(probe.paseo.providers);
    } catch (error) {
      facts.accountsError = (error as Error).message;
    }
    facts.routes = launch.leadRoutes().map((route) => {
      const entry = routes.MODEL_ENTRIES[route];
      const account = routes.accountOf(entry.provider, entry.model);
      const excluded = (options.exclusion ?? capacity.accountExclusion)(
        account,
        launch.leadRole(),
        new Date(),
      );
      return {
        route,
        entry: `${entry.provider}/${entry.model}`,
        account,
        excluded,
        available: accounts.includes(account) && !excluded,
      };
    });
    lines.push(
      `lead routes: ${
        facts.routes
          .map(
            (one) =>
              `${one.route} (${one.entry}${one.excluded ? `, ${one.excluded}` : one.available ? '' : ', no account'})`,
          )
          .join(', ') || 'none'
      }`,
    );
    if (facts.accountsError)
      lines.push(`provider accounts: unreadable (${facts.accountsError})`);
  }
  return { facts, lines };
}

/** The route a new lead starts on: the accounts step's lead account first. */
function suggestedRoute(routes: readonly LeadRoute[], answers: Answers) {
  const account = answers['providers.lead'];
  return (routes.find((one) => one.account === account) ?? routes[0])?.route;
}

function seatChange(
  cli: string,
  summary: string,
  args: string[],
  detail?: string[],
): Change {
  return {
    kind: 'command',
    summary,
    command: process.execPath,
    args: [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      cli,
      'seat',
      ...args,
    ],
    ...(detail ? { detail } : {}),
  };
}

export function createLeadStep(
  options: LeadStepOptions = {},
): SetupStep<LeadFacts> {
  const cli = options.factoryCli ?? DEFAULT_FACTORY_CLI;
  return {
    id: 'lead',
    title: 'the lead session, its roster seat and the private seat state',
    approval: 'starts a paid lead session and seats it',

    detect: (context) => detectLead(context, options),

    questions({ facts }, answers): Question[] {
      if (facts.projectError || facts.listingError || facts.seated) return [];
      if (facts.unseated.length > 1)
        return [
          {
            id: 'lead.session',
            prompt:
              'Several sessions run as the lead: which one should be seated?',
            kind: 'choice',
            options: facts.unseated.map((one) => ({
              value: one.id,
              label: sessionText(one),
            })),
            suggestion: facts.unseated[0]!.id,
            reason: 'archive the others once one is seated',
          },
        ];
      if (facts.unseated.length === 1) return [];
      const available = facts.routes.filter((one) => one.available);
      if (available.length === 0) return [];
      return [
        {
          id: 'lead.model',
          prompt: 'Which route should the lead session start on?',
          kind: 'choice',
          options: available.map((one) => ({
            value: one.route,
            label: `${one.route}: ${one.entry}`,
          })),
          suggestion: suggestedRoute(available, answers)!,
          reason:
            typeof answers['providers.lead'] === 'string' &&
            available.some((one) => one.account === answers['providers.lead'])
              ? 'the account the accounts step chose for the lead'
              : 'the first of the lead’s reviewed routes the runtime has an account for',
        },
      ];
    },

    plan({ facts }, answers): Change[] {
      if (facts.projectError) return [];
      const changes: Change[] = [];
      if (facts.seatState === 'missing')
        changes.push(
          seatChange(
            cli,
            'initialize the private seat state',
            ['init'],
            [
              `creates ${facts.root}/seat-state.json and ${facts.root}/handover/`,
            ],
          ),
        );
      if (facts.seated || facts.listingError) return changes;
      const session =
        facts.unseated.length === 1
          ? facts.unseated[0]!.id
          : facts.unseated.find((one) => one.id === answers['lead.session'])
              ?.id;
      if (session) {
        changes.push(
          seatChange(
            cli,
            `seat the running lead session ${short(session)}`,
            ['assign', 'lead', session],
            [`writes the Lead row of ${facts.root}/roster.md`],
          ),
        );
        return changes;
      }
      if (facts.unseated.length) return changes;
      const route = facts.routes.find(
        (one) => one.available && one.route === answers['lead.model'],
      );
      if (route)
        changes.push(
          seatChange(
            cli,
            `start the lead session on ${route.entry} and seat it`,
            ['launch', 'lead', '--model', route.route],
            [
              'starts a paid session through the runtime, in a local workspace on the product checkout',
              `labels: team and role=lead; writes the Lead row of ${facts.root}/roster.md`,
            ],
          ),
        );
      return changes;
    },

    apply: performAll,

    async verify(context): Promise<Check[]> {
      const { facts } = await detectLead(context, options);
      if (facts.projectError)
        return [
          {
            name: 'lead',
            ok: false,
            lines: [`project: unknown (${facts.projectError})`],
            fix: 'set up the project file first, then run crewmill setup --only lead',
          },
        ];
      const seatState: Check = {
        name: 'seat state',
        ok: facts.seatState === 'present',
        lines: [
          facts.seatState === 'present'
            ? 'seat state: initialized'
            : facts.seatState === 'missing'
              ? 'seat state: not initialized'
              : `seat state: unreadable (${facts.seatStateError})`,
        ],
        ...(facts.seatState === 'present'
          ? {}
          : {
              fix:
                facts.seatState === 'missing'
                  ? 'run crewmill setup --only lead (or crewmill seat init)'
                  : `restore ${facts.root}/seat-state.json from a backup`,
            }),
      };
      const available = facts.routes.filter((one) => one.available);
      const fix = facts.listingError
        ? 'start the agent runtime (paseo start) and run crewmill setup --only lead'
        : facts.unseated.length
          ? `seat one with crewmill setup --only lead (or crewmill seat assign lead <session>)`
          : facts.pendingLaunch
            ? `wait for the lead launch in ${facts.pendingLaunch.workspace} to be listed, or until ${facts.pendingLaunch.until}, then run crewmill setup --only lead`
            : !facts.seated && available.length === 0
              ? `enable a provider for one of the lead's routes (${facts.routes.map((one) => one.entry).join(', ')}) and run crewmill setup --only lead`
              : 'run crewmill setup --only lead';
      const lead: Check = {
        name: 'lead',
        ok: facts.seated,
        lines: [
          facts.seated
            ? `lead: ${facts.rosterLead} is seated`
            : facts.listingError
              ? `lead: sessions unreadable (${facts.listingError})`
              : facts.rosterLead
                ? `lead: the roster names ${facts.rosterLead}, which is not listed`
                : 'lead: none seated',
        ],
        ...(facts.seated ? {} : { fix }),
      };
      return [seatState, lead];
    },
  };
}

export const leadStep = createLeadStep();

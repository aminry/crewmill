/**
 * The factory dashboard: the owner's read-only view of what is landing, what
 * is in production, the plan, and what needs them.
 *
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types \
 *     scripts/factory/dashboard/server.ts
 *
 * It reads `the factory home` (or `FACTORY_DATA`) and
 * listens on two loopback ports; see README.md for publishing it to the
 * owner's phone with `tailscale serve`. `FACTORY_DASHBOARD_NOW` (an ISO time) fixes
 * the clock, for the browser checks only.
 *
 * Under launchd it runs from a published factory app release. When that
 * release changes, the server exits cleanly and launchd (KeepAlive) starts it
 * again on the new code.
 */
import { keepRelease } from '../release-lock.ts';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfig } from './src/config.ts';
import { projectDisplayFont } from './src/display-font.ts';
import { dashboardInboxAlerts } from '../runtime/settings.ts';
import { Alerts } from './src/alerts.ts';
import { bundleUi } from './src/bundle.ts';
import { ProjectAnswers } from './src/project-answers.ts';
import { ProjectChat } from './src/project-chat.ts';
import { createDashboard, type DashboardProject } from './src/http.ts';
import { OwnerDevices } from './src/owner-devices.ts';
import { projectSetup } from './src/setup-apply.ts';
import { Store } from './src/store.ts';
import { factoryPaths, sameFolder } from '../log.ts';
import { PRODUCT_REPO } from '../project.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import {
  enabledProjects,
  projectEnv,
  projectHome,
  readRegistry,
} from '../projects.ts';

const here = import.meta.dirname;
const root = resolve(here, '../../..');
keepRelease(root);

const config = loadConfig();
const fixed = process.env.FACTORY_DASHBOARD_NOW
  ? Date.parse(process.env.FACTORY_DASHBOARD_NOW)
  : undefined;
if (fixed !== undefined && !Number.isFinite(fixed))
  throw new Error('FACTORY_DASHBOARD_NOW must be an ISO time');

// An installation with a registry serves each enabled project from its own
// home, in the registry's order (the first is the default page); without one
// the data directory is the one project's home, as before.
const installation = resolve(config.dataDir);
const registry = readRegistry(installation);
const registered = registry ? enabledProjects(registry) : [];
if (registry && !registered.length)
  throw new Error(
    `${installation}/projects.json has no enabled project; enable one with crewmill project enable`,
  );
const homes = registry
  ? registered.map((entry) => ({
      id: entry.id,
      home: projectHome(installation, entry),
      repo: entry.repo,
      repository: entry.repo.toLowerCase(),
      env: projectEnv(registry, installation, entry, process.env),
    }))
  : [
      {
        id: '',
        home: installation,
        repo: PRODUCT_REPO,
        repository: PRODUCT_REPO.toLowerCase(),
        env: {
          ...process.env,
          FACTORY_HOME: installation,
          FACTORY_INSTALLATION_HOME: installation,
          FACTORY_PRODUCT_DIR: PRODUCT_DIR,
          FACTORY_PROJECT_ID: undefined,
        },
      },
    ];

// Keys are installation-wide, including projects temporarily disabled.
const logs = () => {
  const current = readRegistry(installation);
  const entries = current
    ? current.projects.map((entry) => ({
        repository: entry.repo.toLowerCase(),
        home: projectHome(installation, entry),
      }))
    : [{ repository: PRODUCT_REPO.toLowerCase(), home: installation }];
  const paths = new Map<string, ReturnType<typeof factoryPaths>>();
  for (const { repository, home } of entries) {
    if ([...paths.values()].some((one) => sameFolder(one.root, home)))
      throw new Error('Dashboard projects must have distinct event logs.');
    paths.set(repository, factoryPaths({ FACTORY_HOME: home }));
  }
  return paths;
};
if (config.tailnetOrigin) logs();

// Phone alerts need the dashboard's https origin on the tailnet: the push
// service is told who sends, and the page subscribes from that origin.
const alerts = config.tailnetHost
  ? new Alerts({
      schedule: dashboardInboxAlerts(installation),
      timeZone: config.timeZone,
      keysPath: config.pushKeysPath,
      statePath: config.pushStatePath,
      subject: `https://${config.tailnetHost}`,
    })
  : undefined;

const projectProcesses: (ProjectAnswers | ProjectChat)[] = [];
const projects: DashboardProject[] = homes.map(
  ({ id, home, repo, repository, env }) => {
    const paths = factoryPaths({ FACTORY_HOME: home });
    const answers = config.tailnetOrigin
      ? new ProjectAnswers(config.tailnetOrigin, repository, env)
      : undefined;
    if (answers) projectProcesses.push(answers);
    // The chat page reads every project's standalone sessions; only the
    // tailnet page, with a passkey, sends.
    const chat = new ProjectChat(repository, env, config.tailnetOrigin);
    projectProcesses.push(chat);
    return {
      id,
      store: new Store({
        statePath: paths.state,
        logPath: paths.log,
        timeZone: config.timeZone,
        repository: repo,
        tailnetOrigin: config.tailnetOrigin,
        ...(registry ? { project: id } : {}),
        now: fixed === undefined ? undefined : () => fixed,
        truthPath: join(home, 'truth-latest.json'),
      }),
      answers,
      chat,
      // The setup page reads the plan with this release's own command, in
      // the project's environment, only when the owner asks for it; on the
      // tailnet, Apply runs one step with the owner's passkey.
      ...projectSetup({
        script: join(here, '..', 'factory.ts'),
        repo,
        env,
        cwd: env.FACTORY_PRODUCT_DIR,
        origin: config.tailnetOrigin,
        now: fixed === undefined ? undefined : () => fixed,
      }),
    };
  },
);

// Read once at startup, like the project's other settings. A font the dashboard
// cannot use is no reason for the owner to lose the page.
let displayFont: Buffer | undefined;
try {
  displayFont = projectDisplayFont(PRODUCT_DIR);
} catch (error) {
  console.warn(
    `The dashboard keeps its own heading font: ${(error as Error).message}`,
  );
}

// The app is bundled from its sources before the first request.
const bundle = await bundleUi();
const dashboard = createDashboard({
  background: true,
  bundle,
  alerts,
  projects,
  tailnetOrigin: config.tailnetOrigin,
  // Owner devices are shared by every project in the installation.
  ownerDevices: config.tailnetOrigin
    ? new OwnerDevices({
        origin: config.tailnetOrigin,
        logs,
      })
    : undefined,
  access: {
    ownerLogin: config.ownerLogin,
    tailnetHost: config.tailnetHost,
    localPort: config.port,
  },
  publicDir: join(here, 'public'),
  displayFont,
  watchDir: config.dataDir,
  watchDirs: homes
    .map(({ home }) => home)
    .filter((home) => home !== config.dataDir),
});

function shutdown() {
  for (const child of projectProcesses) child.close();
  void dashboard.close().then(() => process.exit(0));
}

const ports = await dashboard.listen({
  local: config.port,
  tailnet: config.tailnetPort,
});
console.log(
  `Factory dashboard, reading ${homes.map(({ home }) => home).join(', ')}`,
);
if (config.tailnetOrigin)
  for (const { id } of homes) {
    const query = id ? '?project=' + encodeURIComponent(id) : '';
    console.log('  Dashboard: ' + config.tailnetOrigin + '/' + query);
  }
console.log(`  this Mac: http://127.0.0.1:${ports.local}/`);
console.log(
  `  tailnet:  127.0.0.1:${ports.tailnet}, for tailscale serve only${
    config.ownerLogin
      ? ''
      : ` (no owner_login in ${config.configPath}, so it refuses every request)`
  }`,
);

/** A checkout's commit, or null outside a git checkout. */
function head(cwd: string) {
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}
// The process loads factory code. Product settings and fonts are read at startup.
const app = basename(root).startsWith('app-release.')
  ? join(dirname(root), 'app')
  : root;
const started = head(root);
if (started && process.env.FACTORY_DASHBOARD_RESTART_ON_CHANGE !== '0')
  setInterval(() => {
    const next = head(app);
    if (!next) return;
    // A clean copy can replace a drifted release at the same commit.
    let releaseChanged = false;
    if (app !== root) {
      try {
        releaseChanged = realpathSync(app) !== root;
      } catch {
        // Retry if a checkout is temporarily unreadable.
      }
    }
    if (next !== started || releaseChanged) {
      console.log(
        `The factory app release moved to ${next}; exiting so launchd restarts the new code.`,
      );
      shutdown();
    }
  }, 60_000).unref();

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, shutdown);

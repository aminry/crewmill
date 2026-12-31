/**
 * The truth test against live data: builds the dashboard's model from the
 * collector's state.json and compares it with GitHub, the health endpoints
 * and Actions (src/truth.ts). When a mismatch appears on the first read, it
 * runs one fresh collect of the dashboard's GitHub/Actions/deploy collectors
 * under `collect.lock` and re-checks against fresh live truth so short
 * collector lag (a PR's draft or queue badge changing between 2-minute collect
 * ticks) does not turn the job red. A mismatch after refresh must persist
 * on the following pass before it fails. It writes `truth-latest.json`
 * to the data folder, prints confirmed findings, and exits 1 for those or
 * for a continuous hour without a successful refresh.
 *
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types \
 *     scripts/factory/dashboard/truth.ts
 *
 * install.sh runs it at install and every 15 minutes under launchd.
 */
import { keepRelease } from '../release-lock.ts';
import { DEPLOYMENT_SETTINGS, PRODUCT } from '../project.ts';
import { truthSourceLabel } from './src/format.ts';
import { execFile, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { collect } from '../collect.ts';
import { actions } from '../collectors/actions.ts';
import { deploys } from '../collectors/deploys.ts';
import { github } from '../collectors/github.ts';
import { history } from '../collectors/history.ts';
import { withLock } from '../lock.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_DIR } from '../product.ts';
import type { Runner } from '../runner.ts';
import { loadConfig } from './src/config.ts';
import { Store } from './src/store.ts';
import {
  checkWithRecheck,
  fetchBase,
  gatherTruth,
  truthDeferralExpired,
  truthExitCode,
  updateTruthReport,
  type Run,
  retryLists,
  listFailureExit,
  truthList,
} from './src/truth.ts';

keepRelease(resolve(import.meta.dirname, '../../..'));
const exec = promisify(execFile);
const repo = PRODUCT_DIR;
const config = loadConfig();
// This job starts at the installation home. Snapshot replay resolves its
// registered project from this home, independently of CLI routing.
const paths = factoryPaths({ ...process.env, FACTORY_HOME: config.dataDir });

const repoRunner: Runner = (command, args, options) => {
  const result = spawnSync(command, args, {
    cwd: repo,
    encoding: 'utf8',
    timeout: options?.timeoutMs ?? 90_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.error ? String(result.error) : (result.stderr ?? ''),
    ...(result.signal ? { signal: result.signal } : {}),
  };
};

const readState = () => {
  const store = new Store({
    statePath: config.statePath,
    logPath: config.logPath,
    timeZone: config.timeZone,
  });
  store.refresh();
  return store.model
    ? { model: store.model, generatedAt: store.state?.generated_at }
    : null;
};

const run: Run = retryLists(
  async (command, args) =>
    (
      await exec(command, args, {
        cwd: repo,
        maxBuffer: 16 * 1024 * 1024,
        timeout:
          truthList(command, args) || (command === 'gh' && args[0] === 'api')
            ? 14000
            : undefined,
      })
    ).stdout,
);

const gather = async () => {
  const { retried } = await fetchBase(run, PRODUCT.base);
  if (retried)
    console.error(
      `truth: another fetch moved origin/${PRODUCT.base} during ours; the retry fetched it`,
    );
  return gatherTruth(
    run,
    async (url) => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      return response.json();
    },
    undefined,
    { paths },
  );
};

const collectFresh = async () =>
  withLock(
    join(paths.root, 'collect.lock'),
    () => {
      const incomplete = collect([github, history, actions, deploys], {
        paths,
        run: repoRunner,
      }).filter((report) => !report.ok);
      if (incomplete.length)
        console.error(
          `truth: fresh collect incomplete (${incomplete.map((report) => report.name).join(', ')})`,
        );
      return incomplete.length === 0;
    },
    { timeoutMs: 30_000 },
  );

const path = join(config.dataDir, 'truth-latest.json');
const result = await checkWithRecheck({
  readState,
  gather,
  collectFresh,
  onCollectError: (error) => {
    console.error(
      `truth: fresh collect failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  },
}).catch((error) => {
  process.exit(listFailureExit(error, path));
});

if (!result) {
  console.error(`truth: no state to check (${config.statePath})`);
  process.exit(2);
}

const { report, written } = updateTruthReport(path, result);
if (!written) {
  console.log(`truth: retained a newer report (${path})`);
  process.exit(truthExitCode(report));
}

for (const finding of report.findings)
  console.log(
    `MISMATCH ${finding.view}, ${finding.check}: shows ${finding.shown}; truth ${finding.truth}`,
  );
if (truthDeferralExpired(report))
  console.error(`truth: comparison deferred for at least one hour (${path})`);
else if (report.deferred)
  console.log(
    `truth: comparison deferred until a successful collect (${path})`,
  );
else if (report.findings.length)
  console.log(
    `truth: ${report.findings.length} confirmed mismatches (${path})`,
  );
else if (report.pendingFindings?.length)
  console.log(
    `truth: differences awaiting confirmation on the next pass (${path})`,
  );
else
  console.log(
    `truth: the dashboard agrees with ${truthSourceLabel(DEPLOYMENT_SETTINGS)}${result.rechecked ? ' (after fresh collect)' : ''} (${path})`,
  );
process.exit(truthExitCode(report));

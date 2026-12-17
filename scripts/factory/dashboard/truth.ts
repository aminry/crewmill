/**
 * The truth test against live data: builds the dashboard's model from the
 * collector's state.json and compares it with GitHub, the health endpoints
 * and Actions (src/truth.ts). When a mismatch appears on the first read, it
 * runs one fresh collect of the dashboard's GitHub/Actions/deploy collectors
 * under `collect.lock` and re-checks against fresh live truth so short
 * collector lag (a PR's draft or queue badge changing between 2-minute collect
 * ticks) does not turn the job red; any mismatch surviving the fresh collect
 * still fails. It writes `truth-latest.json` to the data folder, prints the
 * findings, and exits 1 when there are any.
 *
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types \
 *     scripts/factory/dashboard/truth.ts
 *
 * install.sh runs it at install and every 15 minutes under launchd.
 */
import { PRODUCT } from '../project.ts';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { checkWithRecheck, gatherTruth } from './src/truth.ts';

const exec = promisify(execFile);
const repo = PRODUCT_DIR;
const config = loadConfig();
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

const gather = async () => {
  await exec('git', ['fetch', '--quiet', 'origin', PRODUCT.base], {
    cwd: repo,
  });
  return gatherTruth(
    async (command, args) =>
      (await exec(command, args, { cwd: repo, maxBuffer: 16 * 1024 * 1024 }))
        .stdout,
    async (url) => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      return response.json();
    },
  );
};

const collectFresh = async () => {
  withLock(
    join(paths.root, 'collect.lock'),
    () => {
      collect([github, history, actions, deploys], { paths, run: repoRunner });
    },
    { timeoutMs: 30_000 },
  );
};

const result = await checkWithRecheck({
  readState,
  gather,
  collectFresh,
  onCollectError: (error) => {
    console.error(
      `truth: fresh collect failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  },
});

if (!result) {
  console.error(`truth: no state to check (${config.statePath})`);
  process.exit(2);
}

const { truth, findings, stateAt, rechecked } = result;
const report = {
  at: truth.at,
  stateAt,
  rechecked,
  findings,
  truth,
};
const path = join(config.dataDir, 'truth-latest.json');
writeFileSync(`${path}.tmp`, JSON.stringify(report, null, 2) + '\n', {
  mode: 0o600,
});
chmodSync(`${path}.tmp`, 0o600);
renameSync(`${path}.tmp`, path);

for (const finding of findings)
  console.log(
    `MISMATCH ${finding.view}, ${finding.check}: shows ${finding.shown}; truth ${finding.truth}`,
  );
console.log(
  findings.length
    ? `truth: ${findings.length} mismatches (${path})`
    : `truth: the dashboard agrees with GitHub, production and Actions${rechecked ? ' (after fresh collect)' : ''} (${path})`,
);
process.exit(findings.length ? 1 : 0);

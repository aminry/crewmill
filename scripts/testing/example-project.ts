// The Vitest globalSetup that gives every test a project to run against: a
// Git checkout of scripts/factory/example-project/ in the run's temp folder,
// named by FACTORY_PRODUCT_DIR as the project checkout of a real installation
// is. Tests never read a real project's checkout.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse, stringify } from 'yaml';
import { gitEnvironment } from '../factory/project-bootstrap.ts';

const example = resolve(import.meta.dirname, '../factory/example-project');

/**
 * Every hook slot the factory knows, declared the way a project with all of
 * them would. The example project declares none (it has nothing to run), so
 * the tests that need declarations get them here, with stand-ins that only
 * exist: a test that runs a hook writes its own.
 */
// The one probe whose output the watch always reads: no alert, nothing red.
const NO_EVIDENCE = JSON.stringify({
  reachability: [],
  externalAnswered: true,
  staging: [],
  main: { lines: [], failures: [] },
  reviewGates: [],
  nightly: [],
});

// The probes that answer with a list of alerts: an empty one.
const NO_ALERTS = new Set([
  'scripts/ops/mergify/watch.ts',
  'scripts/ops/release/freeze-watch.ts',
]);

export const EXAMPLE_HOOKS = {
  scheduled: [
    [
      'host-offline',
      'scripts/ops/fleet/report-host-offline.ts',
      'collect-tick',
    ],
    ['runner-fleet', 'scripts/ops/fleet/tick.sh', 'interval', 60],
    ['staging-resets', 'scripts/ops/resets/command.ts', 'interval', 120],
    ['nightly-dispatch', 'scripts/ops/nightly-dispatch.ts', 'watch-tick'],
    ['mergify-landing', 'scripts/ops/mergify/landing.ts', 'collect-tick'],
    ['mergify-red', 'scripts/ops/mergify/red-command.ts', 'collect-tick'],
  ],
  watchProbes: [
    ['fleet-readiness', 'scripts/ops/fleet/watch.ts'],
    ['hardware', 'scripts/ops/hardware/watch.ts'],
    ['push-and-nightly', 'scripts/ops/watch/push-and-nightly.ts'],
    ['actions', 'scripts/ops/watch/actions.ts'],
    ['deploys-and-health', 'scripts/ops/watch/deploys-and-health.ts'],
    ['mergify-queue', 'scripts/ops/mergify/watch.ts'],
    ['mergify-bypass', 'scripts/ops/mergify/watch.ts'],
    ['release-freeze', 'scripts/ops/release/freeze-watch.ts'],
    // A probe of the project's own, with the alert it declares (issue 380);
    // its stand-in says nothing.
    ['stock-alerts', 'scripts/ops/watch/stock.ts'],
  ],
  alerts: {
    'stock-alerts': [
      { kind: 'stock-low', to: 'lead', everyMin: 24 * 60 },
      { kind: 'stock-gone', to: 'platform', everyMin: 60 },
    ],
  },
} as const;

/**
 * A committed copy of the example project in `directory`. `edit` changes its
 * settings before the commit, for a second project of one installation.
 */
export function exampleProjectCheckout(
  directory: string,
  edit?: (settings: Record<string, unknown>) => void,
) {
  mkdirSync(directory, { recursive: true });
  cpSync(example, directory, { recursive: true });
  cpSync(
    new URL(
      '../factory/test/fixtures/legacy-installation.json',
      import.meta.url,
    ),
    join(directory, '.factory/legacy-installation.json'),
  );
  writeFileSync(
    join(directory, '.factory/legacy-scratch.json'),
    JSON.stringify([
      { root: '.cache/shop-scratch', marker: '.shop-factory-scratch-root' },
      { root: '.cache/shop-older', marker: '.shop-older-scratch-root' },
    ]),
  );
  const file = join(directory, '.factory/project.yml');
  declareHooks(directory, file);
  if (edit) {
    const settings = parse(readFileSync(file, 'utf8'));
    edit(settings);
    writeFileSync(file, stringify(settings));
  }
  initialise(directory);
  return directory;
}

function declareHooks(directory: string, file: string) {
  const settings = parse(readFileSync(file, 'utf8'));
  settings.ops.scheduled = EXAMPLE_HOOKS.scheduled.map(
    ([id, entrypoint, trigger, intervalSeconds]) => ({
      id,
      source: 'product',
      entrypoint,
      trigger,
      ...(intervalSeconds ? { intervalSeconds } : {}),
    }),
  );
  const alerts: Record<string, readonly object[]> = EXAMPLE_HOOKS.alerts;
  settings.ops.watchProbes = EXAMPLE_HOOKS.watchProbes.map(
    ([id, entrypoint]) => ({
      id,
      source: 'product',
      entrypoint,
      ...(alerts[id] ? { alerts: alerts[id] } : {}),
    }),
  );
  writeFileSync(file, stringify(settings));
  for (const entrypoint of new Set([
    ...EXAMPLE_HOOKS.scheduled.map(([, path]) => path),
    ...EXAMPLE_HOOKS.watchProbes.map(([, path]) => path),
  ])) {
    const target = join(directory, entrypoint);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      entrypoint.endsWith('.sh')
        ? '#!/bin/sh\nexit 0\n'
        : entrypoint === 'scripts/ops/watch/push-and-nightly.ts'
          ? `console.log(${JSON.stringify(NO_EVIDENCE)});\n`
          : NO_ALERTS.has(entrypoint)
            ? "console.log('[]');\n"
            : 'export {};\n',
      { mode: 0o755 },
    );
  }
}

function initialise(directory: string) {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        directory,
        '-c',
        'user.name=Factory Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { encoding: 'utf8', env: gitEnvironment() },
    ).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'Example project');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
}

/**
 * The tests always run against the example, never against a project named by
 * the environment: on the factory Mac the wrappers and jobs export the live
 * installation's FACTORY_PRODUCT_DIR (or its legacy name), and a test that ran
 * a project command with it would run the real project's code.
 */
export default function setup() {
  const checkout = exampleProjectCheckout(
    mkdtempSync(join(tmpdir(), 'example-project-')),
  );
  process.env.FACTORY_PRODUCT_DIR = checkout;
}

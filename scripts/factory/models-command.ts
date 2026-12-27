// `crewmill models`: per-model builder outcome report by work type across
// every registered project (and in total), or for one project with `--project`.
//
//   crewmill models [--project <id>] [--since <YYYY-MM-DD|ISO>] [--until <YYYY-MM-DD|ISO>] [--json]
import { routingReport } from './routing-stats.ts';
import { join, resolve } from 'node:path';
import {
  buildMultiProjectModelReport,
  collectProjectModelData,
  renderModelsReport,
  type ProjectModelDataset,
} from './models.ts';
import { loadProjectSnapshot } from './project-file.ts';
import {
  effectiveProjectConfig,
  operationsPath,
  readOperations,
} from './project-operations.ts';
import type { ProjectFile } from './project-types.ts';
import {
  installationRoot,
  projectCheckout,
  projectHome,
  readRegistry,
  RegistryError,
} from './projects.ts';
import { realRunner, type Runner } from './runner.ts';

export interface ModelsCommandDeps {
  root: string;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  run: Runner;
  out: (text: string) => void;
  err: (line: string) => void;
  loadConfig: (checkout: string, home: string, root: string) => ProjectFile;
}

export function loadEffectiveConfig(
  checkout: string,
  home: string,
  root: string,
): ProjectFile {
  const { config: defaults } = loadProjectSnapshot(checkout);
  return effectiveProjectConfig(
    defaults,
    readOperations(
      operationsPath(root, defaults.product.repo),
      join(home, 'events.jsonl'),
    ),
  );
}

export function realModelsDeps(
  env: NodeJS.ProcessEnv = process.env,
): ModelsCommandDeps {
  return {
    root: installationRoot(env),
    env,
    now: () => new Date(),
    run: realRunner,
    out: (text) => process.stdout.write(text),
    err: (line) => process.stderr.write(`${line}\n`),
    loadConfig: loadEffectiveConfig,
  };
}

const USAGE =
  'usage: crewmill models [--project <id>] [--since <YYYY-MM-DD|ISO>] [--until <YYYY-MM-DD|ISO>] [--json]';

const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;

function validCalendarDay(value: string): boolean {
  if (!CALENDAR_DAY.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return (
    Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
  );
}

/** Parse a `--since` or `--until` bound. A calendar day on `--until` is inclusive through that UTC day. */
export function parseWindowBound(
  value: string,
  kind: 'since' | 'until',
): { iso: string; display: string } | null {
  if (validCalendarDay(value)) {
    const startMs = Date.parse(`${value}T00:00:00Z`);
    const iso =
      kind === 'until'
        ? new Date(startMs + 86_400_000).toISOString()
        : `${value}T00:00:00.000Z`;
    return { iso, display: value };
  }
  if (ISO_UTC.test(value)) {
    if (!validCalendarDay(value.slice(0, 10))) return null;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return null;
    const iso = new Date(ms).toISOString();
    if (iso.slice(0, 16) !== value.slice(0, 16)) return null;
    return { iso, display: iso };
  }
  return null;
}

interface ParsedArgs {
  project?: string;
  since?: { iso: string; display: string };
  until?: { iso: string; display: string };
  json: boolean;
}

function parseModelsArgs(
  args: readonly string[],
): { ok: true; value: ParsedArgs } | { ok: false; error: string } {
  let project: string | undefined;
  let sinceRaw: string | undefined;
  let untilRaw: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--project') {
      const next = args[++i];
      if (!next) return { ok: false, error: '--project needs a project id' };
      project = next;
    } else if (arg.startsWith('--project=')) {
      const val = arg.slice('--project='.length);
      if (!val) return { ok: false, error: '--project needs a project id' };
      project = val;
    } else if (arg === '--since') {
      const next = args[++i];
      if (!next)
        return { ok: false, error: '--since needs a date or UTC time' };
      sinceRaw = next;
    } else if (arg.startsWith('--since=')) {
      const val = arg.slice('--since='.length);
      if (!val) return { ok: false, error: '--since needs a date or UTC time' };
      sinceRaw = val;
    } else if (arg === '--until') {
      const next = args[++i];
      if (!next)
        return { ok: false, error: '--until needs a date or UTC time' };
      untilRaw = next;
    } else if (arg.startsWith('--until=')) {
      const val = arg.slice('--until='.length);
      if (!val) return { ok: false, error: '--until needs a date or UTC time' };
      untilRaw = val;
    } else {
      return { ok: false, error: USAGE };
    }
  }

  let since: ParsedArgs['since'];
  if (sinceRaw !== undefined) {
    const parsed = parseWindowBound(sinceRaw, 'since');
    if (!parsed) {
      return {
        ok: false,
        error: `invalid --since ${JSON.stringify(sinceRaw)} (expected YYYY-MM-DD or UTC ISO timestamp)`,
      };
    }
    since = parsed;
  }

  let until: ParsedArgs['until'];
  if (untilRaw !== undefined) {
    const parsed = parseWindowBound(untilRaw, 'until');
    if (!parsed) {
      return {
        ok: false,
        error: `invalid --until ${JSON.stringify(untilRaw)} (expected YYYY-MM-DD or UTC ISO timestamp)`,
      };
    }
    until = parsed;
  }

  if (since && until && since.iso >= until.iso) {
    return { ok: false, error: '--since must be earlier than --until' };
  }

  return { ok: true, value: { project, since, until, json } };
}

export function modelsCommand(
  args: readonly string[],
  deps: ModelsCommandDeps = realModelsDeps(),
  routing = false,
): number {
  const command = routing ? 'crewmill stats routing' : 'crewmill models';
  const parsed = parseModelsArgs(args);
  if (!parsed.ok) {
    deps.err(`${command}: ${parsed.error}`);
    return 2;
  }
  const { project: projectFlag, since, until, json } = parsed.value;
  const now = deps.now();
  const generatedAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');

  let targets: { id: string; home: string; checkout: string }[];
  try {
    const registry = readRegistry(deps.root);
    if (registry) {
      if (projectFlag) {
        const entry = registry.projects.find((one) => one.id === projectFlag);
        if (!entry) {
          deps.err(
            `${command}: no project ${JSON.stringify(projectFlag)}; the projects are ${registry.projects.map(({ id }) => id).join(', ')}`,
          );
          return 2;
        }
        targets = [
          {
            id: entry.id,
            home: projectHome(deps.root, entry),
            checkout: projectCheckout(deps.root, entry),
          },
        ];
      } else {
        targets = registry.projects.map((entry) => ({
          id: entry.id,
          home: projectHome(deps.root, entry),
          checkout: projectCheckout(deps.root, entry),
        }));
      }
    } else {
      if (projectFlag) {
        deps.err(
          `${command}: ${deps.root} serves one project: there is no --project`,
        );
        return 2;
      }
      const checkout = deps.env.FACTORY_PRODUCT_DIR
        ? resolve(deps.env.FACTORY_PRODUCT_DIR)
        : join(deps.root, 'product');
      targets = [{ id: '', home: deps.root, checkout }];
    }
  } catch (error) {
    if (error instanceof RegistryError) {
      deps.err(`${command}: ${error.message}`);
      return 2;
    }
    throw error;
  }

  if (routing) {
    for (const target of targets)
      if (!target.id) {
        try {
          target.id = deps.loadConfig(
            target.checkout,
            target.home,
            deps.root,
          ).project.team;
        } catch (error) {
          deps.err(`${command}: ${(error as Error).message}`);
          return 2;
        }
      }
    deps.out(routingReport(targets, deps.err));
    return 0;
  }
  const datasets: ProjectModelDataset[] = [];
  for (const target of targets) {
    let config: ProjectFile;
    try {
      config = deps.loadConfig(target.checkout, target.home, deps.root);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (targets.length === 1) {
        deps.err(`${command}: ${message}`);
        return 1;
      }
      deps.err(`${command}: skipping ${target.id || target.home}: ${message}`);
      continue;
    }
    const id = target.id || config.project.team;
    datasets.push(
      collectProjectModelData({
        id,
        home: target.home,
        config,
        checkout: target.checkout,
        since: since?.iso,
        until: until?.iso,
        now,
        run: deps.run,
      }),
    );
  }

  if (datasets.length === 0) {
    deps.err(`${command}: no readable project found`);
    return 1;
  }

  const report = buildMultiProjectModelReport(datasets, {
    since: since?.display ?? null,
    until: until?.display ?? null,
    generatedAt,
  });

  if (json) {
    deps.out(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    deps.out(renderModelsReport(report));
  }
  return 0;
}

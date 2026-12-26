import { resolve } from 'node:path';
import { jobPrefixWithName } from './installation.ts';
import {
  checkoutGit,
  defaultBranch,
  type DefaultBranch,
  FACTORY_CONFIG,
  FACTORY_HOME,
  PRODUCT_DIR,
  factoryJobPrefixes,
  installedFactoryRepo,
  refRecovery,
  settingsBranch,
} from './project-bootstrap.ts';

interface LegacyScratch {
  root: string;
  marker: string;
}

/**
 * A project can identify its previously marked scratch roots after renames:
 * one, or a list when an earlier rename's root still holds work.
 */
export function loadLegacyScratch(
  checkout = PRODUCT_DIR,
  tip: () => DefaultBranch = () => defaultBranch(checkout),
): LegacyScratch[] {
  const path = '.factory/legacy-scratch.json';
  let commit: string;
  try {
    ({ commit } = tip());
  } catch {
    return [];
  }
  const entry = checkoutGit(checkout, 'ls-tree', commit, '--', path);
  if (!entry) return [];
  if (!/^100644 blob /.test(entry))
    throw new Error(path + ' must be a regular data file');
  const data: unknown = JSON.parse(
    checkoutGit(checkout, 'show', commit + ':' + path),
  );
  return (Array.isArray(data) ? data : [data]).map((item: unknown) => {
    const one = item as Partial<LegacyScratch> | null;
    if (
      !one ||
      Object.keys(one).length !== 2 ||
      typeof one.root !== 'string' ||
      !/^\.cache\/[a-z0-9][a-z0-9-]*$/.test(one.root) ||
      typeof one.marker !== 'string' ||
      !/^\.[a-z0-9][a-z0-9-]*$/.test(one.marker)
    )
      throw new Error(path + ' contains invalid scratch settings');
    return { root: one.root, marker: one.marker };
  });
}

let scratch: LegacyScratch[] | undefined;

export function legacyScratches() {
  return (scratch ??= loadLegacyScratch(PRODUCT_DIR, settingsBranch));
}

export interface LegacyInstallation {
  home: string;
  configDir: string;
  jobPrefix: string;
  repo: string;
}

/**
 * Whether `legacy` applies to an installation: only on the default
 * installation when the project uses the default factory home and
 * `FACTORY_HOME` (or, when unset, `checkout`) points at the legacy home.
 */
export function selectLegacyInstallation(params: {
  legacy: LegacyInstallation | undefined;
  productRepo: string;
  configuredHome: string;
  installation: string | undefined;
  userHome: string;
  factoryHome?: string;
  checkout: string;
}): LegacyInstallation | undefined {
  const { legacy } = params;
  if (!legacy || params.installation || params.configuredHome !== FACTORY_HOME)
    return undefined;
  if (legacy.repo === params.productRepo.toLowerCase()) return undefined;
  const legacyHome = resolve(params.userHome, legacy.home);
  const matches = params.factoryHome
    ? resolve(params.factoryHome) === legacyHome
    : resolve(params.checkout) === resolve(legacyHome, 'product');
  return matches ? legacy : undefined;
}

/** Launchd job prefix for an installation, applying legacy and named overrides. */
export function resolveJobPrefix(
  configured: string,
  options: { legacyPrefix?: string; installation?: string } = {},
): string {
  const basePrefix =
    options.legacyPrefix && factoryJobPrefixes().includes(configured)
      ? options.legacyPrefix
      : configured;
  return options.installation
    ? jobPrefixWithName(basePrefix, options.installation)
    : basePrefix;
}

/**
 * Compatibility values belong to the reviewed project, including during
 * bootstrap: read at the tip of the checkout's default branch, which `tip`
 * gives when the caller has resolved it for the project file too.
 */
export function loadLegacyInstallation(
  checkout: string,
  factoryRepo = installedFactoryRepo(),
  tip: () => DefaultBranch = () => defaultBranch(checkout),
): LegacyInstallation | undefined {
  let branch: DefaultBranch;
  try {
    branch = tip();
  } catch {
    // Bootstrap also runs before a project checkout exists.
    return undefined;
  }
  try {
    return readLegacyInstallation(checkout, branch.commit, factoryRepo);
  } catch (error) {
    throw new Error(
      `${(error as Error).message} at ${branch.ref} (${branch.commit}) in ${checkout}. Check with crewmill doctor. ${refRecovery}`,
      { cause: error },
    );
  }
}

function readLegacyInstallation(
  checkout: string,
  commit: string,
  factoryRepo: string | undefined,
): LegacyInstallation | undefined {
  const path = '.factory/legacy-installation.json';
  const entry = checkoutGit(checkout, 'ls-tree', commit, '--', path);
  if (!entry) return undefined;
  if (!/^100644 blob /.test(entry))
    throw new Error(path + ' must be a regular data file');
  const data = JSON.parse(
    checkoutGit(checkout, 'show', commit + ':' + path),
  ) as Partial<LegacyInstallation> | null;
  if (
    !data ||
    Object.keys(data).length !== 4 ||
    typeof data.home !== 'string' ||
    !/^\.local\/share\/[a-z0-9][a-z0-9-]*$/.test(data.home) ||
    typeof data.configDir !== 'string' ||
    !/^\.config\/[a-z0-9][a-z0-9-]*$/.test(data.configDir) ||
    typeof data.jobPrefix !== 'string' ||
    !/^[a-z0-9][a-z0-9.-]*[.-]$/.test(data.jobPrefix) ||
    typeof data.repo !== 'string' ||
    !/^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._-]*$/.test(data.repo) ||
    Object.values(data).some(
      (value) => typeof value !== 'string' || /[\r\n\t]/.test(value),
    )
  )
    throw new Error(path + ' contains invalid compatibility settings');
  // The default installation's names and every named one's: the same name
  // alone, or followed by `-<name>` (and, in a job label, by `.`).
  const jobs = factoryJobPrefixes(factoryRepo).map((prefix) =>
    prefix.slice(0, -1),
  );
  if (
    [
      [data.home, FACTORY_HOME],
      [data.configDir, FACTORY_CONFIG],
    ].some(([old, now]) => old === now || old.startsWith(now + '-')) ||
    jobs.some((job) =>
      ['.', '-'].some((end) => data.jobPrefix!.startsWith(job + end)),
    ) ||
    data.repo.toLowerCase() === factoryRepo?.toLowerCase()
  )
    throw new Error(path + ' overlaps an active factory name');
  return {
    home: data.home,
    configDir: data.configDir,
    jobPrefix: data.jobPrefix,
    repo: data.repo,
  };
}

let settings: LegacyInstallation | undefined;
let loaded = false;

export function legacyInstallation() {
  if (!loaded) {
    settings = loadLegacyInstallation(PRODUCT_DIR, undefined, settingsBranch);
    loaded = true;
  }
  return settings;
}

// Installation routing and test guards still work while a project recovers.
export function legacyInstallationIfValid() {
  try {
    return legacyInstallation();
  } catch {
    return undefined;
  }
}

export function repositoryAfterRename(
  configured: string,
  saved: string,
  factoryRepo = installedFactoryRepo(),
) {
  return configured.toLowerCase() === factoryRepo?.toLowerCase() &&
    saved.toLowerCase() === legacyInstallation()?.repo.toLowerCase()
    ? configured
    : saved;
}

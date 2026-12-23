import {
  checkoutGit,
  defaultBranch,
  FACTORY_CONFIG,
  FACTORY_HOME,
  PRODUCT_DIR,
  factoryJobPrefixes,
  installedFactoryRepo,
  refRecovery,
} from './project-bootstrap.ts';

interface LegacyScratch {
  root: string;
  marker: string;
}

/**
 * A project can identify its previously marked scratch roots after renames:
 * one, or a list when an earlier rename's root still holds work.
 */
export function loadLegacyScratch(checkout = PRODUCT_DIR): LegacyScratch[] {
  const path = '.factory/legacy-scratch.json';
  let commit: string;
  try {
    ({ commit } = defaultBranch(checkout));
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
  return (scratch ??= loadLegacyScratch());
}

interface LegacyInstallation {
  home: string;
  configDir: string;
  jobPrefix: string;
  repo: string;
}

/** Compatibility values belong to the reviewed project, including during bootstrap. */
export function loadLegacyInstallation(
  checkout: string,
  factoryRepo = installedFactoryRepo(),
): LegacyInstallation | undefined {
  let branch: ReturnType<typeof defaultBranch>;
  try {
    branch = defaultBranch(checkout);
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
    settings = loadLegacyInstallation(PRODUCT_DIR);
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

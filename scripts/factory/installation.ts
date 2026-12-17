// Separate installations of the factory on one Mac.
//
// An installation is a home folder, a set of launchd agents, a settings folder
// (the dashboard's settings and its push keys, which are secrets), a pair of
// commands and a dashboard port. The first installation on a Mac is the
// default one and keeps the names the project's settings give. A second one
// has a name (`FACTORY_INSTALLATION=<name>` while installing, and in the
// environment of everything it runs), and every name it uses carries that name,
// so two installations never write the same file, load the same agent or
// listen on the same port:
//
//   home           .local/share/crewmill      ->  .local/share/crewmill-<name>
//   settings       .config/crewmill           ->  .config/crewmill-<name>
//   launchd agents io.github.crewmill. ->  io.github.crewmill-<name>.
//   commands       crewmill, crewmill-task             ->  crewmill-<name>, crewmill-task-<name>
//
// Nothing here reads a project, or anything else on disk: the installers need these names before there
// is a checkout, and project.ts loads them. The registry of installations
// (installation-registry.ts) records each installation's name, home and ports.

export class InstallationError extends Error {}

/** Lower-case words and digits joined by single hyphens; short enough for a label and a file name. */
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_NAME = 24;
/** Names the factory itself uses for the installation that has none. */
const RESERVED = new Set(['default', 'app', 'task', 'slots', 'installations']);

export function checkInstallationName(name: string): string {
  if (!NAME.test(name) || name.length > MAX_NAME)
    throw new InstallationError(
      `an installation name is lower-case letters, digits and single hyphens, starting with a letter, at most ${MAX_NAME} characters: ${JSON.stringify(name)}`,
    );
  if (RESERVED.has(name))
    throw new InstallationError(`${JSON.stringify(name)} is a reserved name`);
  // `task-demo`'s `crewmill` command would be `crewmill-task-demo`, the task command of `demo`.
  if (name.startsWith('task-'))
    throw new InstallationError(
      `${JSON.stringify(name)} cannot start with "task-": its commands would collide with another installation's`,
    );
  return name;
}

/** The name `FACTORY_INSTALLATION` gives, or undefined for the default installation. */
export function installationName(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env.FACTORY_INSTALLATION;
  return value === undefined || value === ''
    ? undefined
    : checkInstallationName(value);
}

/** `a/b/crewmill` -> `a/b/crewmill-<name>`: the last part carries the name. */
export const withName = (path: string, name: string) => `${path}-${name}`;

/** `io.github.crewmill.` -> `io.github.crewmill-<name>.` */
export function jobPrefixWithName(prefix: string, name: string) {
  return prefix.endsWith('.')
    ? `${prefix.slice(0, -1)}-${name}.`
    : `${prefix}${name}-`;
}

export interface FactoryPaths {
  home: string;
  configDir: string;
  dashboardConfig: string;
  heavySlots: string;
  scratch: string;
}

/**
 * The paths of a named installation. The home, the settings folder and the
 * dashboard's settings file carry the name; the heavy-test slots and the
 * scratch folder are the machine's and stay shared.
 */
export function pathsWithName(paths: FactoryPaths, name: string): FactoryPaths {
  const configDir = withName(paths.configDir, name);
  return {
    ...paths,
    home: withName(paths.home, name),
    configDir,
    dashboardConfig: paths.dashboardConfig.startsWith(`${paths.configDir}/`)
      ? configDir + paths.dashboardConfig.slice(paths.configDir.length)
      : paths.dashboardConfig,
  };
}

/** The commands of an installation: the default one's, or the named one's. */
export function commandNames(name?: string) {
  return name
    ? { cli: `crewmill-${name}`, task: `crewmill-task-${name}` }
    : { cli: 'crewmill', task: 'crewmill-task' };
}

// A factory seat's session carries its own settings in its environment
// (FACTORY_PROJECT_ID, FACTORY_AGENT_ROLE, PASEO_AGENT_ID, the standalone
// runtime's CREWMILL_SESSION_ID and others), and the
// factory's code reads them from process.env. A test run started from a seat
// inherited them, so a test saw that seat's project and role and failed where
// Factory CI, which has none of them, passed (issue 294).

/**
 * The factory variables the run itself sets, which every test needs: the
 * example or contract project's checkout (example-project.ts and
 * contract-project.ts), the switch that picks the contract set
 * (vitest.config.ts) and the one that asks for the CLI contract test
 * (standalone-cli-contract.test.ts).
 */
const RUN_OWN = new Set([
  'FACTORY_PRODUCT_DIR',
  'FACTORY_CONTRACT',
  'CREWMILL_CLI_CONTRACT',
]);

const SESSION_PREFIXES = ['FACTORY_', 'PASEO_', 'CREWMILL_'];

/**
 * Removes from `env` every factory, Paseo and standalone runtime setting
 * except the run's own, so
 * a test starts from the environment Factory CI has. A test that needs one
 * sets it itself. Every `FACTORY_*`, `PASEO_*` and `CREWMILL_*` variable goes, whether or
 * not this code knows it, so a setting added later cannot reach a test either.
 * Returns the names it removed.
 */
export function clearSessionEnv(env: NodeJS.ProcessEnv): string[] {
  const removed = Object.keys(env).filter(
    (key) =>
      SESSION_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
      !RUN_OWN.has(key),
  );
  for (const key of removed) delete env[key];
  return removed;
}

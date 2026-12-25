// Where an installation's project checkout may go: the checkout `install.sh`
// takes as FACTORY_PRODUCT_REPO and keeps as the installation's program root
// (`crewmill.programRoot`), which holds the program folder (handovers) and the
// builders' worktrees. Setup's `installation` step and `crewmill onboard --new`
// both refuse a place by these rules. The module reads no product checkout, so
// `crewmill onboard` can load it for a project that is not set up yet.
import { isAbsolute, join, resolve, sep } from 'node:path';
import { followed } from './installation-registry.ts';

/** A checkout path as given (`~/` is the user's home) made absolute, or null when it is not absolute. */
export function checkoutPath(value: unknown, userHome: string): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const text = value.trim();
  const path =
    text === '~' || text.startsWith('~/')
      ? join(userHome, text.slice(1))
      : text;
  return isAbsolute(path) ? resolve(path) : null;
}

const inside = (path: string, folder: string) =>
  path === folder ||
  path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

export interface CheckoutPlaceRules {
  userHome: string;
  /** The factory scratch root, whose sweep refuses a root that holds the program's checkout (scratch.ts). */
  scratch: string;
  /** Installation homes, whose product checkout each update cleans. */
  homes: string[];
}

/**
 * Why a path cannot hold the project's checkout, or undefined when it can. The
 * path and the folders have their links followed, so a link into a refused
 * folder is refused too.
 */
export function refuseCheckout(
  value: unknown,
  rules: CheckoutPlaceRules,
): string | undefined {
  const given = checkoutPath(value, rules.userHome);
  if (given === null)
    return 'the checkout needs an absolute path (or one under ~/)';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(given))
    return 'the path has a control character';
  const path = followed(given);
  const scratch = followed(rules.scratch);
  if (inside(path, scratch) || inside(scratch, path))
    return `the checkout cannot be in or above the factory scratch root ${rules.scratch}, whose sweep would refuse it`;
  for (const home of rules.homes.filter(Boolean)) {
    const real = followed(home);
    if (inside(path, real) || inside(real, path))
      return `the checkout cannot be in or above the installation home ${home}, whose product checkout each update cleans`;
  }
  if (path === followed(rules.userHome))
    return 'the checkout cannot be your home folder';
  return undefined;
}

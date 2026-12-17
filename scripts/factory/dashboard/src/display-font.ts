import {
  checkoutGit,
  checkoutGitBytes,
  defaultBranch,
} from '../../project-bootstrap.ts';

export const DISPLAY_FONT = '.factory/dashboard-font.woff2';
const MAX_BYTES = 512 * 1024;

/**
 * The project's heading font, as committed on its default branch. Without one
 * the dashboard draws headings in its UI font.
 */
export function projectDisplayFont(checkout: string): Buffer | undefined {
  const { commit } = defaultBranch(checkout);
  const entry = checkoutGit(checkout, 'ls-tree', commit, '--', DISPLAY_FONT);
  if (!entry) return undefined;
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  if (!blob) throw new Error(DISPLAY_FONT + ' must be a regular file');
  if (Number(checkoutGit(checkout, 'cat-file', '-s', blob)) > MAX_BYTES)
    throw new Error(DISPLAY_FONT + ' is larger than 512 KiB');
  const font = checkoutGitBytes(checkout, MAX_BYTES, 'cat-file', 'blob', blob);
  if (font.toString('latin1', 0, 4) !== 'wOF2')
    throw new Error(DISPLAY_FONT + ' is not a WOFF2 font');
  return font;
}

// Details that tie a project to one installation's machine and person, which a
// project file need not carry (docs/notes/going-public.md): the Claude Code
// memory folder, the Paseo project ID and the folder Paseo keeps the project's
// worktrees in. The installation's operating settings may set each one
// (`crewmill config apply` with `local`); otherwise the factory derives it from
// where the project's checkout is and from what Paseo lists, so a project file
// without them behaves as one that names today's values.
import { realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';

/** The fields of `product` an installation may set for itself. */
export const LOCAL_PRODUCT_KEYS = [
  'paseoProjectId',
  'paseoWorktrees',
  'worktreeKeep',
  'memoryDir',
] as const;

/**
 * Claude Code keeps a project's memory under `~/.claude/projects/<folder>`,
 * where the folder is the checkout's absolute path with every character but a
 * letter or digit replaced by a hyphen. Relative to the home folder.
 */
export function claudeMemoryDir(home: string, checkout: string) {
  const absolute = isAbsolute(checkout) ? checkout : join(home, checkout);
  return join(
    '.claude',
    'projects',
    normalize(absolute)
      .replace(/(.)\/+$/, '$1')
      .replace(/[^A-Za-z0-9]/g, '-'),
    'memory',
  );
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return normalize(path);
  }
};

/**
 * The ID of the one Paseo project whose folder is the checkout, or '' when
 * none or more than one is: a guess would open sessions in another project.
 */
export function paseoProjectIdAt(projects: unknown, checkout: string) {
  if (!Array.isArray(projects)) return '';
  const target = real(checkout);
  const ids = projects.flatMap((one: unknown) => {
    if (!one || typeof one !== 'object') return [];
    const { projectId, path } = one as { projectId?: unknown; path?: unknown };
    return typeof projectId === 'string' &&
      /^prj_[a-z0-9]+$/.test(projectId) &&
      typeof path === 'string' &&
      isAbsolute(path) &&
      real(path) === target
      ? [projectId]
      : [];
  });
  return new Set(ids).size === 1 ? ids[0]! : '';
}

/**
 * The folder, relative to the home folder, that Paseo keeps the project's
 * worktrees in: the one first folder under the worktree root that every
 * worktree workspace of the project sits in, or '' when none is listed or
 * they disagree.
 */
export function paseoWorktreesIn(
  workspaces: unknown,
  project: string,
  home: string,
  worktreeRoot: string,
) {
  if (!Array.isArray(workspaces)) return '';
  const root = normalize(join(home, worktreeRoot));
  const folders = new Set<string>();
  for (const one of workspaces) {
    if (!one || typeof one !== 'object') continue;
    const { project: name, isolation, cwd } = one as Record<string, unknown>;
    if (name !== project || isolation !== 'worktree') continue;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return '';
    const inside = relative(root, normalize(cwd));
    const [folder, ...rest] = inside.split(sep);
    if (
      !folder ||
      folder === '..' ||
      folder.startsWith('.') ||
      isAbsolute(inside) ||
      !rest.length
    )
      return '';
    folders.add(folder);
  }
  return folders.size === 1 ? join(worktreeRoot, [...folders][0]!) : '';
}

import { withScratchRepository } from './scratch-git.ts';

/** A turn may survive a conflict resolution while its new patch awaits review.
 * This proof never grants an approval or permits admission. */
function resolutionOnly(
  repo: string,
  scratch: string,
  previous: string,
  head: string,
  base: string,
): boolean {
  if (![previous, head, base].every((id) => /^[0-9a-f]{40}$/.test(id)))
    return false;
  try {
    return withScratchRepository(
      repo,
      { scratch, prefix: 'turn-resolution-', timeoutMs: 90000 },
      (git, fetch) => {
        if (!fetch(previous, head, base)) return false;
        const parents = git('show', '-s', '--format=%P', head);
        if (
          parents.code !== 0 ||
          parents.stdout.trim() !== `${previous} ${base}`
        )
          return false;
        // A successful automatic merge has no paths the builder can edit.
        const merge = git(
          'merge-tree',
          '--write-tree',
          '--name-only',
          '-z',
          previous,
          base,
        );
        if (merge.code !== 0 && merge.code !== 1) return false;
        const [tree, ...names] = merge.stdout.split('\0');
        if (!tree || !/^[0-9a-f]{40}$/.test(tree)) return false;
        const conflicts = new Set<string>();
        if (merge.code === 1) {
          if (!names.includes('')) return false;
          for (const path of names) {
            if (!path) break;
            conflicts.add(path);
          }
          if (!conflicts.size) return false;
        }
        const diff = git(
          'diff',
          '--no-renames',
          '--name-only',
          '-z',
          tree,
          head,
          '--',
        );
        return (
          diff.code === 0 &&
          diff.stdout.split('\0').every((path) => !path || conflicts.has(path))
        );
      },
    );
  } catch {
    return false;
  }
}

const [repo, scratch, previous, head, base] = process.argv.slice(2);
if (
  repo &&
  scratch &&
  previous &&
  head &&
  base &&
  resolutionOnly(repo, scratch, previous, head, base)
)
  process.stdout.write('resolution verified\n');
else process.exitCode = 1;

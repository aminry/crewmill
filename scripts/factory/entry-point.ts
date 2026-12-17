import { realpathSync } from 'node:fs';
import { argv } from 'node:process';
import { fileURLToPath } from 'node:url';

// Whether the module at `url` (its `import.meta.url`) is the script node was
// started with. Node resolves symlinks in a module's URL but not in `argv[1]`,
// so a script that compares the two by hand does nothing and exits 0 when its
// tree is reached through a symlink, as one under macOS's /tmp is.
// `import.meta.main` would say this too, but package.json still allows Node
// versions without it, where it is undefined: the same silent exit.

const realPath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

export function isEntryPoint(url: string) {
  // After `node -e`, `argv[1]` is the first argument, if any, and need not name
  // a file. The script node did start always does.
  const started = argv[1] ? realPath(argv[1]) : undefined;
  return started !== undefined && started === realPath(fileURLToPath(url));
}

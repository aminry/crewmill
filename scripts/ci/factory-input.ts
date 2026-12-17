// Crewmill's input command as a project of the factory (`product.inputScript`
// in .factory/project.yml). The factory runs it from the reviewed checkout of
// this repository and reads JSON from stdout:
//   plans <directory>       the plans in the directory (none yet: an absent
//                           directory is no plans)
//   guarded-paths <path>... true when a change to these paths needs G6
//   staging-budget          null: there is no staging
// It imports nothing, so it runs in a checkout without installed packages.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

/**
 * The paths whose change needs no G6, the same list as `review.exempt` in
 * .factory/project.yml (a test holds the two equal), so a pull request needs
 * G6 here exactly when the factory merge job asks for it.
 */
export const G6_EXEMPT = [
  /^docs\//,
  /\.md$/,
  /^scripts\/factory\/(?:.+\/)?test\//,
  /^scripts\/factory\/.+\.test\.ts$/,
  /^scripts\/factory\/(?:landings|status)\.ts$/,
  /^scripts\/factory\/dashboard\/src\/(?:format|model|types)\.ts$/,
  /^scripts\/factory\/dashboard\/public\/(?:dashboard\.css|icon[\w-]*\.png)$/,
];

/**
 * Markdown that needs G6 all the same, the same list as
 * `review.scriptReadMarkdown`: every session loads these as its rules.
 */
export const G6_MARKDOWN = ['AGENTS.md', 'CLAUDE.md'];

export const needsG6 = (path: string): boolean =>
  path.split('/').includes('..') ||
  G6_MARKDOWN.includes(path) ||
  !G6_EXEMPT.some((exempt) => exempt.test(path));

export function plans(directory: string): unknown[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')));
}

export function input(command: string | undefined, args: string[]): unknown {
  switch (command) {
    case 'plans': {
      const [directory] = args;
      if (!directory || args.length !== 1)
        throw new Error('plans requires a directory');
      return plans(directory);
    }
    case 'guarded-paths':
      return args.some(needsG6);
    case 'staging-budget':
      if (args.length) throw new Error('staging-budget takes no arguments');
      return null;
    default:
      throw new Error('Expected plans, guarded-paths or staging-budget');
  }
}

// Node resolves symlinks in the module's path but not in argv[1].
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const [command, ...args] = process.argv.slice(2);
  console.log(JSON.stringify(input(command, args)));
}

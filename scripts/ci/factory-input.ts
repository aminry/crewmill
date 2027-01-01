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
 * Crewmill's per-path review policy, matching `review.policy` in
 * `.factory/project.yml` (a test holds the two equal), so `guarded-paths`
 * asks for G6 here exactly when the factory merge job does.
 */
export const REVIEW_POLICY_DEFAULT: readonly string[] = ['g6'];

export const REVIEW_POLICY_CLASSES: readonly {
  name: string;
  paths: readonly RegExp[];
  gates: readonly string[];
}[] = [
  {
    name: 'review-controls',
    paths: [
      /^(?:\.factory\/project|\.mergify|\.github\/workflows\/review-gates[^/]*)\.ya?ml$/,
      /^scripts\/ci\/(?:(?:factory-input|review-gates[^/]*)\.ts|capture[^/]*)$/,
      /^scripts\/factory\/(?:commands\/factory-merge|entry-point|factory-merge|fold-in-hold|github-entry|patch-comparison|review-[^/]+)\.ts$/,
      /^scripts\/factory\/(?:project(?:-file|-defaults|-operations|-input)?|setup\/github-read)\.ts$/,
      /^(?:\.github\/|docs\/)?CODEOWNERS$/,
    ],
    gates: ['g6'],
  },
  {
    name: 'settings',
    paths: [/^\.factory\/[^/]+\.ya?ml$/],
    gates: [],
  },
  {
    name: 'docs',
    paths: [/^docs\//, /\.md$/],
    gates: [],
  },
  {
    name: 'code',
    paths: [/^scripts\//],
    gates: ['g6'],
  },
];

/**
 * Markdown that needs the strictest (`default`) review gates all the same, the
 * same list as `review.scriptReadMarkdown`: every session loads these as its rules.
 */
export const G6_MARKDOWN = ['AGENTS.md', 'CLAUDE.md', 'docs/notes/README.md'];

export const needsG6 = (path: string): boolean => {
  if (path.split('/').includes('..') || G6_MARKDOWN.includes(path))
    return REVIEW_POLICY_DEFAULT.includes('g6');
  for (const cls of REVIEW_POLICY_CLASSES) {
    if (cls.paths.some((pattern) => pattern.test(path)))
      return cls.gates.includes('g6');
  }
  return REVIEW_POLICY_DEFAULT.includes('g6');
};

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

// What the factory posts on its own repository names no project. The factory's
// repository is public, and its pull requests, comments and verdicts are read
// by anyone, so a `gh` call that writes there is refused when its text names a
// project: by the shared policy (scripts/ci/project-names-policy.json) or by an
// installation's registered project (its id, its repository, or that
// repository's name). Project evidence stays in the project's own issues.
//
// The check sits at the one seam every factory command goes through
// (runner.ts's `realRunner`), so no posting path can skip it. It refuses rather
// than rewrites, since several callers compare what GitHub stored with what
// they sent.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { policyMatches, withoutMachineLines } from '../ci/project-names.ts';
import { installedFactoryRepo, originRepo } from './project-bootstrap.ts';
import { installationRoot, readRegistry } from './projects.ts';

export interface PublicTextGuard {
  /** The factory's own repository, `owner/name`, lower case. */
  factoryRepo: string | undefined;
  /** The registered projects' names, lower case. */
  terms: readonly string[];
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text of each project name in `text`: the policy's and the registered ones. */
export function projectNamesIn(
  text: string,
  terms: readonly string[],
): string[] {
  const kept = withoutMachineLines(text);
  const registered = terms.length
    ? [
        ...kept.matchAll(
          new RegExp(
            `(?<![A-Za-z0-9_-])(?:${terms.map(escape).join('|')})(?![A-Za-z0-9_])`,
            'gi',
          ),
        ),
      ].map(([match]) => match)
    : [];
  return [...policyMatches(kept), ...registered];
}

/** The 1-based lines of `text` that name a project; the names are not returned. */
export function linesNamingProject(
  text: string,
  terms: readonly string[],
): number[] {
  return text
    .split('\n')
    .flatMap((line, index) =>
      projectNamesIn(line, terms).length ? [index + 1] : [],
    );
}

/** `text` with each project name replaced by "a project", for evidence a reviewer may quote. */
export function withoutProjectNames(
  text: string,
  terms: readonly string[],
): string {
  // Longest first, so a repository is replaced before its own name.
  const found = [...new Set(projectNamesIn(text, terms))].sort(
    (a, b) => b.length - a.length,
  );
  return found.reduce((kept, name) => kept.split(name).join('a project'), text);
}

/** How a refused `gh` call's stderr starts (runner.ts), so callers can tell it apart. */
export const REFUSED = 'crewmill refused it: ';

/** Whether a command's error text is the guard's refusal. */
export const refusedByGuard = (text: string) => text.includes(REFUSED);

/** What a reviewer reads when its text names a project: where, how many, what to do. */
export function rewordAdvice(place: string, lines: readonly number[] = []) {
  const where = lines.length
    ? ` (line${lines.length === 1 ? '' : 's'} ${lines.join(', ')}, ${lines.length} in all)`
    : '';
  return `nothing was posted: the ${place} names a project${where}, and the factory's repository is public. Reword it to name no project, its repository or a check name that holds one (say "a project" or "the first registered project"), then run the same command again`;
}

/** The registered projects' names other than the factory's own. */
export function registeredTerms(
  projects: readonly { id: string; repo: string }[],
  factoryRepo: string | undefined,
): string[] {
  const names = projects
    .filter(({ repo }) => repo.toLowerCase() !== factoryRepo)
    .flatMap(({ id, repo }) => [id, repo, basename(repo)])
    .map((name) => name.toLowerCase())
    // A name that short is a word, not a name (`app`, `web`).
    .filter((name) => name.length >= 4);
  return [...new Set(names)];
}

const REPO_FLAG = new Set(['--repo', '-R']);
const WRITES = new Set([
  'comment',
  'create',
  'edit',
  'review',
  'close',
  'reopen',
  'merge',
  'ready',
]);
const GITHUB_URL =
  /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/|$)/i;
const API_PATH = /^\/?repos\/([^/\s]+\/[^/\s?]+)/i;

/** The repository a `gh` call names, lower case, or undefined. */
export function ghTarget(args: readonly string[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    const flagged = REPO_FLAG.has(arg)
      ? args[index + 1]
      : /^--repo=(.+)$/.exec(arg)?.[1];
    const named =
      flagged ?? GITHUB_URL.exec(arg)?.[1] ?? API_PATH.exec(arg)?.[1];
    if (named) return named.toLowerCase();
  }
  return undefined;
}

/** `gh api`'s short options that take a value, by the long name they stand for. */
const API_SHORT_VALUE: Readonly<Record<string, string>> = {
  F: 'field',
  f: 'raw-field',
  H: 'header',
  X: 'method',
  p: 'preview',
  q: 'jq',
  t: 'template',
};
const API_LONG_VALUE = new Set([
  'cache',
  'field',
  'header',
  'hostname',
  'input',
  'jq',
  'method',
  'preview',
  'raw-field',
  'template',
]);

export interface GhApiArgs {
  /** Each option by its long name, with its value; a flag's value is ''. */
  options: { name: string; value: string }[];
  positional: string[];
}

/**
 * A `gh api` call's options, read as gh's flag parser reads them: `-XPOST`,
 * `-X=POST`, `--method=POST` and `-X POST` are one method, `-fkey=v`,
 * `--raw-field=key=v` and `-f key=v` one field, and `-if` is `-i` then `-f`.
 */
export function ghApiArgs(args: readonly string[]): GhApiArgs {
  const options: GhApiArgs['options'] = [];
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = arg.slice(2, equals < 0 ? undefined : equals);
      if (!API_LONG_VALUE.has(name)) options.push({ name, value: '' });
      else
        options.push({
          name,
          value: equals < 0 ? (args[++i] ?? '') : arg.slice(equals + 1),
        });
    } else if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const name = API_SHORT_VALUE[arg[j]!];
        if (!name) {
          options.push({ name: arg[j]!, value: '' });
          continue;
        }
        const rest = arg.slice(j + 1);
        options.push({
          name,
          value: rest === '' ? (args[++i] ?? '') : rest.replace(/^=/, ''),
        });
        break;
      }
    } else positional.push(arg);
  }
  return { options, positional };
}

// Accept only an inline document. Other fields can override the operation
// through gh's nested field syntax, and typed values can read from disk.
function singleQuery({ positional, options }: GhApiArgs) {
  if (positional.length !== 1 || positional[0] !== 'graphql') return false;
  if (options.length !== 1) return false;
  const field = options[0]!;
  if (
    !['field', 'raw-field'].includes(field.name) ||
    !field.value.startsWith('query=')
  )
    return false;
  try {
    // Most factory commands never send GraphQL. Load its parser only here.
    // If unavailable, the request stays subject to the write guard.
    const { parse } = createRequire(import.meta.url)(
      'graphql/language/parser.js',
    ) as typeof import('graphql/language/parser.js');
    const { definitions } = parse(field.value.slice(6), { maxTokens: 20000 });
    const operations = definitions.filter(
      (node) => node.kind === 'OperationDefinition',
    );
    return (
      operations.length === 1 &&
      operations[0]!.operation === 'query' &&
      definitions.every(
        (node) =>
          node.kind === 'OperationDefinition' ||
          node.kind === 'FragmentDefinition',
      )
    );
  } catch {
    return false;
  }
}

/** Whether a `gh` call writes: an API call with fields, input or a write method, or a writing subcommand. */
export function ghWrites(args: readonly string[]): boolean {
  const [group, verb] = args;
  if (group === 'api') {
    const api = ghApiArgs(args);
    const { options } = api;
    const payload = options.some((option) =>
      ['field', 'raw-field', 'input'].includes(option.name),
    );
    // Even an explicit GET must not exempt an ambiguous GraphQL payload.
    if (api.positional.includes('graphql') && payload) return !singleQuery(api);
    // The last method given is the one gh uses.
    const method = options.filter((option) => option.name === 'method').at(-1);
    return method ? method.value.toUpperCase() !== 'GET' : payload;
  }
  return (group === 'pr' || group === 'issue') && WRITES.has(verb ?? '');
}

/** Every string in a JSON input, so each line of a body reads as a line. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([key, item]) => [
      key,
      ...strings(item),
    ]);
  return [];
}

function inputText(input: string | undefined) {
  if (!input) return '';
  try {
    return strings(JSON.parse(input)).join('\n');
  } catch {
    return input;
  }
}

/** The text a `gh` call would post: its arguments, its input and any body file. */
function postedText(args: readonly string[], input: string | undefined) {
  const api = args[0] === 'api' ? ghApiArgs(args).options : [];
  const files =
    args[0] === 'api'
      ? api.flatMap(({ name, value }) => {
          if (name === 'input') return value ? [value] : [];
          // Only a typed field (`-F`, `--field`) reads `key=@file`; a raw field
          // (`-f`, `--raw-field`) posts `@...` as it is, such as `@mergifyio queue`.
          const field = /^[^=]+=@(.+)$/.exec(value)?.[1];
          return name === 'field' && field ? [field] : [];
        })
      : args.flatMap((arg, index) => {
          const next = args[index + 1];
          return next && (arg === '--body-file' || arg === '-F') ? [next] : [];
        });
  // A field's value starts after its `key=`, as GitHub stores it.
  const fieldValue = (text: string) =>
    /^[A-Za-z_][\w.[\]]*=([\s\S]*)$/.exec(text)?.[1];
  const values = [
    ...args,
    ...api
      .filter(({ name }) => name === 'field' || name === 'raw-field')
      .map(({ value }) => value),
  ].flatMap((text) => {
    const value = fieldValue(text);
    return value === undefined ? [] : [value];
  });
  return [
    ...args,
    ...values,
    inputText(input),
    ...files.map((file) => (file === '-' ? '' : readFileSync(file, 'utf8'))),
  ].join('\n');
}

/**
 * Why a command may not run, or null. Only a `gh` call that writes to the
 * factory's own repository is read.
 */
export function publicTextRefusal(
  command: string,
  args: readonly string[],
  input: string | undefined,
  guard: PublicTextGuard,
  env: NodeJS.ProcessEnv | undefined = undefined,
  implicitTarget: () => string | undefined = () =>
    originRepo(process.cwd())?.toLowerCase(),
): string | null {
  if (command !== 'gh' || !guard.factoryRepo || !ghWrites(args)) return null;
  // A call that names no repository goes where gh resolves it: GH_REPO, else
  // the working folder's remote.
  const target =
    ghTarget(args) ??
    ((env ?? process.env).GH_REPO || undefined)?.toLowerCase() ??
    implicitTarget();
  if (target !== guard.factoryRepo) return null;
  let found: string[];
  try {
    found = projectNamesIn(postedText(args, input), guard.terms);
  } catch (error) {
    return `the text to post could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
  return found.length
    ? `the text to post on ${guard.factoryRepo} names a project (${found.length} match(es)); the factory's repository is public, so describe the change as a capability any project could use, keep a project's evidence in its own issues, and run the same command again with the reworded text`
    : null;
}

let cached: PublicTextGuard | undefined;

/** This installation's guard, read once per process. */
export function installedGuard(): PublicTextGuard {
  if (cached) return cached;
  const factoryRepo = installedFactoryRepo();
  let projects: { id: string; repo: string }[] = [];
  try {
    projects = readRegistry(installationRoot())?.projects ?? [];
  } catch {
    // An unreadable registry leaves the policy's names, which still apply.
  }
  cached = { factoryRepo, terms: registeredTerms(projects, factoryRepo) };
  return cached;
}

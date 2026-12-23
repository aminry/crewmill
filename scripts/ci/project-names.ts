// The project-name policy (project-names-policy.json) for text: what
// check-project-names.py holds a tracked file to, applied to a pull request's
// title, body and commit messages (check-public-text.ts) and to what the
// factory posts on its own repository (scripts/factory/public-text.ts).
//
// The policy names no project. Each name is kept only as a salted SHA-256 of
// its normalised form and the way it is matched (`kind`), with its length, so
// the file reads as hashes, a search of the repository for a name finds
// nothing, and the public repository's CI still refuses the names without a
// secret. check-project-names.py computes the same hashes; keep the two in step.
//
// It imports nothing outside Node, so it runs before any package is installed.
// `node scripts/ci/project-names.ts --entry <kind> <name>` prints the entry to
// add for a name, read from the argument and never written anywhere else.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

/**
 * How a name is matched, on each line of a text:
 * - `text`: anywhere in the line's letters and digits run together, lower
 *   case, so spacing, punctuation, case and a joined prefix do not hide it;
 * - `word`: a whole run of letters and digits, any case;
 * - `prefix`: a whole run of letters and digits, any case, followed by `-` or `_`;
 * - `abbr`: a whole run in exactly this case, set off as a word of its own:
 *   after a space, `(`, `[`, a quote or the line start, and before a space,
 *   `#`, `,`, `.`, `:`, `;`, `)`, `]`, a quote or the line end.
 */
export type NameKind = 'text' | 'word' | 'prefix' | 'abbr';

export interface NameEntry {
  kind: NameKind;
  length: number;
  hash: string;
}

interface RegexEntry {
  flags: string;
  parts: string[];
}

export interface NamePolicyFile {
  comment?: string;
  salt: string;
  names: NameEntry[];
  retiredNames: RegexEntry;
}

export interface NamePolicy {
  salt: string;
  /** Per kind, the lengths of its names and the set of their hashes. */
  kinds: ReadonlyMap<NameKind, { lengths: number[]; hashes: Set<string> }>;
  retired: RegExp;
}

const KINDS: readonly NameKind[] = ['text', 'word', 'prefix', 'abbr'];

/** A name in the form it is hashed: lower case letters and digits, except an `abbr`. */
export function normalisedName(kind: NameKind, name: string): string {
  if (kind === 'abbr') return name;
  const lower = name.toLowerCase();
  return kind === 'text' ? lower.replace(/[^a-z0-9]/g, '') : lower;
}

const digest = (salt: string, kind: NameKind, value: string) =>
  createHash('sha256').update(`${salt}\0${kind}\0${value}`).digest('hex');

/** The policy entry for one name; the name itself is not kept. */
export function nameEntry(
  salt: string,
  kind: NameKind,
  name: string,
): NameEntry {
  const value = normalisedName(kind, name);
  if (!/^[A-Za-z0-9]+$/.test(value))
    throw new Error(`a ${kind} name needs letters or digits only`);
  return { kind, length: value.length, hash: digest(salt, kind, value) };
}

/** A checked policy, or an error: an unreadable or empty policy refuses nothing, so it fails. */
export function compileNamePolicy(file: NamePolicyFile): NamePolicy {
  if (!file || typeof file.salt !== 'string' || file.salt.length < 16)
    throw new Error('the project-name policy has no salt');
  if (!Array.isArray(file.names) || !file.names.length)
    throw new Error('the project-name policy holds no names');
  const kinds = new Map<NameKind, { lengths: number[]; hashes: Set<string> }>();
  for (const entry of file.names) {
    if (
      !KINDS.includes(entry?.kind) ||
      !Number.isSafeInteger(entry.length) ||
      entry.length < 1 ||
      !/^[0-9a-f]{64}$/.test(entry.hash)
    )
      throw new Error('the project-name policy has a malformed entry');
    const one = kinds.get(entry.kind) ?? { lengths: [], hashes: new Set() };
    if (!one.lengths.includes(entry.length)) one.lengths.push(entry.length);
    one.hashes.add(entry.hash);
    kinds.set(entry.kind, one);
  }
  const { parts, flags } = file.retiredNames ?? {};
  if (!Array.isArray(parts) || typeof flags !== 'string')
    throw new Error('the project-name policy has no retired names');
  return {
    salt: file.salt,
    kinds,
    retired: new RegExp(parts.join(''), `${flags}g`),
  };
}

export const POLICY_FILE = join(
  import.meta.dirname,
  'project-names-policy.json',
);

/** The shipped policy, read and checked when this module loads. */
export const SHIPPED_POLICY = compileNamePolicy(
  JSON.parse(readFileSync(POLICY_FILE, 'utf8')) as NamePolicyFile,
);

let active = SHIPPED_POLICY;

/**
 * Check text against `policy` instead of the shipped one until the returned
 * function is called. Tests use it to name only placeholder projects; nothing
 * outside a test calls it, and no setting or variable reaches it.
 */
export function useNamePolicy(policy: NamePolicy): () => void {
  const previous = active;
  active = policy;
  return () => {
    active = previous;
  };
}

/** The policy text is checked against now. */
export const activeNamePolicy = () => active;

const ALNUM = /[A-Za-z0-9]/;
// The spaces that set a short name off: every character JavaScript's or
// Python's `\s` takes, so both readers give the same, stricter answer
// (check-project-names.py holds the same set).
const SPACES =
  '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';
const ABBR_BEFORE = new RegExp(`[${SPACES}(['"\`]`);
const ABBR_AFTER = new RegExp(`[${SPACES}#,.:;)\\]'"\`]`);

interface Span {
  start: number;
  end: number;
}

/** Where one line names a policy name, as spans of the line. */
function lineSpans(line: string, policy: NamePolicy): Span[] {
  const spans: Span[] = [];
  const has = (kind: NameKind, value: string) =>
    policy.kinds.get(kind)?.hashes.has(digest(policy.salt, kind, value)) ??
    false;
  const text = policy.kinds.get('text');
  if (text) {
    const positions: number[] = [];
    let joined = '';
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]!;
      if (!ALNUM.test(char)) continue;
      joined += char.toLowerCase();
      positions.push(index);
    }
    for (const length of text.lengths)
      for (let at = 0; at + length <= joined.length; at += 1)
        if (has('text', joined.slice(at, at + length)))
          spans.push({
            start: positions[at]!,
            end: positions[at + length - 1]! + 1,
          });
  }
  for (const run of line.matchAll(/[A-Za-z0-9]+/g)) {
    const start = run.index;
    const end = start + run[0].length;
    const before = start ? line[start - 1]! : '';
    const after = line[end] ?? '';
    const lower = run[0].toLowerCase();
    const lengths = (kind: NameKind) =>
      policy.kinds.get(kind)?.lengths.includes(run[0].length) ?? false;
    if (lengths('word') && has('word', lower)) spans.push({ start, end });
    if (lengths('prefix') && (after === '-' || after === '_'))
      if (has('prefix', lower)) spans.push({ start, end: end + 1 });
    if (
      lengths('abbr') &&
      (!before || ABBR_BEFORE.test(before)) &&
      (!after || ABBR_AFTER.test(after)) &&
      has('abbr', run[0])
    )
      spans.push({ start, end });
  }
  for (const match of line.matchAll(policy.retired))
    spans.push({ start: match.index, end: match.index + match[0].length });
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** The text of each policy match in `text`, in order. */
export function policyMatches(
  text: string,
  policy: NamePolicy = active,
): string[] {
  return text
    .split('\n')
    .flatMap((line) =>
      lineSpans(line, policy).map(({ start, end }) => line.slice(start, end)),
    );
}

/**
 * Lines the factory needs to name a project by, until the public cutover gives
 * them an opaque form, each exactly in the form its reader parses on a line of
 * its own: a contract pair (contract-projects.ts) and a body's project owner
 * marker (scripts/factory/project.ts).
 */
const MACHINE_LINE =
  /^[ \t]*(?:Contract pair:[ \t]*\S+?#[1-9]\d*|<!-- factory-owner-project: [a-z][a-z0-9-]* -->)[ \t]*$/gm;

/** `text` without its machine lines, which every public-text check lets through. */
export const withoutMachineLines = (text: string) =>
  text.replace(MACHINE_LINE, '');

/** The text of each policy match in `text`, machine lines aside. */
export function publicTextMatches(
  text: string,
  policy: NamePolicy = active,
): string[] {
  return policyMatches(withoutMachineLines(text), policy);
}

function main(args: string[]) {
  const [flag, kind, name] = args;
  if (flag !== '--entry' || !KINDS.includes(kind as NameKind) || !name) {
    process.stderr.write(
      `usage: project-names.ts --entry <${KINDS.join('|')}> <name>\n`,
    );
    return 2;
  }
  process.stdout.write(
    `${JSON.stringify(nameEntry(SHIPPED_POLICY.salt, kind as NameKind, name))}\n`,
  );
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(import.meta.filename)
)
  process.exitCode = main(process.argv.slice(2));

// What the setup steps read from GitHub, through the step's read-only runner:
// a JSON read that reports its HTTP status, a repository name check, and a
// project file read from a repository branch and checked as startup checks it.
import { parseDocument } from 'yaml';
import { checkProjectData, type UnknownFields } from '../project-file.ts';
import type { ProjectFile } from '../project-types.ts';
import type { Runner } from '../runner.ts';

const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

/** The project file's path in a repository. */
export const PROJECT_FILE_PATH = '.factory/project.yml';

/** The largest project file the factory reads. */
export const MAX_PROJECT_FILE_BYTES = 256 * 1024;

/** A GitHub `owner/name`, never an option, a path or `.`/`..`. */
export function isValidRepo(value: string): boolean {
  if (value.length > 140 || /[\r\n]/.test(value)) return false;
  if (!REPO_PATTERN.test(value)) return false;
  const [, name] = value.split('/');
  return name !== '.' && name !== '..';
}

export function validRepo(value: unknown): value is string {
  return typeof value === 'string' && isValidRepo(value);
}

export function firstErrorLine(stderr: string) {
  return (
    stderr
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? 'command failed'
  );
}

export function httpStatus(stderr: string): number | undefined {
  const match = /\bHTTP (\d{3})\b/.exec(stderr);
  return match ? Number(match[1]) : undefined;
}

export type JsonRead =
  { ok: true; data: unknown } | { ok: false; status?: number; error: string };

/** `gh <args>` as JSON, or why it could not be read. */
export function readJson(run: Runner, args: string[]): JsonRead {
  const result = run('gh', args);
  if (result.code !== 0) {
    return {
      ok: false,
      status: httpStatus(result.stderr),
      error: firstErrorLine(result.stderr),
    };
  }
  const text = result.stdout.trim();
  if (!text) return { ok: false, error: 'empty response' };
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: 'invalid JSON response' };
  }
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** A branch or other ref name in an API path: each part encoded, its slashes kept. */
export const refPath = (name: string) =>
  name.split('/').map(encodeURIComponent).join('/');

/** A repository path as the contents API takes it: each part encoded. */
export const contentsPath = (repo: string, path: string) =>
  `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

export type FileRead =
  | { state: 'file'; sha: string; text: string }
  | { state: 'missing' }
  | { state: 'unreadable'; error: string };

/**
 * One file of a repository at a ref, through the contents API: its blob SHA
 * and text, `missing` on a 404, or why it could not be read. A file over
 * `limit` bytes, a folder or a link is unreadable, not missing.
 */
export function readRepoFile(
  run: Runner,
  repo: string,
  ref: string,
  path: string,
  {
    limit = MAX_PROJECT_FILE_BYTES,
    regular = false,
  }: { limit?: number; regular?: boolean } = {},
): FileRead {
  const read = readJson(run, [
    'api',
    `${contentsPath(repo, path)}?ref=${encodeURIComponent(ref)}`,
  ]);
  if (!read.ok)
    return read.status === 404
      ? { state: 'missing' }
      : { state: 'unreadable', error: read.error };
  if (
    !isPlainObject(read.data) ||
    read.data.type !== 'file' ||
    typeof read.data.sha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(read.data.sha) ||
    typeof read.data.content !== 'string' ||
    read.data.encoding !== 'base64'
  )
    return { state: 'unreadable', error: `${path} is not a readable file` };
  const encoded = read.data.content.replace(/\s+/g, '');
  if (encoded.length > Math.ceil(limit / 3) * 4 + 4)
    return {
      state: 'unreadable',
      error: `${path} exceeds ${Math.round(limit / 1024)} KiB`,
    };
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.byteLength > limit)
    return {
      state: 'unreadable',
      error: `${path} exceeds ${Math.round(limit / 1024)} KiB`,
    };
  if (regular) {
    // The contents API follows a link to a file and answers `file`, where
    // startup takes only a regular blob: the parent folder's entry says.
    const slash = path.lastIndexOf('/');
    const folder = slash < 0 ? '' : path.slice(0, slash);
    const listing = readJson(run, [
      'api',
      `${folder ? contentsPath(repo, folder) : `repos/${repo}/contents`}?ref=${encodeURIComponent(ref)}`,
    ]);
    if (!listing.ok || !Array.isArray(listing.data))
      return {
        state: 'unreadable',
        error: `${folder || 'the root'} is unreadable (${listing.ok ? 'not a folder' : listing.error})`,
      };
    const name = path.slice(slash + 1);
    const entry = listing.data.find(
      (item) => isPlainObject(item) && item.name === name,
    ) as Record<string, unknown> | undefined;
    if (entry?.type !== 'file')
      return {
        state: 'unreadable',
        error: `${path} is not a regular file (${typeof entry?.type === 'string' ? entry.type : 'not listed'})`,
      };
  }
  return { state: 'file', sha: read.data.sha, text: bytes.toString('utf8') };
}

/**
 * A project file's text checked as the factory checks it: the YAML options of
 * `loadProjectSnapshot`, then the schema and the checks across fields. With
 * `reject` (the default, as `crewmill init` and `project-cli.ts validate`
 * check a file) a field this factory does not know fails; with `ignore`, as
 * startup loads the default branch's file, it is left out and its object's
 * path returned in `ignored`.
 */
export function checkProjectText(
  text: string,
  repo: string,
  base: string,
  unknownFields: UnknownFields = 'reject',
):
  | { config: ProjectFile; ignored: string[]; warnings: string[]; error: null }
  | { config: null; error: string } {
  if (Buffer.byteLength(text) > MAX_PROJECT_FILE_BYTES)
    return { config: null, error: 'exceeds 256 KiB' };
  const document = parseDocument(text, { schema: 'core', uniqueKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) return { config: null, error: `invalid YAML: ${problem.code}` };
  let parsed: unknown;
  try {
    parsed = document.toJS({ maxAliasCount: 0 });
  } catch {
    return { config: null, error: 'uses unsupported YAML aliases' };
  }
  let config: ProjectFile;
  let ignored: string[];
  let warnings: string[];
  try {
    ({ config, ignored, warnings } = checkProjectData(
      parsed,
      base,
      unknownFields,
    ));
  } catch (error) {
    return { config: null, error: (error as Error).message };
  }
  if (config.product.repo.toLowerCase() !== repo.toLowerCase())
    return {
      config: null,
      error: `project.product.repo (${config.product.repo}) does not match ${repo}`,
    };
  return { config, ignored, warnings, error: null };
}

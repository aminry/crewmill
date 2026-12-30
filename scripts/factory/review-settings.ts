// A path alone never proves the review controls stayed put. Read ordinary
// blobs from immutable trees, never a patch, checkout or PR-supplied program.
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isScalar, parseDocument, visit } from 'yaml';
import type { Project } from './project.ts';
import type { Comparison } from './factory-merge.ts';
import { entryAt } from './github-entry.ts';
import { checkProjectData } from './project-file.ts';
import { MAX_PROJECT_FILE_BYTES } from './setup/github-read.ts';
import {
  PROJECT_CONFIG_PATH,
  safeProjectConfigEdit,
  type CompiledReviewPolicy,
} from './review-policy.ts';
import { json, type Runner } from './runner.ts';

type Read = (path: string) => unknown;
const SHA = /^[0-9a-f]{40}$/;

function projectBlob(read: Read, commit: string, branch: string) {
  if (!SHA.test(commit)) throw new Error('missing commit');
  const file = entryAt(
    (id) => read(`git/trees/${id}`) as { tree?: unknown; truncated?: unknown },
    commit,
    PROJECT_CONFIG_PATH,
  );
  if (file?.mode !== '100644' || !SHA.test(file.sha))
    throw new Error('missing regular file');
  const sha = file.sha;
  const blob = read(`git/blobs/${sha}`) as {
    sha: string;
    encoding: string;
    content: string;
    size: number;
  };
  if (
    !blob ||
    typeof blob.content !== 'string' ||
    !Number.isSafeInteger(blob.size) ||
    blob.size < 0 ||
    blob.sha !== sha ||
    blob.encoding !== 'base64' ||
    blob.size > MAX_PROJECT_FILE_BYTES
  )
    throw new Error('unexpected blob');
  const encoded = blob.content.replace(/\s/g, '');
  if (encoded.length !== Math.ceil(blob.size / 3) * 4)
    throw new Error('wrong encoded length');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== blob.size || bytes.toString('base64') !== encoded)
    throw new Error('incomplete blob');
  const doc = parseDocument(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    { schema: 'core', uniqueKeys: true },
  );
  if (doc.errors.length || doc.warnings.length) throw new Error('invalid YAML');
  visit(doc, (key, node) => {
    if (
      isAlias(node) ||
      (node && typeof node === 'object' && 'anchor' in node && node.anchor) ||
      (key === 'key' && (!isScalar(node) || typeof node.value !== 'string'))
    )
      throw new Error('unsupported YAML');
  });
  const raw = doc.toJS({ maxAliasCount: 0 }) as {
    usage?: Record<string, unknown>;
  };
  checkProjectData(structuredClone(raw), branch, 'reject');
  return raw;
}

export function factorySettingsOnly(
  repo: string,
  factory: Pick<Project, 'repo' | 'base'>,
  read: Read,
  head: string,
  change: Comparison,
) {
  return (
    repo.toLowerCase() === factory.repo.toLowerCase() &&
    settingsOnly(read, factory.base, head, change)
  );
}

function settingsOnly(
  read: Read,
  branch: string,
  head: string,
  change: Comparison,
): boolean {
  const base = change?.merge_base_commit?.sha;
  const files = change?.files;
  if (!Array.isArray(files)) return false;
  const [file] = files;
  if (
    !base ||
    !SHA.test(head) ||
    files.length !== 1 ||
    file?.filename !== PROJECT_CONFIG_PATH ||
    file.status !== 'modified' ||
    file.previous_filename !== undefined
  )
    return false;
  try {
    const before = projectBlob(read, base, branch);
    const after = projectBlob(read, head, branch);
    // Only existing numeric limits may vary. Compare the raw maps before
    // defaults or schema normalization can hide additions or deletions.
    for (const key of [
      'sessionPct',
      'weeklyPct',
      'secondSessionMarginPct',
      'weeklyPaceMarginPct',
    ]) {
      if (
        typeof before.usage?.[key] === 'number' &&
        typeof after.usage?.[key] === 'number'
      )
        after.usage[key] = before.usage[key];
    }
    return isDeepStrictEqual(before, after);
  } catch {
    // An unreadable commit, tree, blob or setting leaves the path rule in force.
    return false;
  }
}

// The collector and the review command start with paths. Re-read the same
// comparison the merge job and the check already have, pinned to this head.
export function provenSettings(
  run: Runner,
  factory: Pick<Project, 'repo' | 'base'>,
  repo: string,
  defaultBase: boolean,
  policy: CompiledReviewPolicy,
  paths: readonly string[],
  head: string,
) {
  if (
    repo.toLowerCase() !== factory.repo.toLowerCase() ||
    !policy.gateNeeded('g6')
  )
    return false;
  const read = (path: string) =>
    json(run, 'gh', ['api', `repos/${repo}/${path}`]);
  return safeProjectConfigEdit(policy, paths, false, head, {
    defaultBase,
    checkGuardedConfig: () => {
      const change = read(
        `compare/${encodeURIComponent(factory.base)}...${head}`,
      ) as Comparison;
      return !settingsOnly(read, factory.base, head, change);
    },
  });
}

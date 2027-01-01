import { protectedIndex } from '../role-reminders.ts';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { checkProjectData } from '../project-file.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { FACTORY } from '../project.ts';
import type { Runner } from '../runner.ts';
import type { Comparison } from '../factory-merge.ts';
const sha = (digit: string) => digit.repeat(40);
export const HEAD = sha('a');
const MAIN = sha('c');
export const path = '.factory/project.yml';
export const source = readFileSync(
  join(import.meta.dirname, '../../..', path),
  'utf8',
);
const { config } = checkProjectData(parse(source), 'main', 'reject');
export const policy = compiledReviewPolicy(config.review);
// Vitest installs the example policy. Compile the committed one but retain
// the harness repository, reviewer identities and queue metadata.
export const project = {
  ...FACTORY,
  reviewers: FACTORY.reviewers.map((reviewer, index) => ({
    ...reviewer,
    ...(index === 1 && protectedIndex(config)
      ? { exactHeadPath: config.task.areas }
      : {}),
    inDefault: policy.gateInDefault(index === 0 ? 'g5' : 'g6'),
    needed: policy.gateNeeded(index === 0 ? 'g5' : 'g6'),
  })),
};
export const ordinary = source.replace(
  /secondSessionMarginPct: (\d+)/,
  (_, value) => 'secondSessionMarginPct: ' + (value === '5' ? '6' : '5'),
);

export interface BlobOptions {
  mode?: string;
  truncated?: boolean;
  unreadable?: boolean;
  blob?: Record<string, unknown>;
}

export function settingsObjects(
  before: string,
  after: string,
  options: BlobOptions = {},
) {
  const objects: Record<string, unknown> = {};
  for (const [commit, directory, id, text] of [
    [MAIN, sha('d'), sha('f'), before],
    [HEAD, sha('e'), sha('b'), after],
  ] as const) {
    objects['git/trees/' + commit] = {
      truncated: false,
      tree: [
        { path: '.factory', type: 'tree', mode: '040000', sha: directory },
      ],
    };
    objects['git/trees/' + directory] = {
      truncated: options.truncated ?? false,
      tree: [{ path: 'project.yml', mode: options.mode ?? '100644', sha: id }],
    };
    if (!options.unreadable)
      objects['git/blobs/' + id] = {
        sha: id,
        encoding: 'base64',
        size: Buffer.byteLength(text),
        content: Buffer.from(text).toString('base64'),
        ...options.blob,
      };
  }
  return objects;
}

export const settingsChange: Comparison = {
  status: 'ahead',
  behind_by: 0,
  merge_base_commit: { sha: MAIN },
  base_commit: { sha: MAIN },
  files: [{ filename: path, status: 'modified', additions: 1, deletions: 1 }],
};

export function settingsReads(repo: string, base: string, after = ordinary) {
  const objects = settingsObjects(source, after);
  const calls: string[] = [];
  const run: Runner = (_, args) => {
    const route = args[1]?.slice(('repos/' + repo + '/').length) ?? '';
    calls.push(route);
    const json = route.startsWith('pulls/')
      ? route.includes('/files?')
        ? settingsChange.files
        : { head: { sha: HEAD }, base: { ref: base } }
      : route === 'compare/' + FACTORY.base + '...' + HEAD
        ? settingsChange
        : objects[route];
    return { code: 0, stdout: JSON.stringify(json), stderr: '' };
  };
  return { run, calls };
}

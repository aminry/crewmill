import type { CheckRequestSettings } from '../project-types.ts';
import { PRODUCT } from '../project.ts';
import type { RunResult, Runner } from '../runner.ts';

/** Requested checks whose source files are everything under `src/`. */
export const recheckSettings: CheckRequestSettings = {
  kind: 'label',
  label: 'run-heavy',
  checks: ['Pre-queue checks'],
  sourcePaths: [{ source: '^src/', flags: '' }],
};

interface ChangedFile {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  previous_filename?: string;
}

const ok = (value: unknown): RunResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});
const failed: RunResult = { code: 1, stdout: '', stderr: 'HTTP 502' };

/**
 * The base branch's history as GitHub answers it: its head ref, its commit
 * list and each commit's files. `wrap` answers those reads and passes every
 * other call on.
 */
export function baseHistory(firstAt: string) {
  const commits: {
    sha: string;
    parent?: string;
    date: string;
    files: ChangedFile[];
  }[] = [];
  const world = {
    /** The head ref and the commit list cannot be read. */
    unreadable: false,
    /** Commits whose files cannot be read. */
    unreadableFiles: new Set<string>(),
    failedPage: 0,
    common: '',
    checkoutHead: '',
    checkoutBase: '',
    unreadableLog: false,
    merge: 'a'.repeat(40),

    reads: 0,
  };
  const land = (date: string, files: ChangedFile[]) => {
    const sha = `b${String(commits.length).padStart(39, '0')}`;
    commits.push({ sha, parent: commits.at(-1)?.sha, date, files });
    return sha;
  };
  land(firstAt, []);
  const rename = (from: string, to: string): ChangedFile => ({
    filename: to,
    status: 'renamed',
    previous_filename: from,
  });
  const repo = `repos/${PRODUCT.repo}`;
  const answer = (args: string[]): RunResult | undefined => {
    const endpoint = args.find((arg) => arg.startsWith('repos/'));
    if (endpoint === `${repo}/git/ref/heads/${PRODUCT.base}`)
      return world.unreadable
        ? failed
        : ok({ object: { sha: commits.at(-1)!.sha } });
    if (endpoint?.startsWith(`${repo}/commits?sha=`)) {
      world.reads++;
      if (world.unreadable) return failed;
      const from = new URLSearchParams(endpoint.split('?')[1]).get('sha');
      const end = commits.findIndex(({ sha }) => sha === from);
      return ok(
        commits
          .slice(Math.max(0, end - 99), end + 1)
          .reverse()
          .map(({ sha, parent, date }) => ({
            sha,
            parents: parent ? [{ sha: parent }] : [],
            commit: { committer: { date } },
          })),
      );
    }
    if (
      endpoint?.startsWith(`${repo}/actions/jobs/`) &&
      endpoint.endsWith('/logs')
    )
      return world.unreadableLog
        ? failed
        : {
            code: 0,
            stderr: '',
            stdout: `2026-12-12T08:00:00Z * [new ref]   ${world.merge} -> pull/${Number(endpoint.split('/').at(-2))}/merge`,
          };
    if (endpoint === `${repo}/git/commits/${world.merge}`)
      return ok({
        sha: world.merge,
        parents: [
          { sha: world.checkoutBase || commits[0]!.sha },
          { sha: world.checkoutHead },
        ],
      });
    if (endpoint?.startsWith(`${repo}/compare/`))
      return ok({
        merge_base_commit: { sha: world.common || commits[0]!.sha },
      });
    const one = commits.find(
      ({ sha }) => endpoint?.split('?')[0] === `${repo}/commits/${sha}`,
    );
    if (one) {
      world.reads++;
      const page = Number(
        new URLSearchParams(endpoint?.split('?')[1]).get('page') ?? 1,
      );
      return world.unreadableFiles.has(one.sha) || page === world.failedPage
        ? failed
        : ok({
            sha: one.sha,
            files: one.files.slice((page - 1) * 100, page * 100),
          });
    }
    return undefined;
  };
  const wrap =
    (run: Runner): Runner =>
    (command, args, options) =>
      answer(args) ?? run(command, args, options);
  return { world, land, rename, wrap, head: () => commits.at(-1)!.sha };
}

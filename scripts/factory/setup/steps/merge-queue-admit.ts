// The merge-queue setup step's test admission: the open test pull request of a
// test branch, admitted to GitHub's merge queue as the merge job admits a head
// (the GitHub engine's `enqueuePullRequest` at the head it read). The step
// plans it as a command, since the pull request exists only once the same
// apply has opened it; it admits nothing but a pull request from that branch
// whose only change is the test's marker file.
//
//   node merge-queue-admit.ts <owner/repo> <base> <branch>
import { isEntryPoint } from '../../entry-point.ts';
import { createGitHubEngine } from '../../merge-queue/github.ts';
import { DEFAULT_GITHUB_QUEUE_PREFIX } from '../../project-defaults.ts';
import { realRunner, type Runner } from '../../runner.ts';
import { isPlainObject, readJson } from '../github-read.ts';
import { flattenPages } from './github-settings.ts';
import { TEST_MARKER_PATH } from './merge-queue-edits.ts';
import { TEST_BRANCH_PREFIX } from './merge-queue-read.ts';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TEST_BRANCH = new RegExp(`^${TEST_BRANCH_PREFIX}[0-9a-f]{12}$`);

/** Admit the test branch's pull request to GitHub's merge queue; the error, or null once it is held. */
export function admitTestPull(
  run: Runner,
  repo: string,
  base: string,
  branch: string,
): string | null {
  if (!REPO.test(repo)) return `${repo.slice(0, 80)} is not owner/name`;
  if (!TEST_BRANCH.test(branch))
    return `${branch.slice(0, 80)} is not a test branch of the merge queue step`;
  const [owner] = repo.split('/');
  const pulls = readJson(run, [
    'api',
    `repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`,
  ]);
  if (!pulls.ok) return `the test pull request is unreadable (${pulls.error})`;
  const open = Array.isArray(pulls.data)
    ? pulls.data.filter(
        (row) =>
          isPlainObject(row) &&
          isPlainObject(row.head) &&
          row.head.ref === branch &&
          isPlainObject(row.head.repo) &&
          typeof row.head.repo.full_name === 'string' &&
          row.head.repo.full_name.toLowerCase() === repo.toLowerCase(),
      )
    : [];
  if (open.length !== 1)
    return `${open.length} open pull requests come from ${branch}, not one`;
  const pull = open[0] as { number: unknown; head: { sha: unknown } };
  if (typeof pull.number !== 'number' || typeof pull.head.sha !== 'string')
    return 'the test pull request is unreadable (unexpected response)';
  const number = pull.number;
  const head = pull.head.sha;

  const files = readJson(run, [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/pulls/${number}/files?per_page=100`,
  ]);
  const changed = files.ok ? flattenPages(files.data) : null;
  if (!changed)
    return `the files of #${number} are unreadable (${files.ok ? 'unexpected response' : files.error})`;
  // Only the marker, added or edited in place: a rename onto its path would
  // land the deletion of the file it came from.
  const onlyMarker =
    changed.length === 1 &&
    isPlainObject(changed[0]) &&
    changed[0].filename === TEST_MARKER_PATH &&
    (changed[0].status === 'added' || changed[0].status === 'modified') &&
    changed[0].previous_filename === undefined;
  if (!onlyMarker)
    return `#${number} changes more than ${TEST_MARKER_PATH}, so it is not the step's test`;

  const admitted = createGitHubEngine({
    repo,
    base,
    config: { engine: 'github', branchPrefix: DEFAULT_GITHUB_QUEUE_PREFIX },
    requiredChecks: [],
    run,
  }).admit({ repo, number, head, base }, head);
  if (admitted.kind === 'queued' || admitted.kind === 'landed') return null;
  return admitted.kind === 'moved'
    ? `#${number} was not admitted: ${admitted.reason}`
    : `#${number} was not admitted: ${admitted.error}`;
}

if (isEntryPoint(import.meta.url)) {
  const [repo = '', base = '', branch = ''] = process.argv.slice(2);
  const error = admitTestPull(realRunner, repo, base, branch);
  if (error) {
    process.stderr.write(`merge queue test: ${error}\n`);
    process.exitCode = 1;
  } else
    process.stdout.write(
      `merge queue test: ${branch} is in GitHub's merge queue\n`,
    );
}

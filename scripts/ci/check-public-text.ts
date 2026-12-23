// Fail a factory pull request whose title, body or commit messages name a
// project (project-names-policy.json): the factory's repository is public, and
// a squash lands the title and body in main's history. Project evidence stays
// in that project's own issues (AGENTS.md).
//
// Reads the pull request now rather than from the event, so a re-run reads the
// current text (GITHUB_REPOSITORY, PULL_REQUEST, GITHUB_TOKEN, GITHUB_API_URL).
// It imports nothing outside Node, so it runs before any package is installed.
import { realpathSync } from 'node:fs';
import process from 'node:process';
import { publicTextMatches } from './project-names.ts';

export interface PublicText {
  title: string;
  body: string;
  commits: { sha: string; message: string }[];
}

/** One line per place that names a project, empty when the text is clean. */
export function publicTextProblems({
  title,
  body,
  commits,
}: PublicText): string[] {
  const places: [string, string][] = [
    ['the title', title],
    ['the body', body],
    ...commits.map(
      ({ sha, message }) =>
        [`commit ${sha.slice(0, 8)}'s message`, message] as [string, string],
    ),
  ];
  return places.flatMap(([place, text]) => {
    const found = publicTextMatches(text);
    return found.length
      ? [`${place} names a project (${found.length} match(es))`]
      : [];
  });
}

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

async function read<T>(path: string): Promise<{ value: T; next?: string }> {
  const response = await fetch(path, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${required('GITHUB_TOKEN')}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!response.ok)
    throw new Error(
      `Reading ${new URL(path).pathname} failed: ${response.status} ${response.statusText}`,
    );
  const next = /<([^>]+)>;\s*rel="next"/.exec(
    response.headers.get('link') ?? '',
  )?.[1];
  return { value: (await response.json()) as T, ...(next ? { next } : {}) };
}

interface CommitEntry {
  sha: string;
  commit: { message: string };
}

async function pullRequestText(): Promise<PublicText> {
  const repository = required('GITHUB_REPOSITORY');
  const number = required('PULL_REQUEST');
  if (!/^[1-9]\d*$/.test(number))
    throw new Error(`PULL_REQUEST is not a number: ${number}`);
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const pull = await read<{
    title?: string;
    body?: string | null;
    commits?: number;
  }>(`${api}/repos/${repository}/pulls/${number}`);
  const commits: PublicText['commits'] = [];
  let page: string | undefined =
    `${api}/repos/${repository}/pulls/${number}/commits?per_page=100`;
  while (page) {
    const listed: { value: CommitEntry[]; next?: string } =
      await read<CommitEntry[]>(page);
    for (const { sha, commit } of listed.value)
      commits.push({ sha, message: commit.message });
    page = listed.next;
  }
  // GitHub lists at most 250 of a pull request's commits.
  if (
    typeof pull.value.commits === 'number' &&
    commits.length !== pull.value.commits
  )
    throw new Error(
      `GitHub listed ${commits.length} of the pull request's ${pull.value.commits} commits, so not every message could be read.`,
    );
  return {
    title: pull.value.title ?? '',
    body: pull.value.body ?? '',
    commits,
  };
}

async function main() {
  const problems = publicTextProblems(await pullRequestText());
  for (const problem of problems)
    console.log(
      `::error::${problem}. The factory's repository is public: describe the change as a capability any project could use, and keep a project's evidence in its own issues.`,
    );
  if (problems.length) process.exitCode = 1;
  else console.log('The title, body and commit messages name no project.');
}

// Node resolves symlinks in the module's path but not in argv[1].
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  main().catch((error: unknown) => {
    console.log(
      `::error::${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}

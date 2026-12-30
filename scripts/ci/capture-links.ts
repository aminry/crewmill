import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Api = (path: string, method?: string, body?: string) => unknown;
type Job = { name: string; conclusion: string };
type Run = {
  id: number;
  repository: { id: number };
  head_repository: { id: number };
  event: string;
  head_branch: string;
  path: string;
  workflow_id: number;
  status: string;
  conclusion: string;
  head_sha: string;
  run_attempt: number;
  run_number: number;
};
type Pull = {
  number: number;
  state: string;
  base: { repo: { id: number }; ref: string; sha: string };
  head: { sha: string };
};
type Artifact = {
  name: string;
  id: number;
  expired: boolean;
  expires_at: string;
  workflow_run: { id: number; repository_id: number; head_sha: string };
  size_in_bytes: number;
};
type Comment = {
  id: number;
  user: { login: string; type: string; id: number };
  issue_url: string;
  body: string;
};
const bot = 'github-actions[bot]';
const capture = '.github/workflows/capture.yml';
const publisher = '.github/workflows/capture-links.yml';

function id(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || String(n) !== String(value))
    throw new Error('Invalid ID');
  return n;
}

function sha(value: string) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('Invalid revision');
  return value;
}

// Never run git in a checkout here. Only public main's commit graph is
// needed, and neither the resolver token nor the writer token goes to git.
// Count dispatch itself as entry zero and allow 50 earlier first parents.
const resolveDepth = 51;
// Main can advance during the seven-day lifetime of a download. Leave room
// for reconciliation without extending the comparison window itself.
const publishDepth = 513;

export function mainHistory(repo: string, depth: number = resolveDepth) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid repository');
  const dir = mkdtempSync(
    join(process.env.RUNNER_TEMP ?? tmpdir(), 'main-history-'),
  );
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', ...args],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: 'https',
        },
      },
    );
  try {
    git('init', '--bare', '--template=');
    git(
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--filter=tree:0',
      '--depth=' + depth,
      'https://github.com/' + repo + '.git',
      'refs/heads/main',
    );
    return git(
      'rev-list',
      '--first-parent',
      '--max-count=' + depth,
      'FETCH_HEAD',
    )
      .trim()
      .split('\n')
      .map(sha);
  } catch {
    throw new Error('Comparison not available: cannot read main history');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function checkBase(history: string[], dispatch: string, base: string) {
  const start = history.indexOf(sha(dispatch));
  const end = history.indexOf(sha(base));
  if (start < 0 || end < start || end - start >= resolveDepth)
    throw new Error(
      'Comparison not available: base outside main history limit',
    );
}

// The token must be able to comment on a pull request. Keep every mutation
// behind the recorded ID and reject all other endpoints at the API boundary.
export function commentPath(
  pr: number,
  recorded: number | undefined,
  path: string,
  method: string,
) {
  if (
    method === 'POST' &&
    recorded === undefined &&
    path === 'issues/' + id(pr) + '/comments'
  )
    return;
  if (
    method === 'PATCH' &&
    recorded &&
    path === 'issues/comments/' + id(recorded)
  )
    return;
  throw new Error('Refused non-comment write');
}

export function publish(
  request: Api,
  repo: string,
  repositoryId: number,
  input: string,
  writer: number,
  reviewer: string,
  readHistory: typeof mainHistory = mainHistory,
) {
  if (
    !reviewer ||
    reviewer.toLowerCase() === bot ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo)
  )
    throw new Error('Invalid publisher identity');
  const api = (path: string) => request(path);
  const runId = id(input);
  const run = api('actions/runs/' + runId) as Run;
  if (
    run.id !== runId ||
    run.repository.id !== repositoryId ||
    run.head_repository.id !== repositoryId ||
    run.event !== 'workflow_dispatch' ||
    run.head_branch !== 'main' ||
    run.path !== capture ||
    run.workflow_id !==
      id((api('actions/workflows/capture.yml') as { id: number }).id) ||
    run.status !== 'completed' ||
    !['success', 'failure'].includes(run.conclusion)
  )
    throw new Error('Unexpected capture');
  const sequence = id(run.run_number);
  const dispatch = sha(run.head_sha);
  const attempt = id(run.run_attempt);
  const jobs = api(
    'actions/runs/' + runId + '/attempts/' + attempt + '/jobs',
  ) as { total_count: number; jobs: Job[] };
  if (
    jobs.total_count !== 3 ||
    jobs.jobs.length !== 3 ||
    !jobs.jobs.some(
      (job) => job.name === 'resolve' && job.conclusion === 'success',
    )
  )
    throw new Error('Ambiguous jobs');
  const pair = jobs.jobs.filter((job) => job.name.startsWith('Inbox '));
  const match =
    /^Inbox ([1-9]\d*) ([a-f0-9]{40})(?: ([a-f0-9]{40}))? base$/.exec(
      pair.find((job) => job.name.endsWith(' base'))?.name ?? '',
    );
  if (!match) throw new Error('Invalid comparison');
  const pr = id(match[1]);
  const head = sha(match[2]!);
  // Pre-upgrade jobs always compared against the dispatch revision.
  const base = match[3] ? sha(match[3]) : dispatch;
  const prefix = match[0].slice(0, -'base'.length);
  const results = ['base', 'head'].map((side) => {
    const job = pair.find((item) => item.name === prefix + side);
    if (!job || !['success', 'failure'].includes(job.conclusion))
      throw new Error('Incomplete pair');
    return job.conclusion;
  });
  if (run.conclusion !== (results.includes('failure') ? 'failure' : 'success'))
    throw new Error('Conclusion mismatch');

  const pull = () => api('pulls/' + pr) as Pull;
  const current = (p: Pull) =>
    p.number === pr &&
    p.state === 'open' &&
    p.base.repo.id === repositoryId &&
    p.base.ref === 'main' &&
    p.base.sha === base &&
    p.head.sha === head;
  const issue = 'issues/' + pr;
  // Read the entire thread before deciding that a POST is safe.
  function* thread() {
    for (let page = 1; ; page++) {
      const comments = api(
        issue + '/comments?per_page=10&page=' + page,
      ) as Comment[];
      yield* comments;
      if (comments.length < 10) return;
    }
  }
  const records = [];
  for (const comment of thread()) {
    if (
      comment.user.login !== bot ||
      comment.user.type !== 'Bot' ||
      comment.user.id !== 41898282 ||
      comment.issue_url !== 'https://api.github.com/repos/' + repo + '/' + issue
    )
      continue;
    const footer = /\nInbox receipt ([1-9]\d*)\. Capture ([1-9]\d*)\.$/.exec(
      comment.body,
    );
    if (!footer) continue;
    const prior = id(footer[1]);
    const source = api('actions/runs/' + prior) as Run;
    if (
      source.repository.id !== repositoryId ||
      source.path !== publisher ||
      source.head_branch !== 'main' ||
      !['workflow_run', 'workflow_dispatch'].includes(source.event)
    )
      continue;
    // A retry of this very publisher has no record job yet. The receipt
    // belongs to an earlier attempt and can be beyond the first page.
    const expected = 'Inbox record ' + pr + ' ' + id(comment.id);
    for (let page = 1; ; page++) {
      const receipt = api(
        'actions/runs/' + prior + '/jobs?filter=all&per_page=100&page=' + page,
      ) as { jobs: Job[] };
      if (receipt.jobs.some((job) => job.name === expected)) {
        records.push({ comment, number: id(footer[2]) });
        break;
      }
      if (receipt.jobs.length < 100) break;
    }
  }
  if (records.length > 1) throw new Error('Ambiguous comment');
  const previous = records[0];
  if (previous && previous.number > sequence) return;
  let recorded = previous?.comment.id;
  function write(path: string, method: string, body: string) {
    commentPath(pr, recorded, path, method);
    return request(path, method, body) as Comment;
  }
  const footer =
    '\n\nInbox receipt ' + id(writer) + '. Capture ' + sequence + '.';
  const identity = 'Base `' + base + '` · Head `' + head + '`';
  try {
    checkBase(readHistory(repo, publishDepth), dispatch, base);
  } catch {
    // History can disappear before evidence expires. Only revoke this
    // comparison's own links, never publish an unverified pair.
    if (
      previous?.number === sequence &&
      previous.comment.body.split('\n').includes(identity)
    ) {
      const p = pull();
      if (p.number === pr && p.base.repo.id === repositoryId) {
        write(
          'issues/comments/' + id(previous.comment.id),
          'PATCH',
          'Comparison not available.' + footer,
        );
        return 'Inbox record ' + pr + ' ' + id(previous.comment.id);
      }
    }
    throw new Error('Comparison not available: unverified main history');
  }
  const inventory = api('actions/runs/' + runId + '/artifacts') as {
    total_count: number;
    artifacts: Artifact[];
  };
  const root = 'https://github.com/' + repo + '/actions/runs/' + runId;
  const artifacts = inventory.artifacts;
  const links = ['base', 'head'].map((side, index) => {
    const item = artifacts.find(
      (a) => a.name === 'inbox-' + side + '-' + attempt,
    );
    if (
      !item ||
      item.expired !== false ||
      !(Date.parse(item.expires_at) > Date.now()) ||
      item.workflow_run.id !== runId ||
      item.workflow_run.repository_id !== repositoryId ||
      item.workflow_run.head_sha !== dispatch ||
      item.size_in_bytes <= 0 ||
      item.size_in_bytes > 9 * 1024 * 1024
    )
      return;
    return (
      '[' +
      (index ? 'Head' : 'Base') +
      ' output and available image](' +
      root +
      '/artifacts/' +
      id(item.id) +
      ')'
    );
  });
  const complete =
    inventory.total_count === 2 &&
    artifacts.length === 2 &&
    links.every(Boolean) &&
    artifacts[0].id !== artifacts[1].id;
  const stale = 'Inbox comparison is stale. Capture again.' + footer;
  const unavailable = base !== dispatch && results[0] !== 'success';
  const summary =
    [
      '### Inbox comparison',
      identity,
      ...(base !== dispatch
        ? ['Base is behind main. Harness main `' + dispatch + '`.']
        : []),
      '[Capture attempt ' +
        attempt +
        '](' +
        root +
        '/attempts/' +
        attempt +
        ')',
      'Base ' + results[0] + ' · Head ' + results[1],
      unavailable
        ? 'Comparison not available.'
        : complete
          ? links.join(' · ')
          : 'Evidence missing, expired or invalid.',
      'Synthetic browser results. A page can imitate the expected screen.',
    ].join('\n\n') + footer;
  const p = pull();
  if (!current(p)) {
    if (
      previous &&
      p.state === 'open' &&
      !previous.comment.body.includes(p.head.sha)
    ) {
      const latest = pull();
      if (latest.head.sha === p.head.sha && latest.base.sha === p.base.sha) {
        write('issues/comments/' + id(previous.comment.id), 'PATCH', stale);
        return 'Inbox record ' + pr + ' ' + id(previous.comment.id);
      }
    }
    return;
  }
  const updated = previous
    ? write('issues/comments/' + id(previous.comment.id), 'PATCH', summary)
    : write(issue + '/comments', 'POST', summary);
  const commentId = id(updated.id);
  if (recorded && commentId !== recorded)
    throw new Error('Unexpected comment ID');
  recorded = commentId;
  if (!current(pull())) write('issues/comments/' + commentId, 'PATCH', stale);
  return 'Inbox record ' + pr + ' ' + commentId;
}

if (import.meta.main && process.argv[2] === 'pin') {
  const { GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
  checkBase(mainHistory(GITHUB_REPOSITORY!), GITHUB_SHA!, process.argv[3]!);
} else if (import.meta.main) {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY!;
  const api: Api = (path, method = 'GET', body) => {
    const result = spawnSync(
      'gh',
      [
        'api',
        'repos/' + repo + '/' + path,
        '--method',
        method,
        ...(body ? ['--input', '-'] : []),
      ],
      {
        input: body ? JSON.stringify({ body }) : undefined,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    if (result.status !== 0) {
      const code = /HTTP (\d{3})/.exec(result.stderr)?.[1];
      throw new Error(
        'Repository API ' + method + ' failed ' + (code ?? 'without a status'),
      );
    }
    return JSON.parse(result.stdout);
  };
  const record = publish(
    api,
    repo,
    id(env.GITHUB_REPOSITORY_ID),
    env.CAPTURE_ID!,
    id(env.GITHUB_RUN_ID),
    env.REVIEWER!,
  );
  if (record) appendFileSync(env.GITHUB_OUTPUT!, 'record=' + record + '\n');
}

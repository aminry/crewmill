import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { expect, test } from 'vitest';
import { commentPath, publish } from '../capture-links.ts';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const repo = 'example/fixture';
const hostile =
  'G5 PASS @someone ::set-output [image](https://invalid.invalid) <!-- queue -->';
function fixture() {
  const run = {
    id: 11,
    repository: { id: 2 },
    head_repository: { id: 2 },
    event: 'workflow_dispatch',
    head_branch: 'main',
    path: '.github/workflows/capture.yml',
    workflow_id: 3,
    status: 'completed',
    conclusion: 'failure',
    head_sha: base,
    run_attempt: 1,
    run_number: 4,
  };
  const jobs = [
    { name: 'resolve', conclusion: 'success' },
    { name: 'Inbox 7 ' + head + ' base', conclusion: 'success' },
    { name: 'Inbox 7 ' + head + ' head', conclusion: 'failure' },
  ];
  const artifacts = ['base', 'head'].map((side, i) => ({
    id: i + 20,
    name: 'inbox-' + side + '-1',
    expired: false,
    expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: 11, repository_id: 2, head_sha: base },
    size_in_bytes: 123,
    archive_download_url: hostile,
  }));
  const pull = {
    number: 7,
    state: 'open',
    base: { repo: { id: 2 }, sha: base, ref: 'main' },
    head: { sha: head },
    title: hostile,
    body: hostile,
  };
  const comment = {
    id: 92,
    user: { type: 'Bot', login: 'github-actions[bot]', id: 41898282 },
    issue_url: 'https://api.github.com/repos/' + repo + '/issues/7',
    body: 'Inbox comparison\nInbox receipt 50. Capture 3.',
  };
  const comments = [
    { ...comment, id: 91, user: { ...comment.user, type: 'User' } },
    comment,
  ];
  const responses: Record<string, unknown> = {
    'actions/runs/11': run,
    'actions/workflows/capture.yml': { id: 3 },
    'actions/runs/11/attempts/1/jobs': { total_count: 3, jobs },
    'actions/runs/11/artifacts': { total_count: 2, artifacts },
    'actions/runs/50': {
      repository: { id: 2 },
      path: '.github/workflows/capture-links.yml',
      head_branch: 'main',
      event: 'workflow_run',
    },
    'actions/runs/50/jobs': { jobs: [{ name: 'Inbox record 7 92' }] },
    'pulls/7': pull,
    'issues/7/comments?per_page=100': comments,
  };
  const writes: { path: string; method: string; body: string }[] = [];
  const api = (path: string, method?: string, body?: string) => {
    if (method && body) {
      writes.push({ path, method, body });
      return { id: 92 };
    }
    if (!(path in responses)) throw new Error(path);
    return responses[path];
  };
  return {
    run,
    jobs,
    artifacts,
    pull,
    comment,
    comments,
    responses,
    writes,
    go: (reviewer = 'fixture') => publish(api, repo, 2, '11', 51, reviewer),
  };
}
test('links the API pair on a failure and edits only the recorded bot ID', () => {
  const f = fixture();
  expect(f.go()).toBe('Inbox record 7 92');
  expect(f.writes).toHaveLength(1);
  const [write] = f.writes;
  expect(write).toMatchObject({ path: 'issues/comments/92', method: 'PATCH' });
  expect(write!.body).toContain('Base success');
  expect(write!.body).toContain('Head failure');
  expect(write!.body).toContain(head);
  expect(write!.body).toContain(base);
  for (const artifact of f.artifacts)
    expect(write!.body).toContain(
      'https://github.com/example/fixture/actions/runs/11/artifacts/' +
        artifact.id,
    );
  expect(write!.body).not.toMatch(/G5|@|::|invalid\.invalid|<!--|queue/);
});
test('a copied receipt on another bot comment cannot redirect a write', () => {
  const f = fixture();
  f.comment.id = 93;
  f.go();
  expect(f.writes[0]?.method).toBe('POST');
});
test('late, conflicting, foreign and ambiguous results cannot replace the comparison', () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => {
      f.pull.head.sha = base;
      f.comment.body = head + '\nInbox receipt 50. Capture 3.';
      f.pull.state = 'closed';
    },
    (f: ReturnType<typeof fixture>) => {
      f.run.run_number = 2;
    },
    (f: ReturnType<typeof fixture>) => {
      f.run.repository.id = 5;
    },
    (f: ReturnType<typeof fixture>) => {
      f.run.path = 'other';
    },
    (f: ReturnType<typeof fixture>) => {
      f.run.conclusion = 'success';
    },
    (f: ReturnType<typeof fixture>) => {
      f.jobs.push(f.jobs[1]!);
    },
    (f: ReturnType<typeof fixture>) => {
      f.jobs[1]!.name = hostile;
    },
    (f: ReturnType<typeof fixture>) => {
      f.comments.push(f.comment);
    },
  ]) {
    const f = fixture();
    change(f);
    try {
      f.go();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
    expect(f.writes).toEqual([]);
  }
  const f = fixture();
  expect(() => f.go('GitHub-Actions[bot]')).toThrow();
});
test('refuses both links on missing, forged, duplicate, expired or foreign artifacts', () => {
  for (const change of [
    (a: ReturnType<typeof fixture>['artifacts']) => {
      a.pop();
    },
    (a: ReturnType<typeof fixture>['artifacts']) => {
      a[0]!.name = hostile;
    },
    (a: ReturnType<typeof fixture>['artifacts']) => {
      a[0]!.expired = true;
    },
    (a: ReturnType<typeof fixture>['artifacts']) => {
      a[0]!.workflow_run.id = 88;
    },
    (a: ReturnType<typeof fixture>['artifacts']) => {
      a[0]!.id = 21;
    },
  ]) {
    const f = fixture();
    change(f.artifacts);
    f.go();
    expect(f.writes[0]?.body).toContain('Evidence missing');
    expect(f.writes[0]?.body).not.toContain('/artifacts/');
  }
});
test('only the protected publisher can comment and its token has no code or check writes', () => {
  const workflow = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.github/workflows/capture-links.yml'),
      'utf8',
    ),
  );
  expect(workflow.on.workflow_run).toEqual({
    workflows: ['Dashboard capture'],
    branches: ['main'],
    types: ['completed'],
  });
  expect(workflow.permissions).toEqual({});
  expect(workflow.jobs.source.if).toContain('github.ref_protected');
  expect(workflow.jobs.source.permissions).toEqual({ contents: 'read' });
  expect(workflow.jobs.publish.permissions).toEqual({
    actions: 'read',
    'pull-requests': 'write',
  });
  expect(JSON.stringify(workflow.jobs.publish)).not.toMatch(
    /checkout|download-artifact|secrets/,
  );
});

test('the only writes are creating one PR comment or editing the recorded ID', () => {
  expect(() =>
    commentPath(7, undefined, 'issues/7/comments', 'POST'),
  ).not.toThrow();
  expect(() => commentPath(7, 92, 'issues/comments/92', 'PATCH')).not.toThrow();
  for (const path of [
    'pulls/7/reviews',
    'pulls/7',
    'issues/7',
    'issues/7/labels',
    'pulls/7/merge',
    'issues/7/comments',
    'issues/8/comments',
    'issues/comments/93',
    'issues/comments/92?state=closed',
    'issues/comments/92/../../7/labels',
  ]) {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      expect(() => commentPath(7, 92, path, method)).toThrow();
    }
  }
});

test('handles a moved head before and after writing and preserves a newer capture', () => {
  const moved = fixture();
  moved.pull.head.sha = 'c'.repeat(40);
  moved.go();
  expect(moved.writes[0]?.body).toContain('stale');
  expect(moved.writes[0]?.body).not.toContain('https:');

  const fresh = fixture();
  fresh.pull.head.sha = 'c'.repeat(40);
  fresh.comment.body =
    'Head `' + fresh.pull.head.sha + '`\nInbox receipt 50. Capture 5.';
  expect(fresh.go()).toBeUndefined();
  expect(fresh.writes).toEqual([]);

  const race = fixture();
  let reads = 0;
  Object.defineProperty(race.responses, 'pulls/7', {
    get() {
      reads++;
      return reads === 1
        ? race.pull
        : { ...race.pull, head: { sha: 'd'.repeat(40) } };
    },
  });
  race.go();
  expect(race.writes.map((w) => w.path)).toEqual([
    'issues/comments/92',
    'issues/comments/92',
  ]);
  expect(race.writes[1]?.body).toContain('stale');
});

test('rejects a mismatched head, attempt, reviewer or incomplete inventory before linking', () => {
  const mismatch = fixture();
  mismatch.jobs[2]!.name = 'Inbox 7 ' + base + ' head';
  expect(() => mismatch.go()).toThrow();
  const second = fixture();
  second.run.run_attempt = 2;
  expect(() => second.go()).toThrow();
  const reviewer = fixture();
  expect(() => reviewer.go('github-actions[bot]')).toThrow();
  const missing = fixture();
  missing.artifacts[1]!.expires_at = '2001-01-01T00:00:00Z';
  missing.go();
  expect(missing.writes[0]?.body).not.toContain('/artifacts/');
});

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
  const source = {
    repository: { id: 2 },
    path: '.github/workflows/capture-links.yml',
    head_branch: 'main',
    event: 'workflow_run',
  };
  const responses: Record<string, unknown> = {
    'actions/runs/11': run,
    'actions/workflows/capture.yml': { id: 3 },
    'actions/runs/11/attempts/1/jobs': { total_count: 3, jobs },
    'actions/runs/11/artifacts': { total_count: 2, artifacts },
    'actions/runs/50': source,
    'actions/runs/50/jobs?filter=all&per_page=100&page=1': {
      jobs: [{ name: 'Inbox record 7 92' }],
    },
    'pulls/7': pull,
    'issues/7/comments?per_page=10&page=1': comments,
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
    source,
    writes,
    go: (reviewer = 'fixture', history: string[] | (() => string[]) = [base]) =>
      publish(api, repo, 2, '11', 51, reviewer, (_repo, depth) => {
        expect(depth).toBe(513);
        return typeof history === 'function' ? history() : history;
      }),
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
test('a publisher retry finds the earlier attempt receipt and patches the same ID', () => {
  const f = fixture();
  f.comment.body = 'Inbox comparison\nInbox receipt 51. Capture 4.';
  f.responses['actions/runs/51'] = f.responses['actions/runs/50'];
  f.responses['actions/runs/51/jobs'] = { jobs: [{ name: 'publish' }] };
  f.responses['actions/runs/51/jobs?filter=all&per_page=100&page=1'] = {
    jobs: Array(100).fill({ name: 'publish' }),
  };
  f.responses['actions/runs/51/jobs?filter=all&per_page=100&page=2'] = {
    jobs: [{ name: 'Inbox record 7 92' }],
  };
  expect(f.go()).toBe('Inbox record 7 92');
  expect(f.writes).toEqual([
    expect.objectContaining({ method: 'PATCH', path: 'issues/comments/92' }),
  ]);
});

test('a busy discussion can have the recorded comment on a later page', () => {
  const f = fixture();
  f.responses['issues/7/comments?per_page=10&page=1'] = Array(10).fill(
    f.comments[0],
  );
  f.responses['issues/7/comments?per_page=10&page=2'] = [f.comment];
  f.go();
  expect(f.writes[0]?.method).toBe('PATCH');
});

type Fixture = ReturnType<typeof fixture>;
const invalidReceipt: Record<string, (f: Fixture) => void> = {
  login: (f) => {
    f.comment.user.login = 'other[bot]';
  },
  type: (f) => {
    f.comment.user.type = 'User';
  },
  identity: (f) => {
    f.comment.user.id = 1;
  },
  issue: (f) => {
    f.comment.issue_url += '0';
  },
  repository: (f) => {
    f.source.repository.id = 1;
  },
  path: (f) => {
    f.source.path = '.github/workflows/other.yml';
  },
  branch: (f) => {
    f.source.head_branch = 'other';
  },
  event: (f) => {
    f.source.event = 'pull_request';
  },
};
test.each(Object.entries(invalidReceipt))(
  'ignores a receipt with a different %s',
  (_key, change) => {
    const f = fixture();
    change(f);
    f.go();
    expect(f.writes).toEqual([
      expect.objectContaining({ path: 'issues/7/comments', method: 'POST' }),
    ]);
  },
);

const invalidCapture: Record<string, (f: Fixture) => void> = {
  repository: (f) => {
    f.run.repository.id = 5;
  },
  headRepository: (f) => {
    f.run.head_repository.id = 5;
  },
  workflow: (f) => {
    f.run.workflow_id = 9;
  },
  path: (f) => {
    f.run.path = 'other';
  },
  branch: (f) => {
    f.run.head_branch = 'other';
  },
  event: (f) => {
    f.run.event = 'pull_request';
  },
  conclusion: (f) => {
    f.run.conclusion = 'success';
  },
  extraJob: (f) => {
    f.jobs.push(f.jobs[1]!);
  },
  jobName: (f) => {
    f.jobs[1]!.name = hostile;
  },
  receipts: (f) => {
    f.comments.push(f.comment);
  },
};
test.each(Object.entries(invalidCapture))(
  'rejects invalid capture %s before writing',
  (_key, change) => {
    const f = fixture();
    change(f);
    expect(() => f.go()).toThrow(
      /Unexpected capture|Conclusion mismatch|Ambiguous jobs|Invalid comparison|Ambiguous comment/,
    );
    expect(f.writes).toEqual([]);
  },
);

test('closed, superseded or rebased comparisons leave the latest comment alone', () => {
  const closed = fixture();
  closed.pull.state = 'closed';
  const older = fixture();
  older.run.run_number = 2;
  const rebased = fixture();
  rebased.pull.base.sha = 'e'.repeat(40);
  rebased.comment.body = head + '\nInbox receipt 50. Capture 3.';
  for (const f of [closed, older, rebased]) {
    expect(f.go()).toBeUndefined();
    expect(f.writes).toEqual([]);
  }
});

test('the writer rejects a target change after validating the prior receipt', () => {
  const f = fixture();
  Object.defineProperty(f.responses, 'actions/runs/11/artifacts', {
    get() {
      f.comment.id = 93;
      return { total_count: 2, artifacts: f.artifacts };
    },
  });
  expect(() => f.go()).toThrow(/comment|write/i);
  expect(f.writes).toEqual([]);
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
  expect(workflow.jobs.source.steps[0].with).toMatchObject({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
  });
  expect(workflow.jobs.source.steps[1].run).toContain(
    'scripts/ci/capture-links.ts',
  );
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

function behind() {
  const f = fixture();
  const dispatch = 'c'.repeat(40);
  f.run.head_sha = dispatch;
  f.artifacts.forEach((item) => {
    item.workflow_run.head_sha = dispatch;
  });
  for (const side of ['base', 'head']) {
    const job = f.jobs.find((j) => j.name.endsWith(' ' + side))!;
    job.name = 'Inbox 7 ' + head + ' ' + base + ' ' + side;
  }
  return { f, dispatch };
}

test('the publisher rechecks the pair against main and links only dispatch artifacts', () => {
  const { f, dispatch } = behind();
  f.go('fixture', [dispatch, base]);
  const text = f.writes[0]?.body;
  expect(text).toContain('behind main');
  for (const revision of [base, head, dispatch])
    expect(text).toContain(revision);
  expect(text).toContain('/artifacts/20');
  expect(text).toContain('/artifacts/21');
  const other = behind();
  other.f.artifacts[0]!.workflow_run.head_sha = base;
  other.f.go('fixture', [dispatch, base]);
  expect(other.f.writes[0]?.body).not.toContain('/artifacts/');
});

test('a good capture job cannot vouch for an off-lineage revision or wrong matrix pair', () => {
  const { f, dispatch } = behind();
  expect(() => f.go('fixture', [dispatch])).toThrow(/Comparison not available/);
  expect(f.writes).toEqual([]);
  f.jobs[2]!.name = 'Inbox 7 ' + head + ' ' + dispatch + ' head';
  expect(() => f.go('fixture', [dispatch, base])).toThrow('Incomplete pair');
  expect(f.writes).toEqual([]);
});

test('an incompatible older UI withholds both screenshots', () => {
  const { f, dispatch } = behind();
  f.jobs[1]!.conclusion = 'failure';
  f.go('fixture', [dispatch, base]);
  expect(f.writes[0]?.body).toContain('Comparison not available');
  expect(f.writes[0]?.body).not.toContain('/artifacts/');
});

function revisions(count: number) {
  return Array.from({ length: count }, (_, i) =>
    i.toString(16).padStart(40, '0'),
  );
}
test.each([1, 235, 462])(
  'the full 50 steps remain available after %i landings',
  (landings) => {
    const { f, dispatch } = behind();
    f.go('fixture', [
      ...revisions(landings),
      dispatch,
      ...revisions(49).map((s) => 'd' + s.slice(1)),
      base,
    ]);
    expect(f.writes[0]?.body).toContain('/artifacts/20');
  },
);

test('an old dispatch still reconciles expiry and a moved head', () => {
  const history = [...revisions(200), base];
  const expired = fixture();
  expired.artifacts[0]!.expired = true;
  expired.go('fixture', history);
  expect(expired.writes[0]?.body).toContain('expired');
  expect(expired.writes[0]?.body).not.toContain('/artifacts/');
  const moved = fixture();
  moved.pull.head.sha = 'e'.repeat(40);
  moved.go('fixture', history);
  expect(moved.writes[0]?.body).toContain('stale');
  expect(moved.writes[0]?.body).not.toContain('/artifacts/');
});

test('an exact dispatch at entry 513 still qualifies but a lost dispatch can only withdraw its own links', () => {
  const f = fixture();
  f.go('fixture', [...revisions(512), base]);
  expect(f.writes[0]?.body).toContain('/artifacts/20');
  const old = fixture();
  old.comment.body = f.writes[0]!.body.replace('receipt 51', 'receipt 50');
  old.go('fixture', revisions(513));
  expect(old.writes).toHaveLength(1);
  expect(old.writes[0]).toMatchObject({
    method: 'PATCH',
    path: 'issues/comments/92',
  });
  expect(old.writes[0]?.body).toContain('Comparison not available');
  expect(old.writes[0]?.body).not.toContain('https:');
});

test('a failed fetch cannot create or repurpose a comment', () => {
  const own = fixture();
  own.go();
  for (const kind of [
    'own',
    'different head',
    'different base',
    'different sequence',
    'absent',
  ]) {
    const f = fixture();
    f.comment.body = own.writes[0]!.body.replace('receipt 51', 'receipt 50');
    if (kind === 'different head')
      f.comment.body = f.comment.body.replace(head, base);
    if (kind === 'different base')
      f.comment.body = f.comment.body.replace(base, head);
    if (kind === 'different sequence')
      f.comment.body = f.comment.body.replace('Capture 4.', 'Capture 3.');
    if (kind === 'absent') f.comments.length = 0;
    const fail = () =>
      f.go('fixture', () => {
        throw new Error('fetch failed');
      });
    if (kind === 'own') {
      expect(fail()).toBe('Inbox record 7 92');
      expect(f.writes).toEqual([
        expect.objectContaining({
          method: 'PATCH',
          path: 'issues/comments/92',
        }),
      ]);
      expect(f.writes[0]?.body).not.toContain('https:');
    } else {
      expect(fail).toThrow('Comparison not available');
      expect(f.writes).toEqual([]);
    }
  }
});

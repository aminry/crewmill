import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { useNamePolicy } from '../../ci/project-names.ts';
import { NAME, SHORT, TEST_POLICY } from '../../ci/test/name-policy-fixture.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { collect } from '../collect.ts';
import { backlog, collectBacklog } from '../collectors/backlog.ts';
import { emptyState } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_REPO } from '../project.ts';
import {
  REFUSED,
  registeredTerms,
  type PublicTextGuard,
} from '../public-text.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import {
  createGitHubTaskStore,
  guardedTaskStore,
  TaskAttachError,
  TaskStoreWriteError,
  taskStore,
  type NewTask,
  type Task,
  type TaskBlockers,
  type TaskChange,
  type TaskComment,
  type TaskFilter,
  type TaskStore,
} from '../task-store/index.ts';

let restorePolicy = () => {};
beforeAll(() => {
  restorePolicy = useNamePolicy(TEST_POLICY);
});
afterAll(() => restorePolicy());

const FACTORY_REPO = 'example-owner/factory';
const GUARD: PublicTextGuard = {
  factoryRepo: FACTORY_REPO,
  terms: registeredTerms(
    [
      { id: 'shop', repo: 'acme/storefront' },
      { id: 'factory', repo: FACTORY_REPO },
    ],
    FACTORY_REPO,
  ),
};

/** Minimal in-memory TaskStore to prove guard, label rules and collectors work above the interface. */
function memoryStore(
  target: string,
  initial: Task[] = [],
  blockerMap: Record<string, TaskBlockers> = {},
) {
  const tasks = new Map<string, Task>(
    initial.map((task) => [task.id, structuredClone(task)]),
  );
  const commentsByTask = new Map<string, TaskComment[]>();
  const writes: string[] = [];
  const reads: string[] = [];
  const filters: TaskFilter[] = [];
  let nextId = Math.max(0, ...initial.map((t) => Number(t.id) || 0)) + 1;
  let nextCommentId = 1;

  const raw: TaskStore = {
    kind: 'memory',
    target,
    list(filter) {
      filters.push({ ...filter });
      const state = filter.state ?? 'open';
      return [...tasks.values()]
        .filter((task) => {
          if (state !== 'all' && task.state !== state) return false;
          if (filter.label && !task.labels.includes(filter.label)) return false;
          return true;
        })
        .sort((a, b) => Number(a.id) - Number(b.id));
    },
    search(query, options) {
      const state = options?.state ?? 'open';
      return [...tasks.values()].filter((task) => {
        if (state !== 'all' && task.state !== state) return false;
        return `${task.title}\n${task.body ?? ''}`.includes(query);
      });
    },
    listChanges(since) {
      return { tasks: [...tasks.values()], nextSince: since, complete: true };
    },
    get(id) {
      reads.push(`get:${id}`);
      const found = tasks.get(id);
      return found ? structuredClone(found) : undefined;
    },
    inspect(id) {
      reads.push(`inspect:${id}`);
      const found = tasks.get(id);
      if (!found) return { kind: 'not_found' };
      return { kind: found.state, body: found.body };
    },
    create(input: NewTask) {
      writes.push(`create:${input.title}`);
      const id = String(nextId++);
      const created: Task = {
        id,
        title: input.title,
        body: input.body,
        state: 'open',
        stateReason: null,
        labels: [...(input.labels ?? [])],
        parentId: input.parentId ?? null,
      };
      tasks.set(id, created);
      return structuredClone(created);
    },
    update(id: string, change: TaskChange) {
      writes.push(`update:${id}`);
      const task = tasks.get(id);
      if (!task) throw new TaskStoreWriteError(`missing ${id}`);
      if (change.title !== undefined) task.title = change.title;
      if (change.body !== undefined) task.body = change.body;
      if (change.state !== undefined) task.state = change.state;
      if (change.addLabels)
        task.labels = [...new Set([...task.labels, ...change.addLabels])];
      if (change.removeLabels)
        task.labels = task.labels.filter(
          (label) => !change.removeLabels!.includes(label),
        );
    },
    comment(id: string, body: string) {
      writes.push(`comment:${id}`);
      const list = commentsByTask.get(id) ?? [];
      list.push({ id: nextCommentId++, body, isOwner: true, taskId: id });
      commentsByTask.set(id, list);
    },
    close(id: string, reason, note) {
      writes.push(`close:${id}:${reason}`);
      const task = tasks.get(id);
      if (!task) throw new TaskStoreWriteError(`missing ${id}`);
      task.state = 'closed';
      task.stateReason = reason;
      if (note) raw.comment(id, note);
    },
    dependencies() {
      throw new Error('guardedTaskStore computes dependencies above the store');
    },
    closedBy() {
      return [];
    },
    blockers(task) {
      reads.push(`blockers:${task.id}`);
      return blockerMap[task.id] ?? { ids: [], completed: new Map() };
    },
    subTasks(parent) {
      reads.push(`subTasks:${parent.id}`);
      return [...tasks.values()].filter((task) => task.parentId === parent.id);
    },
    attachSubTask(parentId, childId) {
      const child = tasks.get(childId);
      if (!child) return false;
      child.parentId = parentId;
      return true;
    },
    detachSubTask(parentId, childId) {
      const child = tasks.get(childId);
      if (!child || child.parentId !== parentId) return false;
      child.parentId = null;
      return true;
    },
    comments(id) {
      return commentsByTask.get(id) ?? [];
    },
    commentBodies(id) {
      reads.push(`commentBodies:${id}`);
      return (commentsByTask.get(id) ?? []).map((comment) => comment.body);
    },
    getComment(commentId) {
      reads.push(`getComment:${commentId}`);
      for (const list of commentsByTask.values()) {
        const found = list.find((c) => String(c.id) === commentId);
        if (found) return found;
      }
      return undefined;
    },
    closure(id) {
      const found = tasks.get(id);
      if (!found) return { state: 'missing', stateReason: null };
      return { state: found.state, stateReason: found.stateReason };
    },
  };

  return { raw, writes, reads, filters, tasks, commentsByTask };
}

describe('rules above the TaskStore interface (public text guard and label rules)', () => {
  test('public text guard blocks project names on the factory repo for every write method before touching the underlying store', () => {
    const mem = memoryStore(FACTORY_REPO, [
      {
        id: '10',
        title: 'Generic task',
        body: 'Safe body',
        state: 'open',
        stateReason: null,
        labels: ['role:backend'],
        parentId: null,
      },
    ]);
    const store = guardedTaskStore(mem.raw, GUARD);

    expect(() =>
      store.create({ title: `Fix ${NAME} stall`, body: 'Details' }),
    ).toThrow(REFUSED);
    expect(() =>
      store.create({ title: 'Generic', body: 'Seen in acme/storefront#12' }),
    ).toThrow(REFUSED);
    expect(() =>
      store.create({ title: 'Generic', body: 'Clean', labels: [SHORT] }),
    ).toThrow(REFUSED);
    expect(() => store.update('10', { title: `Mentions ${SHORT}` })).toThrow(
      REFUSED,
    );
    expect(() => store.update('10', { body: 'On acme/storefront' })).toThrow(
      REFUSED,
    );
    expect(() => store.update('10', { addLabels: [NAME] })).toThrow(REFUSED);
    expect(() => store.comment('10', `Evidence from ${NAME}`)).toThrow(REFUSED);
    expect(() =>
      store.close('10', 'completed', `Closed after ${SHORT} run`),
    ).toThrow(REFUSED);
    // The underlying store was never called for any refused write.
    expect(mem.writes).toEqual([]);

    // Generic text passes cleanly.
    const created = store.create({
      title: 'Add task store interface',
      body: 'Generic capability for any project.',
      labels: ['role:backend', 'wave:factory'],
    });
    expect(created.id).toBe('11');
    store.comment(created.id, 'Generic update.');
    store.close(created.id, 'completed', 'Finished generically.');
    expect(mem.writes).toEqual([
      'create:Add task store interface',
      'comment:11',
      'close:11:completed',
      'comment:11',
    ]);
  });

  test('public text guard allows project names on a private product repo', () => {
    const mem = memoryStore('acme/storefront');
    const store = guardedTaskStore(mem.raw, GUARD);
    const created = store.create({
      title: `Fix ${NAME} checkout`,
      body: `Reproduced in ${SHORT} and acme/storefront`,
      labels: ['role:backend'],
    });
    expect(created.id).toBe('1');
    store.comment('1', `Confirmed on ${NAME}`);
    expect(mem.writes).toEqual([`create:Fix ${NAME} checkout`, 'comment:1']);
  });

  test('label, title, filter and ID rules normalize, deduplicate and reject malformed inputs above the store', () => {
    const mem = memoryStore(
      'acme/shop',
      [
        {
          id: '7',
          title: 'Work',
          body: 'Depends on: #2, #3\nDepends on: #3',
          state: 'open',
          stateReason: null,
          labels: [],
          parentId: null,
        },
      ],
      {
        '7': {
          ids: ['3', '4'],
          completed: new Map([
            ['3', false],
            ['4', true],
          ]),
        },
      },
    );
    const store = guardedTaskStore(mem.raw, GUARD);

    const created = store.create({
      title: '  Task with messy labels  ',
      body: 'Body',
      labels: [' role:backend ', 'wave:factory', 'role:backend'],
    });
    expect(created.title).toBe('Task with messy labels');
    expect(created.labels).toEqual(['role:backend', 'wave:factory']);

    // `list(filter)` forwards the trimmed label to the underlying store.
    store.list({ state: 'open', label: '  role:backend  ' });
    expect(mem.filters.at(-1)?.label).toBe('role:backend');

    // `update` trims valid titles and rejects whitespace-only titles.
    store.update('7', { title: '  Renamed work  ' });
    expect(mem.tasks.get('7')?.title).toBe('Renamed work');
    expect(() => store.update('7', { title: '   ' })).toThrow(/title/);

    expect(() => store.create({ title: '   ', body: 'Empty title' })).toThrow(
      /title/,
    );
    // `.` and `..` labels are refused so label URLs can never traverse paths.
    for (const badLabel of ['--repo', 'line\nbreak', '.', '..', '  ..  '])
      expect(() =>
        store.create({ title: 'Bad label', body: '', labels: [badLabel] }),
      ).toThrow(/invalid task label/);
    expect(() => store.update('7', { removeLabels: ['..'] })).toThrow(
      /invalid task label/,
    );
    expect(() =>
      store.update('7', { addLabels: ['blocked'], removeLabels: ['blocked'] }),
    ).toThrow(/both add and remove/);

    // Write and read methods refuse unsafe IDs above the seam without calling `inner`.
    expect(() => store.comment('../9', 'hi')).toThrow(/invalid task id/);
    expect(() => store.update('-1', { state: 'open' })).toThrow(
      /invalid task id/,
    );
    expect(() => store.commentBodies('../9')).toThrow(/invalid task id/);
    mem.reads.length = 0;
    expect(store.get('../9')).toBeUndefined();
    expect(store.get('..')).toBeUndefined();
    expect(store.inspect('../9')).toMatchObject({ kind: 'error' });
    expect(store.getComment('../9')).toBeUndefined();
    expect(
      store.subTasks(
        {
          id: '../9',
          title: 'Bad',
          body: null,
          state: 'open',
          stateReason: null,
          labels: [],
          parentId: null,
        },
        5,
      ),
    ).toBeNull();
    expect(() =>
      store.blockers({
        id: '../9',
        title: 'Bad',
        body: null,
        state: 'open',
        stateReason: null,
        labels: [],
        parentId: null,
      }),
    ).toThrow(/invalid task id/);
    expect(mem.reads).toEqual([]);

    // Dependencies combine body `Depends on:` lines and store blockers above the store.
    expect(store.dependencies('7')).toEqual(['2', '3', '4']);
  });
});

describe('GitHubTaskStore implementation', () => {
  const repo = PRODUCT_REPO;
  const repoUrl = `https://api.github.com/repos/${repo}`;
  const ok = (data: unknown) => ({
    code: 0,
    stdout: JSON.stringify(data),
    stderr: '',
  });

  test('attachSubTask links an issue by its internal ID, and a refused link GitHub already holds counts', () => {
    const calls: string[][] = [];
    let linked = false;
    let refuse = false;
    const run: Runner = (command, args) => {
      calls.push(args);
      if (args[1] === `repos/${repo}/issues/43`)
        return ok({
          id: 9043,
          number: 43,
          title: 'Filed task',
          body: '',
          state: 'open',
          labels: [],
          repository_url: repoUrl,
          ...(linked ? { parent_issue_url: `${repoUrl}/issues/40` } : {}),
        });
      if (args[3] === `repos/${repo}/issues/40/sub_issues`) {
        if (refuse)
          return {
            code: 1,
            stdout: '',
            stderr: 'HTTP 422: already a sub-issue',
          };
        linked = true;
        return ok({ id: 9043 });
      }
      return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };
    const store = taskStore(run, { repo, guard: GUARD });
    expect(store.attachSubTask('40', '43')).toBe(true);
    expect(calls).toEqual([
      ['api', `repos/${repo}/issues/43`],
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues/40/sub_issues`,
        '-F',
        'sub_issue_id=9043',
      ],
    ]);
    // A second try GitHub refuses because the link exists reads it back.
    refuse = true;
    calls.length = 0;
    expect(store.attachSubTask('40', '43')).toBe(true);
    expect(calls.map((call) => call.at(-1))).toEqual([
      'sub_issue_id=9043',
      `repos/${repo}/issues/43`,
    ]);
    // Refused and not linked: false.
    linked = false;
    expect(store.attachSubTask('40', '43')).toBe(false);
    expect(() => store.attachSubTask('40', '../1')).toThrow(/invalid/);
  });

  test('create with a parent tries a failed link once more, reads a lost answer back, and carries the created task when the link keeps failing', () => {
    const calls: string[] = [];
    // Each outcome GitHub gives the link POSTs, in order: true makes the link.
    let links: ('link' | 'fail' | 'lost')[] = [];
    let linked = false;
    const run: Runner = (command, args) => {
      if (args[3] === `repos/${repo}/issues`) {
        calls.push('create');
        linked = false;
        return ok({
          id: 9042,
          number: 42,
          title: 'Goal task',
          body: 'Details',
          state: 'open',
          labels: [{ name: 'role:backend' }],
          repository_url: repoUrl,
        });
      }
      if (args[3] === `repos/${repo}/issues/40/sub_issues`) {
        calls.push(`link ${args.at(-1)}`);
        const outcome = links.shift() ?? 'fail';
        if (outcome === 'fail')
          return linked
            ? { code: 1, stdout: '', stderr: 'HTTP 422: already a sub-issue' }
            : { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway\n' };
        linked = true;
        return outcome === 'link'
          ? ok({ id: 9042 })
          : { code: 1, stdout: '', stderr: 'timed out after 10000 ms' };
      }
      if (args[1] === `repos/${repo}/issues/42`) {
        calls.push('read');
        return ok({
          id: 9042,
          number: 42,
          title: 'Goal task',
          body: 'Details',
          state: 'open',
          labels: [{ name: 'role:backend' }],
          repository_url: repoUrl,
          ...(linked ? { parent_issue_url: `${repoUrl}/issues/40` } : {}),
        });
      }
      return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };
    const store = taskStore(run, { repo, guard: GUARD });
    const input = {
      title: 'Goal task',
      body: 'Details',
      labels: ['role:backend'],
      parentId: '40',
    };

    // A link that fails once is read back, then tried once more.
    links = ['fail', 'link'];
    expect(store.create(input)).toMatchObject({ id: '42', parentId: '40' });
    expect(calls).toEqual([
      'create',
      'link sub_issue_id=9042',
      'read',
      'link sub_issue_id=9042',
    ]);

    // A link GitHub made but whose answer was lost is read back, not posted again.
    calls.length = 0;
    links = ['lost'];
    expect(store.create(input)).toMatchObject({ id: '42', parentId: '40' });
    expect(calls).toEqual(['create', 'link sub_issue_id=9042', 'read']);

    // A link that keeps failing throws with the created task, and nothing undoes the create.
    calls.length = 0;
    links = ['fail', 'fail'];
    let caught: unknown;
    try {
      store.create(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TaskAttachError);
    expect(caught).toBeInstanceOf(TaskStoreWriteError);
    const failure = caught as TaskAttachError;
    expect(failure.message).toBe(
      'could not attach #42 to parent #40: HTTP 502: Bad Gateway',
    );
    expect(failure.parentId).toBe('40');
    expect(failure.task).toMatchObject({
      id: '42',
      title: 'Goal task',
      labels: ['role:backend'],
      parentId: null,
    });
    expect(calls).toEqual([
      'create',
      'link sub_issue_id=9042',
      'read',
      'link sub_issue_id=9042',
      'read',
    ]);

    // The caller puts the carried task under the parent by its ID.
    calls.length = 0;
    links = ['link'];
    expect(store.attachSubTask(failure.parentId, failure.task.id)).toBe(true);
    expect(calls).toEqual(['link sub_issue_id=9042']);
  });

  test('a link refused because the task is under another parent is not tried again', () => {
    const calls: string[] = [];
    const run: Runner = (command, args) => {
      if (args[3] === `repos/${repo}/issues/40/sub_issues`) {
        calls.push('link');
        return {
          code: 1,
          stdout: '',
          stderr: 'HTTP 422: issue may not contain duplicate sub-issues',
        };
      }
      if (args[1] === `repos/${repo}/issues/43`) {
        calls.push('read');
        return ok({
          id: 9043,
          number: 43,
          title: 'Filed task',
          body: '',
          state: 'open',
          labels: [],
          repository_url: repoUrl,
          parent_issue_url: `${repoUrl}/issues/39`,
        });
      }
      return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };
    const store = taskStore(run, { repo, guard: GUARD });
    expect(store.attachSubTask('40', '43')).toBe(false);
    expect(calls).toEqual(['read', 'link', 'read']);
  });

  test('create, update, comment, close, detachSubTask and closedBy issue exact GitHub calls', () => {
    const calls: string[][] = [];
    const run: Runner = (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === 'api' && args[1] === '--method' && args[2] === 'POST') {
        if (args[3] === `repos/${repo}/issues`)
          return ok({
            id: 9001,
            number: 42,
            title: 'Goal task',
            body: 'Details',
            state: 'open',
            labels: [{ name: 'role:backend' }],
            repository_url: repoUrl,
          });
        if (args[3] === `repos/${repo}/issues/40/sub_issues`)
          return ok({ id: 9001 });
        return ok({});
      }
      if (args[0] === 'api' && args[1] === '--method' && args[2] === 'PATCH')
        return ok({});
      if (args[0] === 'api' && args[1] === '--method' && args[2] === 'DELETE')
        return ok({});
      if (args[0] === 'issue' && args[1] === 'close') return ok('');
      if (args[0] === 'api' && args[1] === 'graphql')
        return ok({
          data: {
            repository: {
              pullRequest: {
                headRefOid: 'a'.repeat(40),
                closingIssuesReferences: {
                  totalCount: 1,
                  nodes: [{ number: 42, repository: { nameWithOwner: repo } }],
                },
              },
            },
          },
        });
      return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };

    const store = taskStore(run, { repo, guard: GUARD });
    const created = store.create({
      title: 'Goal task',
      body: 'Details',
      labels: ['role:backend'],
      parentId: '40',
    });
    expect(created).toMatchObject({
      id: '42',
      title: 'Goal task',
      labels: ['role:backend'],
      parentId: '40',
    });

    store.update('42', {
      title: 'Renamed',
      addLabels: ['blocked'],
      removeLabels: ['wave:old'],
    });
    store.comment('42', 'A note.');
    store.close('42', 'completed', 'Done.');
    store.close('42', 'not_planned', 'Superseded.');
    store.close('42', 'not_planned');
    expect(store.detachSubTask('40', '42')).toBe(true);
    expect(store.closedBy({ repo, number: 7, head: 'a'.repeat(40) })).toEqual([
      { repo, id: '42' },
    ]);

    expect(calls).toEqual([
      [
        'gh',
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues`,
        '-f',
        'title=Goal task',
        '-f',
        'body=Details',
        '-f',
        'labels[]=role:backend',
      ],
      [
        'gh',
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues/40/sub_issues`,
        '-F',
        'sub_issue_id=9001',
      ],
      [
        'gh',
        'api',
        '--method',
        'PATCH',
        `repos/${repo}/issues/42`,
        '-f',
        'title=Renamed',
      ],
      [
        'gh',
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues/42/labels`,
        '-f',
        'labels[]=blocked',
      ],
      [
        'gh',
        'api',
        '--method',
        'DELETE',
        `repos/${repo}/issues/42/labels/wave%3Aold`,
      ],
      [
        'gh',
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues/42/comments`,
        '-f',
        'body=A note.',
      ],
      [
        'gh',
        'issue',
        'close',
        '42',
        '--repo',
        repo,
        '--reason',
        'completed',
        '--comment',
        'Done.',
      ],
      [
        'gh',
        'issue',
        'close',
        '42',
        '--repo',
        repo,
        '--reason',
        'not planned',
        '--comment',
        'Superseded.',
      ],
      [
        'gh',
        'api',
        '--method',
        'PATCH',
        `repos/${repo}/issues/42`,
        '-f',
        'state=closed',
        '-f',
        'state_reason=not_planned',
      ],
      [
        'gh',
        'api',
        '--method',
        'DELETE',
        `repos/${repo}/issues/40/sub_issue`,
        '-F',
        'sub_issue_id=9001',
      ],
      [
        'gh',
        'api',
        'graphql',
        '-f',
        expect.stringContaining('closingIssuesReferences'),
        '-F',
        'owner=acme',
        '-F',
        'name=shop',
        '-F',
        'number=7',
      ],
    ]);
  });

  test('comments fail closed on both paged and all-pages reads when malformed or missing id/author_association', () => {
    const missingAssoc = createGitHubTaskStore(
      () => ok([{ id: 1, body: 'hi', created_at: '2026-12-24T00:00:00Z' }]),
      repo,
    );
    expect(() => missingAssoc.comments('42', { perPage: 1, page: 1 })).toThrow(
      'invalid issue comments',
    );

    const missingId = createGitHubTaskStore(
      () =>
        ok([
          {
            body: 'hi',
            author_association: 'OWNER',
            created_at: '2026-12-24T00:00:00Z',
          },
        ]),
      repo,
    );
    expect(() => missingId.comments('42', { perPage: 1, page: 1 })).toThrow(
      'invalid issue comments',
    );

    for (const badPage of [
      [[null]],
      [[{ id: 1, body: 'hi' }]],
      [[{ body: 'hi', author_association: 'OWNER' }]],
      [[{ id: 1, author_association: 'OWNER' }]],
    ]) {
      const store = createGitHubTaskStore(() => ok(badPage), repo);
      expect(() => store.comments('42', { all: true })).toThrow(
        'invalid issue comments',
      );
    }

    const bodyCalls: string[][] = [];
    const bodyStore = createGitHubTaskStore((_, args) => {
      bodyCalls.push(args);
      return {
        code: 0,
        stdout: `${JSON.stringify('first\nline')}\n${JSON.stringify('second')}\n`,
        stderr: '',
      };
    }, repo);
    expect(bodyStore.commentBodies('42')).toEqual(['first\nline', 'second']);
    expect(bodyCalls).toEqual([
      [
        'api',
        `repos/${repo}/issues/42/comments?per_page=100`,
        '--paginate',
        '--jq',
        '.[].body | @json',
      ],
    ]);
    for (const bad of [
      { code: 1, stdout: '', stderr: 'boom' },
      { code: 0, stdout: 'not-json\n', stderr: '' },
      { code: 0, stdout: '{"body":"not-a-string"}\n', stderr: '' },
    ]) {
      expect(() =>
        createGitHubTaskStore(() => bad, repo).commentBodies('42'),
      ).toThrow(/issue comments/);
    }
  });

  test('removeLabels marks HTTP 404 as TaskStoreWriteError.notFound', () => {
    const store = createGitHubTaskStore(
      () => ({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }),
      repo,
    );
    let caught: unknown;
    try {
      store.update('42', { removeLabels: ['main-red'] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TaskStoreWriteError);
    expect((caught as TaskStoreWriteError).notFound).toBe(true);
  });

  test('inspect distinguishes open, closed, not_found, pull_request and error', () => {
    const responses: Record<
      string,
      { code: number; stdout: string; stderr: string }
    > = {
      '1': ok({
        number: 1,
        state: 'open',
        body: 'Open body',
        repository_url: repoUrl,
      }),
      '2': ok({
        number: 2,
        state: 'closed',
        body: 'Closed body',
        repository_url: repoUrl,
      }),
      '3': ok({ number: 3, state: 'open', pull_request: {} }),
      '4': { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
      '5': { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 502)' },
    };
    const store = createGitHubTaskStore(
      (_, args) =>
        responses[/\/issues\/(\d+)$/.exec(args[1] ?? '')?.[1] ?? '']!,
      repo,
    );
    expect(store.inspect('1')).toEqual({ kind: 'open', body: 'Open body' });
    expect(store.inspect('2')).toEqual({ kind: 'closed', body: 'Closed body' });
    expect(store.inspect('3')).toEqual({ kind: 'pull_request' });
    expect(store.inspect('4')).toMatchObject({ kind: 'not_found' });
    expect(store.inspect('5')).toMatchObject({ kind: 'error' });
  });

  test('list validates filter fields, enforces limit, fails closed on maxPages exhaustion, and rejects invalid repos', () => {
    for (const bad of ['--bad', '../other', 'owner/..', 'a/b/c'])
      expect(() => createGitHubTaskStore(() => ok([]), bad)).toThrow(
        /invalid GitHub repository/,
      );
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `Flaky ${i + 1}`,
      body: '',
      state: 'open',
      labels: [{ name: 'flaky' }],
    }));
    const page2 = [
      {
        number: 101,
        title: 'Flaky 101',
        body: '',
        state: 'open',
        labels: [{ name: 'flaky' }],
      },
    ];
    const store = createGitHubTaskStore(
      (_, args) => ok(args[1]!.endsWith('page=1') ? page1 : page2),
      repo,
    );
    expect(
      store.list({ state: 'open', label: 'flaky', limit: 101 }),
    ).toHaveLength(101);

    // Exhausting maxPages with a full last page and fewer than `limit` tasks throws (fails closed).
    expect(() =>
      store.list({ state: 'open', label: 'flaky', limit: 101, maxPages: 1 }),
    ).toThrow(/did not fit in 1 REST pages/);

    // Bounded newest-first listing uses `gh issue list` and normalizes uppercase GraphQL states.
    const cliCalls: string[][] = [];
    const cliStore = createGitHubTaskStore((_, args) => {
      cliCalls.push(args);
      return ok([
        {
          number: 99,
          title: 'Newest flake',
          body: 'trace',
          state: 'OPEN',
          labels: [{ name: 'flaky' }],
        },
        { number: 98, title: 'Closed flake', body: null, state: 'CLOSED' },
      ]);
    }, repo);
    expect(
      cliStore.list({
        state: 'all',
        label: 'flaky',
        direction: 'desc',
        limit: 101,
      }),
    ).toEqual([
      {
        id: '99',
        title: 'Newest flake',
        body: 'trace',
        state: 'open',
        stateReason: null,
        labels: ['flaky'],
        parentId: null,
      },
      {
        id: '98',
        title: 'Closed flake',
        body: null,
        state: 'closed',
        stateReason: null,
        labels: [],
        parentId: null,
      },
    ]);
    expect(cliCalls).toEqual([
      [
        'issue',
        'list',
        '--repo',
        repo,
        '--label',
        'flaky',
        '--state',
        'all',
        '--limit',
        '101',
        '--json',
        'number,title,body,labels,state',
      ],
    ]);

    // Invalid query filter values are rejected before CLI or URL interpolation.
    expect(() =>
      cliStore.list({
        state: 'open',
        label: '--jq',
        direction: 'desc',
        limit: 10,
      }),
    ).toThrow(/invalid label filter/);
    expect(() => store.list({ state: 'open&per_page=1' as 'open' })).toThrow(
      /invalid state filter/,
    );
    expect(() => store.list({ sort: 'created&x=1' as 'created' })).toThrow(
      /invalid sort filter/,
    );
    expect(() => store.list({ direction: 'asc&x=1' as 'asc' })).toThrow(
      /invalid direction filter/,
    );
  });

  test('search reads matching local tasks, skips foreign repositories without polluting dbIds, and fails closed on errors', () => {
    const calls: string[][] = [];
    const store = createGitHubTaskStore((_, args) => {
      calls.push(args);
      if (args[2] === 'GET' && args[3] === 'search/issues')
        return ok({
          items: [
            null,
            {
              id: 7700,
              number: 77,
              title: 'Spec flake',
              body: null,
              labels: [{ name: 'flaky' }],
              repository_url: repoUrl,
            },
            {
              id: 9999,
              number: 88,
              title: 'Foreign issue',
              body: null,
              labels: [{ name: 'flaky' }],
              repository_url: 'https://api.github.com/repos/other/repo',
            },
            { number: 78, title: 'PR', pull_request: {}, labels: [] },
            { number: -1, title: 'Bad', labels: [] },
          ],
        });
      return { code: 1, stdout: '', stderr: 'HTTP 404' };
    }, repo);
    expect(store.search('in:title,body "spec.ts"')).toEqual([
      {
        id: '77',
        title: 'Spec flake',
        body: null,
        state: 'open',
        stateReason: null,
        labels: ['flaky'],
        parentId: null,
      },
    ]);
    // Foreign issue #88 must not have populated dbIds (detachSubTask falls back to GET and fails).
    expect(() => store.detachSubTask('40', '88')).toThrow(
      /did not supply the ID/,
    );
    expect(() =>
      createGitHubTaskStore(
        () => ({ code: 1, stdout: '', stderr: 'HTTP 403' }),
        repo,
      ).search('spec.ts'),
    ).toThrow(/issue search failed/);
    expect(() =>
      createGitHubTaskStore(
        () => ({ code: 0, stdout: '<html>bad</html>', stderr: '' }),
        repo,
      ).search('spec.ts'),
    ).toThrow(/invalid JSON/);
  });
});

describe('example project backlog collector parity across GitHub and in-memory TaskStore', () => {
  test('produces identical observations for the example project through GitHubTaskStore and an in-memory store', () => {
    const repoUrl = `https://api.github.com/repos/${PRODUCT_REPO}`;
    const restOpen = [
      {
        number: 10,
        title: 'Epic: Core Shop',
        labels: [
          { name: 'type:epic' },
          { name: 'epic:CORE' },
          { name: 'wave:factory' },
        ],
        body: '',
        state: 'open',
        repository_url: repoUrl,
      },
      {
        number: 11,
        title: '2a-E1-01 Build cart totals',
        labels: [
          { name: 'type:task' },
          { name: 'role:backend' },
          { name: 'size:S' },
          { name: 'wave:2a' },
          { name: 'epic:E1' },
        ],
        body: '| Depends on | 0-INF-03 |\n',
        state: 'open',
        repository_url: repoUrl,
      },
      {
        number: 12,
        title: 'Follow-up on cart rounding',
        labels: [
          { name: 'role:backend' },
          { name: 'wave:factory' },
          { name: 'epic:CORE' },
          { name: 'train-priority' },
          { name: 'rank:2' },
        ],
        body: 'Depends on: #13\n',
        state: 'open',
        repository_url: repoUrl,
        issue_dependencies_summary: { total_blocked_by: 1 },
      },
      {
        number: 13,
        title: 'Prerequisite task',
        labels: [{ name: 'role:platform' }, { name: 'wave:factory' }],
        body: '',
        state: 'open',
        repository_url: repoUrl,
      },
    ];
    const restClosed = [
      {
        number: 14,
        title: 'Completed earlier work',
        labels: [{ name: 'role:backend' }, { name: 'wave:factory' }],
        body: '',
        state: 'closed',
        state_reason: 'completed',
        closed_at: '2026-12-20T00:00:00Z',
        repository_url: repoUrl,
      },
    ];
    const run: Runner = (_, args) => {
      const path = args[1] ?? '';
      if (path === 'rate_limit')
        return {
          code: 0,
          stdout: JSON.stringify({
            resources: { core: { limit: 5000, remaining: 5000 } },
          }),
          stderr: '',
        };
      if (path.includes('state=open'))
        return { code: 0, stdout: JSON.stringify(restOpen), stderr: '' };
      if (path.includes('state=closed'))
        return { code: 0, stdout: JSON.stringify(restClosed), stderr: '' };
      if (path.includes('/12/dependencies/blocked_by'))
        return { code: 0, stdout: JSON.stringify([restClosed[0]]), stderr: '' };
      throw new Error(`unexpected ${path}`);
    };

    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('task-store-parity-'),
    });
    const now = new Date('2026-12-24T12:00:00Z');
    const [report] = collect([backlog], { paths, run, now: () => now });
    expect(report?.ok).toBe(true);
    const ghState = current(paths);

    // Same tasks through an in-memory TaskStore (zero `gh` calls).
    const mem = memoryStore(
      PRODUCT_REPO,
      [
        {
          id: '10',
          title: 'Epic: Core Shop',
          body: '',
          state: 'open',
          stateReason: null,
          labels: ['type:epic', 'epic:CORE', 'wave:factory'],
          parentId: null,
        },
        {
          id: '11',
          title: '2a-E1-01 Build cart totals',
          body: '| Depends on | 0-INF-03 |\n',
          state: 'open',
          stateReason: null,
          labels: ['type:task', 'role:backend', 'size:S', 'wave:2a', 'epic:E1'],
          parentId: null,
        },
        {
          id: '12',
          title: 'Follow-up on cart rounding',
          body: 'Depends on: #13\n',
          state: 'open',
          stateReason: null,
          labels: [
            'role:backend',
            'wave:factory',
            'epic:CORE',
            'train-priority',
            'rank:2',
          ],
          parentId: null,
          blockedByCount: 1,
        },
        {
          id: '13',
          title: 'Prerequisite task',
          body: '',
          state: 'open',
          stateReason: null,
          labels: ['role:platform', 'wave:factory'],
          parentId: null,
        },
        {
          id: '14',
          title: 'Completed earlier work',
          body: '',
          state: 'closed',
          stateReason: 'completed',
          labels: ['role:backend', 'wave:factory'],
          parentId: null,
          closedAt: '2026-12-20T00:00:00Z',
        },
      ],
      { '12': { ids: ['14'], completed: new Map([['14', true]]) } },
    );
    const memObservations = collectBacklog(
      guardedTaskStore(mem.raw, GUARD),
      emptyState(),
    );
    const ghObservations = collectBacklog(
      taskStore(run, { guard: GUARD }),
      emptyState(),
    );

    expect(memObservations).toEqual(ghObservations);
    expect(ghState.subjects['issue:12']?.fields).toMatchObject({
      backlog: true,
      task_role: 'backend',
      epic: 'CORE',
      epic_title: 'Epic: Core Shop',
      train_priority: true,
      rank: 2,
      issue_dependencies: ['13', '14'],
      waiting_for_issues: ['13'],
    });
    expect(ghState.subjects['issue:11']?.fields).toMatchObject({
      backlog: true,
      plan_id: '2a-E1-01',
      depends_on: ['0-INF-03'],
    });
    expect(ghState.subjects['issue:14']?.state).toBe('closed');
  });
});

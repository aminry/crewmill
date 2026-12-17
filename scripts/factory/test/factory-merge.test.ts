import {
  enqueueReview,
  readReviews,
  REVIEW_ROLLOUT,
} from '../review-request.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  baseProblem,
  carryProblem,
  checkProblem,
  type CheckRun,
  type Comparison,
  factoryMerge,
  factoryRefusalPrompts,
  MERGE_RETRY_WAIT_MS,
  MERGE_TRIES,
  neededFor,
  PASS_EVERY_MS,
  type Pull,
  pullProblem,
  serverError,
  verdictProblem,
  verdicts,
} from '../factory-merge.ts';
import { reviewFacts } from '../review-facts.ts';
import { FACTORY, PRODUCT_REPO, type Project } from '../project.ts';
import { factoryPaths, type Paths } from '../log.ts';
import { realRunner, type Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// The factory repository merges its own pull requests (Shop#3501). The
// fixtures are GitHub's comparisons of two real pull requests of this
// repository, against main as it was then: #71, which G5 and G6 approved at
// 576a7d3 and whose head df84c95 only merged main (e3ef340) cleanly, and #57,
// whose head dff31b2 merged main and then changed the code for G6.
interface RealCase {
  pr: number;
  approved: string;
  head: string;
  approvedCompare: Comparison;
  headCompare: Comparison;
}
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, 'fixtures', 'factory-merge', name),
      'utf8',
    ),
  ) as RealCase;
const PR71 = fixture('pr-71.json');
// The recorded head's main parent, used as the base for both comparisons.
const PR71_MAIN = 'e3ef340aa5fab7d1c88e7fc852eb0e80ba4416b5';
for (const comparison of [PR71.headCompare, PR71.approvedCompare])
  comparison.base_commit = { sha: PR71_MAIN };
const PR57 = fixture('pr-57.json');

// This repository's rules, from the project config.
const FACTORY_REPO = FACTORY.repo;
const REVIEWER = FACTORY.reviewerLogin;
const [G5, G6] = FACTORY.reviewers as [
  (typeof FACTORY.reviewers)[number],
  (typeof FACTORY.reviewers)[number],
];
const CHECK = FACTORY.requiredChecks[0]!;
const CI_CHECK = CHECK.name;
const ACTIONS_APP = CHECK.app;
const needsG6 = (path: string) => G6!.needed!(path);
const ciProblem = (runs: CheckRun[], head: string) =>
  checkProblem(CHECK, runs, head);
const mainProblem = (change: Comparison, head: string) =>
  baseProblem(FACTORY, change, head);

const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const OLD = sha('b');
const NOW = '2026-12-10T12:00:00Z';
const REPO_NAME = PRODUCT_REPO.split('/')[1]!;
const MERGE_SHA = sha('c');
const OWNER = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';

const file = (
  filename: string,
  patch = '@@ -1,1 +1,1 @@\n-old\n+new',
): Comparison['files'][number] => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch,
});
const ahead = (files: Comparison['files']): Comparison => ({
  status: 'ahead',
  behind_by: 0,
  files,
});
const green = (head: string, id = 1): CheckRun => ({
  id,
  name: CI_CHECK,
  head_sha: head,
  status: 'completed',
  conclusion: 'success',
  app: { ...ACTIONS_APP },
});
const g5 = (number: number, head: string, verdict = 'APPROVE', re = false) =>
  `### G5 ${re ? 're-review' : 'review'} of #${number} at ${head}\n\n**${verdict}.**\n`;
const g6 = (head: string) => `g6-approved ${head}`;

describe('which paths need G6 (README.md, Landing)', () => {
  test.each([
    ['scripts/factory/tick.sh', true],
    ['scripts/factory/factory-merge.ts', true],
    ['.github/workflows/ci.yml', true],
    ['package.json', true],
    ['pnpm-lock.yaml', true],
    ['scripts/factory/owner-keys.json', true],
    ['docs/program/team.md', true],
    ['README.md', false],
    ['scripts/factory/README.md', false],
    ['docs/program/train-bot.md', false],
    ['docs/split-commit-map.txt', false],
    // Only security-sensitive files (the owner, 2026-12-10): tests and code
    // that only reads, ranks and reports need no G6.
    ['scripts/factory/test/claims.test.ts', false],
    ['scripts/factory/dashboard/test/fixtures/state.json', false],
    ['scripts/factory/project-boundary.test.ts', false],
    ['scripts/factory/claims.ts', true],
    ['scripts/factory/status.ts', false],
    ['scripts/factory/landings.ts', false],
    ['scripts/factory/collectors/backlog.ts', true],
    ['scripts/factory/collectors/plan.ts', true],
    ['scripts/factory/dashboard/src/model.ts', false],
    ['scripts/factory/dashboard/src/format.ts', false],
    ['scripts/factory/dashboard/public/dashboard.css', false],
    ['scripts/factory/dashboard/public/icon-192.png', false],
    ['scripts/factory/dashboard/public/icon.svg', true],
    ['scripts/factory/dashboard/public/icon-180.svg', true],
    // A test file outside the factory, and paths with a `..` segment.
    ['scripts/train/plan.test.ts', true],
    ['other/x.test.ts', true],
    ['scripts/factory/test/../recycle.ts', true],
    ['docs/../scripts/factory/recycle.ts', true],
    ['scripts/factory/../factory/status.ts', true],
    ['docs/../README.md', true],
    // Everything else stays G6's, and so does any new file.
    ['scripts/factory/project.ts', true],
    ['scripts/factory/task-runner.ts', true],
    ['scripts/factory/recycle.ts', true],
    ['scripts/factory/schema.ts', true],
    ['scripts/factory/fold.ts', true],
    ['scripts/factory/passkey.ts', true],
    ['scripts/factory/send.ts', true],
    ['scripts/factory/collectors/github.ts', true],
    ['scripts/factory/dashboard/src/render.ts', true],
    ['scripts/factory/dashboard/src/access.ts', true],
    ['scripts/factory/dashboard/public/client.js', true],
    ['scripts/factory/dashboard/public/manifest.webmanifest', true],
    ['scripts/factory/brand-new.ts', true],
    ['scripts/factory/test-helpers.ts', true],
    ['scripts/factory/status.ts.bak', true],
    ['scripts/testing/temp-dir.ts', true],
  ])('%s: %s', (path, needed) => {
    expect(needsG6(path)).toBe(needed);
  });

  test('a rename counts both names, and a list GitHub may have cut short needs G6', () => {
    expect(
      neededFor(G6!, [
        {
          ...file('docs/notes.md'),
          previous_filename: 'scripts/notes.ts',
          status: 'renamed',
        },
      ]),
    ).toBe('it changes scripts/notes.ts');
    expect(neededFor(G6!, [file('README.md'), file('docs/x.md')])).toBeNull();
    expect(
      neededFor(
        G6!,
        Array.from({ length: 300 }, () => file('docs/a.md')),
      ),
    ).toBe('the list of files may be incomplete');
    expect(neededFor(G6!, [])).toBe('the list of files may be incomplete');
    expect(neededFor(G5!, [file('README.md')])).toBe('every change');
  });
});

describe('the conditions, one by one', () => {
  const pull = (extra: Partial<Pull> = {}): Pull => ({
    number: 80,
    state: 'open',
    draft: false,
    labels: [],
    base: { ref: 'main' },
    head: { sha: HEAD, repo: { full_name: FACTORY_REPO } },
    ...extra,
  });

  test('only an open, ready pull request of this repository into main, without hold, is a candidate', () => {
    expect(pullProblem(FACTORY, pull())).toBeNull();
    expect(pullProblem(FACTORY, pull({ draft: true }))).toBe('it is a draft');
    expect(pullProblem(FACTORY, pull({ draft: undefined }))).toBe(
      'it is a draft',
    );
    expect(pullProblem(FACTORY, pull({ labels: [{ name: 'hold' }] }))).toBe(
      'it has the hold label',
    );
    expect(pullProblem(FACTORY, pull({ base: { ref: 'import' } }))).toBe(
      'its base is not main',
    );
    expect(
      pullProblem(
        FACTORY,
        pull({ head: { sha: HEAD, repo: { full_name: 'x/fork' } } }),
      ),
    ).toBe('its branch is not in this repository');
    expect(
      pullProblem(
        FACTORY,
        pull({ head: { sha: 'abc', repo: { full_name: FACTORY_REPO } } }),
      ),
    ).toBe('its head cannot be read');
    expect(pullProblem(FACTORY, pull({ state: 'closed' }))).toBe(
      'it is not open',
    );
  });

  test("Factory CI result must be GitHub Actions' latest run on the exact head, and green", () => {
    expect(ciProblem([green(HEAD)], HEAD)).toBeNull();
    expect(ciProblem([], HEAD)).toContain('has not run');
    expect(ciProblem([green(OLD)], HEAD)).toContain('has not run');
    expect(
      ciProblem(
        [{ ...green(HEAD), status: 'in_progress', conclusion: null }],
        HEAD,
      ),
    ).toContain('still running');
    expect(
      ciProblem(
        [green(HEAD, 1), { ...green(HEAD, 2), conclusion: 'failure' }],
        HEAD,
      ),
    ).toContain('is failure');
    // A rerun that passed is the latest.
    expect(
      ciProblem(
        [{ ...green(HEAD, 1), conclusion: 'failure' }, green(HEAD, 2)],
        HEAD,
      ),
    ).toBeNull();
    // Another app's check of the same name is no CI, whatever slug it shows.
    expect(
      ciProblem(
        [{ ...green(HEAD), app: { id: 99, slug: 'github-actions' } }],
        HEAD,
      ),
    ).toContain('has not run');
    // Another app's check of the same name is no CI.
    expect(
      ciProblem([{ ...green(HEAD), app: { id: 99, slug: 'forger' } }], HEAD),
    ).toContain('has not run');
    expect(
      ciProblem([{ ...green(HEAD), name: 'Typecheck, lint and tests' }], HEAD),
    ).toContain('has not run');
  });

  test('the head must contain the current main', () => {
    expect(mainProblem(ahead([file('a.ts')]), HEAD)).toBeNull();
    expect(
      mainProblem({ status: 'diverged', behind_by: 2, files: [] }, HEAD),
    ).toContain('does not contain the current main (2 behind)');
    expect(mainProblem({ status: 'ahead', files: [] }, HEAD)).toContain(
      'does not contain the current main',
    );
    expect(
      mainProblem({ status: 'identical', behind_by: 0, files: [] }, HEAD),
    ).toContain('changes nothing');
  });

  test("G5's latest verdict must approve, and only the reviewers' login counts", () => {
    const facts = (...comments: { login?: string; body: string }[]) =>
      verdictProblem(G5!, verdicts(FACTORY, 80, comments).get('G5'), HEAD);
    expect(facts({ login: REVIEWER, body: g5(80, HEAD) })).toBeNull();
    expect(facts()).toContain('G5 has not reviewed');
    expect(facts({ login: 'someone', body: g5(80, HEAD) })).toContain(
      'G5 has not reviewed',
    );
    expect(
      facts(
        { login: REVIEWER, body: g5(80, OLD) },
        { login: REVIEWER, body: g5(80, HEAD, 'CHANGES requested', true) },
      ),
    ).toContain('is CHANGES');
    // A verdict on another pull request is not this one's.
    expect(facts({ login: REVIEWER, body: g5(81, HEAD) })).toContain(
      'G5 has not reviewed',
    );
    // A quoted header further down is no verdict.
    expect(facts({ login: REVIEWER, body: `see\n${g5(80, HEAD)}` })).toContain(
      'G5 has not reviewed',
    );
    expect(
      verdicts(FACTORY, 80, [{ login: 'someone', body: g6(HEAD) }]).get('G6'),
    ).toBeUndefined();
    expect(
      verdicts(FACTORY, 80, [{ login: REVIEWER, body: g6(HEAD) }]).get('G6'),
    ).toEqual({ head: HEAD, word: 'APPROVE', approves: true });
    expect(verdictProblem(G6!, undefined, HEAD, 'it changes a.ts')).toBe(
      'G6 has not approved aaaaaaaa (it changes a.ts)',
    );
  });

  test("the config's verdict formats read the comments as the product's reviewFacts does", () => {
    const bodies = [
      g5(80, OLD),
      g6(OLD),
      '### G5 scoped re-approve of #80 at ' + HEAD + '\n\n**WITHDRAWN.**',
      'quoted:\n' + g5(80, HEAD),
      g5(81, sha('c')),
      '  g6-approved ' + HEAD + ' after the fix',
      '### G5 review of #80 at ' + sha('d') + '\n\nno verdict word',
    ];
    for (let end = 1; end <= bodies.length; end++) {
      const some = bodies.slice(0, end);
      const product = reviewFacts(
        80,
        some.map((body) => ({ body })),
      );
      const ours = verdicts(
        FACTORY,
        80,
        some.map((body) => ({ login: REVIEWER, body })),
      );
      expect([
        ours.get('G5')?.head,
        ours.get('G5')?.word,
        ours.get('G6')?.head,
      ]).toEqual([product.g5Head, product.g5Verdict, product.g6Head]);
    }
  });

  test('an approval carries across a clean merge of main: the real #71', () => {
    for (const who of ['G5', 'G6'] as const)
      expect(
        carryProblem(
          who,
          PR71.approved,
          PR71.head,
          PR71.headCompare,
          PR71.approvedCompare,
        ),
      ).toBeNull();
  });

  test('and not across a merge of main followed by a change of its own: the real #57', () => {
    expect(
      carryProblem(
        'G5',
        PR57.approved,
        PR57.head,
        PR57.headCompare,
        PR57.approvedCompare,
      ),
    ).toMatch(
      /^G5 has not approved dff31b23: its approval of 637cba19 does not carry, .+ changes differently at dff31b23$/,
    );
  });

  test('an approved head GitHub will not compare does not carry', () => {
    expect(
      carryProblem('G6', OLD, HEAD, ahead([file('a.ts')]), null),
    ).toContain('GitHub would not compare bbbbbbbb with the base');
  });

  test('a change with a file more or less, or a patch cut short, does not carry', () => {
    const at = ahead([file('a.ts')]);
    expect(
      carryProblem('G5', OLD, HEAD, at, ahead([file('a.ts'), file('b.ts')])),
    ).toContain('b.ts changes at bbbbbbbb but not at aaaaaaaa');
    expect(
      carryProblem(
        'G5',
        OLD,
        HEAD,
        ahead([{ ...file('a.ts'), additions: 5 }]),
        at,
      ),
    ).toContain('does not add up');
  });
});

// A fake GitHub for whole passes.
interface World {
  /** The repository the fake GitHub answers for. */
  repo?: string;
  remote?: string;
  beforeBaseProbe?: () => void;
  beforePush?: () => void;
  afterPush?: () => boolean;
  notifyResult?: boolean | 'absent';
  pulls: Pull[];
  comments: Record<number, { user: { login: string }; body: string }[]>;
  runs: Record<string, CheckRun[]>;
  compares: Record<string, Comparison | number>;
  /** Git trees by id, as GitHub answers for them. */
  trees?: Record<string, unknown>;
  /** The files, with sizes, GitHub lists for a pull request (the review tier reads them). */
  files?: Record<
    number,
    { filename: string; additions: number; deletions: number }[]
  >;
  /** The pull request as a second read gives it, when that differs from the list. */
  reread?: Record<number, Pull>;
  mergeFails?: string;
  /** Failures the next merge calls give, in order, before `mergeFails` applies. */
  mergeFailures?: string[];
  /** A failed merge call that merged it all the same. */
  landsAnyway?: boolean;
  /** Runs after each merge call, as a push or an edit on GitHub would. */
  afterMerge?: () => void;
  /** Pull requests GitHub has merged. */
  landed: Set<number>;
  waits: number[];
  mergedPulls: Record<number, { body: string; sha: string }>;
  issues: Record<number, 'open' | 'closed'>;
  issueNotes: Record<number, string[]>;
  closeFails?: number;
  notices: { owner: string; message: string }[];
  failing?: (path: string) => boolean;
  proof?: { code: number; stdout: string; stderr: string };
  remaining: number;
  calls: string[][];
}
let world: World;
let paths: Paths;

const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});
const run: Runner = (command, args, options) => {
  world.calls.push([command, ...args]);

  if (
    command === process.execPath &&
    args[1]?.endsWith('/scripts/train/review-clean-merge-run.ts')
  )
    return world.proof ?? { code: 1, stdout: '', stderr: '' };

  if (command === 'git' && world.remote) {
    if (args.includes('ls-remote') && args.at(-1) === 'refs/heads/main')
      world.beforeBaseProbe?.();
    const pushing = args.includes('push');
    if (pushing) world.beforePush?.();
    const result = realRunner(
      command,
      args.map((arg) =>
        arg === `https://github.com/${FACTORY_REPO}.git` ? world.remote! : arg,
      ),
      options,
    );
    return pushing && world.afterPush?.()
      ? { code: 1, stdout: '', stderr: 'ECONNRESET' }
      : result;
  }
  if (command === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
    const failure = world.mergeFailures?.shift() ?? world.mergeFails;
    if (!failure || world.landsAnyway) world.landed.add(Number(args[2]));
    world.afterMerge?.();
    return failure
      ? { code: 1, stdout: '', stderr: failure }
      : { code: 0, stdout: '', stderr: '' };
  }
  if (args[1] === 'rate_limit')
    return ok({
      resources: { core: { limit: 5000, remaining: world.remaining } },
    });
  const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
  if (path.startsWith('repos/' + PRODUCT_REPO + '/issues/')) {
    const number = Number(path.split('/')[4]);
    const notes = (world.issueNotes[number] ??= []);
    if (args.includes('POST')) {
      notes.push(args.find((arg) => arg.startsWith('body='))!.slice(5));
      return ok({});
    }
    if (args.includes('PATCH')) {
      if (world.closeFails === number)
        return { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 500)' };
      world.issues[number] = 'closed';
      return ok({ state: 'closed' });
    }
    if (path.includes('/comments'))
      return ok([notes.map((body) => ({ body, user: { login: REVIEWER } }))]);
    return ok({ state: world.issues[number] ?? 'open' });
  }
  const repo = world.repo ?? FACTORY_REPO;
  expect(path.startsWith(`repos/${repo}/`)).toBe(true);
  const rest = path.slice(`repos/${repo}/`.length);
  if (world.failing?.(rest))
    return { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 500)' };
  if (rest.startsWith('pulls?')) return ok(world.pulls);
  const one = /^pulls\/(\d+)$/.exec(rest);
  if (one) {
    const number = Number(one[1]);
    const landing = world.mergedPulls[number] ?? { body: '', sha: MERGE_SHA };
    if (world.landed.has(number))
      return ok({
        number,
        merged: true,
        merged_at: NOW,
        merge_commit_sha: landing.sha,
        body: landing.body,
      });
    // GitHub's single read always says whether it is merged.
    const open =
      world.reread?.[number] ??
      world.pulls.find((pull) => pull.number === number);
    return ok(open && { merged: false, ...open });
  }
  const listed = /^pulls\/(\d+)\/files\?/.exec(rest);
  if (listed) return ok(world.files?.[Number(listed[1])] ?? []);
  const comments = /^issues\/(\d+)\/comments/.exec(rest);
  if (comments) return ok([world.comments[Number(comments[1])] ?? []]);
  const runs = /^commits\/([0-9a-f]{40})\/check-runs/.exec(rest);
  if (runs) return ok({ check_runs: world.runs[runs[1]!] ?? [] });
  const tree = /^git\/trees\/([0-9a-f]{40})$/.exec(rest);
  if (tree) {
    const answer = world.trees?.[tree[1]!];
    return answer
      ? ok(answer)
      : { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
  }
  const compared = /^compare\/[a-z]+\.\.\.([0-9a-f]{40})$/.exec(rest);
  if (compared) {
    const answer = world.compares[compared[1]!];
    if (typeof answer === 'number')
      return {
        code: 1,
        stdout: '',
        stderr: `gh: Not Found (HTTP ${answer})`,
      };
    if (answer) return ok(answer);
    return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
  }
  return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
};

const pass = (
  options: {
    write?: boolean;
    now?: string;
    notifyDesk?: (message: string) => boolean;
  } = {},
) =>
  factoryMerge({
    paths,
    run,
    write: options.write ?? true,
    scratch: join(paths.root, 'scratch'),
    notify: (owner, message) => {
      world.notices.push({ owner, message });
      return world.notifyResult ?? true;
    },
    ...(options.notifyDesk ? { notifyDesk: options.notifyDesk } : {}),
    now: new Date(options.now ?? NOW),
    wait: (ms) => world.waits.push(ms),
  });
const switchOn = () => writeFileSync(join(paths.root, 'factory-merge.on'), '');
const merges = () =>
  world.calls.filter((call) => call[1] === 'pr' && call[2] === 'merge');
const proofCalls = () =>
  world.calls.filter((call) => call[0] === process.execPath);
const requests = () =>
  world.calls.filter((call) => call[1] === 'api' && call[2] !== 'rate_limit');

/** An open pull request with everything it needs to merge at `head`. */
function mergeable(
  number: number,
  head = HEAD,
  files = [file('scripts/factory/x.ts')],
  updated = '2026-12-10T11:00:00Z',
) {
  world.pulls.push({
    number,
    state: 'open',
    draft: false,
    updated_at: updated,
    labels: [],
    base: { ref: 'main' },
    head: { sha: head, repo: { full_name: FACTORY_REPO } },
  });
  world.comments[number] = [
    { user: { login: REVIEWER }, body: g5(number, head) },
    { user: { login: REVIEWER }, body: g6(head) },
  ];
  world.runs[head] = [green(head)];
  world.compares[head] = ahead(files);
}

beforeEach(() => {
  paths = factoryPaths({ FACTORY_HOME: testTempDir('factory-merge-') });
  mkdirSync(paths.root, { recursive: true });
  world = {
    pulls: [],
    comments: {},
    runs: {},
    compares: {},
    remaining: 4000,
    calls: [],
    mergedPulls: {},
    issues: {},
    issueNotes: {},
    notices: [],
    landed: new Set(),
    waits: [],
  };
});

function branchHistory({
  conflict = false,
  changedContext = false,
  shift = false,
  mode = false,
  filename = 'reviewed.txt',
  /** The pull request also adds a PNG; the approval's copy of it is `other` when re-rendered. */
  binary = undefined as 'same' | 'other' | undefined,
} = {}) {
  const work = testTempDir('factory-merge-work-');
  const remote = testTempDir('factory-merge-remote-');
  const git = (...args: string[]) => {
    const result = realRunner('git', [
      '-C',
      work,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ]);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git('init', '--initial-branch=main');
  const original = Array.from(
    { length: 16 },
    (_, index) => `line ${index + 1}\n`,
  ).join('');
  writeFileSync(join(work, filename), original);
  git('add', filename);
  git('commit', '-m', 'Common base');
  const common = git('rev-parse', 'HEAD');
  git('switch', '-c', 'work-80');
  const reviewed = original.replace('line 8\n', 'PR line 8\n');
  writeFileSync(join(work, filename), reviewed);
  if (binary) {
    writeFileSync(
      join(work, 'shot.png'),
      Buffer.from([0x89, 0x50, 0, 1, 2, 0]),
    );
    git('add', 'shot.png');
  }
  git('commit', '-am', 'Reviewed change');
  const head = git('rev-parse', 'HEAD');
  const fullPatch = git('diff', '--no-color', 'main', head, '--', filename);
  const patch = fullPatch.slice(fullPatch.indexOf('@@'));
  git('switch', 'main');
  let baseContent = original;
  if (conflict) baseContent = original.replace('line 8\n', 'Main line 8\n');
  if (changedContext)
    baseContent = original.replace('line 5\n', 'Main line 5\n');
  if (shift) baseContent = 'Inserted in main\n' + original;
  writeFileSync(join(work, filename), baseContent);
  writeFileSync(join(work, 'base.txt'), 'New main file\n');
  git('add', '.');
  if (mode) git('update-index', '--chmod=+x', filename);
  git('commit', '-m', 'Main advances');
  const base = git('rev-parse', 'HEAD');
  if (realRunner('git', ['init', '--bare', remote]).code !== 0)
    throw new Error('bare init failed');
  git('push', remote, 'main', 'work-80');
  world.remote = remote;
  const png: Comparison['files'] = binary
    ? [{ filename: 'shot.png', status: 'added', additions: 0, deletions: 0 }]
    : [];
  mergeable(80, head, [file(filename, patch), ...png]);
  if (binary) {
    // The approval's objects come from the trees, as GitHub lists them.
    const treeOf = (commit: string, shotSha?: string) => ({
      truncated: false,
      tree: git('ls-tree', commit)
        .split('\n')
        .map((line) => {
          const [mode, type, id, name] = line.split(/[ \t]/) as [
            string,
            string,
            string,
            string,
          ];
          return {
            path: name,
            mode,
            type,
            sha: name === 'shot.png' && shotSha ? shotSha : id,
          };
        }),
    });
    world.trees = {
      [head]: treeOf(head, binary === 'other' ? sha('9') : undefined),
      [common]: treeOf(common),
    };
    world.compares[head] = {
      ...(world.compares[head] as Comparison),
      merge_base_commit: { sha: common },
    };
  }
  const pull = world.pulls[0]!;
  // GitHub can keep the PR's base SHA from when its head was last pushed.
  Object.assign(pull.base!, { sha: common });
  Object.assign(pull.head!, { ref: 'work-80' });
  pull.body = `<!-- factory-owner: ${OWNER} -->`;
  world.compares[head] = {
    ...(world.compares[head] as Comparison),
    status: 'diverged',
    behind_by: 1,
    base_commit: { sha: base },
  };
  const remoteHead = (branch = 'work-80') =>
    git('ls-remote', remote, `refs/heads/${branch}`).split('\t')[0]!;
  return { git, head, base, common, remoteHead, remote, reviewed };
}

describe('a pass', () => {
  test('updates a clean approved behind branch and waits for CI on its new head', () => {
    const { git, head, base, remoteHead, remote, reviewed } = branchHistory();
    switchOn();

    expect(pass().merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    git('fetch', remote, 'work-80');
    expect(git('show', '-s', '--format=%P', next)).toBe(`${head} ${base}`);
    expect(git('show', `${next}:reviewed.txt`)).toBe(reviewed.trim());
    expect(world.notices).toEqual([
      { owner: OWNER, message: expect.stringContaining('updated') },
    ]);
    expect(merges()).toHaveLength(0);

    world.pulls[0]!.head!.sha = next;
    world.compares[next] = {
      ...ahead([
        file(
          'reviewed.txt',
          (world.compares[head] as Comparison).files[0]!.patch,
        ),
      ]),
      base_commit: { sha: base },
    };
    expect(git('merge-tree', '--write-tree', head, base)).toBe(
      git('rev-parse', `${next}^{tree}`),
    );
    world.proof = { code: 0, stdout: 'clean merge verified\n', stderr: '' };
    expect(pass({ now: '2026-12-10T12:05:00Z' }).merged).toBeNull();
    world.runs[next] = [green(next)];
    expect(pass({ now: '2026-12-10T12:10:00Z' }).merged).toBe(80);
    expect(merges()[0]?.at(-1)).toBe(next);
  });

  test('updates a branch whose approved change adds a PNG it still reproduces exactly', () => {
    const { git, head, base, remoteHead, remote } = branchHistory({
      binary: 'same',
    });
    switchOn();
    expect(pass().merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    git('fetch', remote, 'work-80');
    expect(git('show', '-s', '--format=%P', next)).toBe(`${head} ${base}`);
    expect(git('rev-parse', `${next}:shot.png`)).toBe(
      git('rev-parse', `${head}:shot.png`),
    );
  });

  test('leaves a branch alone when the approved PNG is not the one the merge gives', () => {
    const { head, remoteHead } = branchHistory({ binary: 'other' });
    switchOn();
    expect(pass().lines).toEqual([
      expect.stringContaining(
        'the candidate changes or cannot reproduce the reviewed patch',
      ),
    ]);
    expect(remoteHead()).toBe(head);
  });

  test.each([false, true])(
    'pushes a clean changed patch and requires both fresh reviews after CI (interrupted push: %s)',
    (interrupted) => {
      const filename = 'README.md';
      const { git, head, base, remote, remoteHead } = branchHistory({
        changedContext: true,
        filename,
      });
      delete world.pulls[0]!.body;
      switchOn();
      writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');

      if (interrupted) {
        world.afterPush = () => {
          throw new Error('Stopped after the remote accepted the push');
        };
        expect(() => pass()).toThrow(
          'Stopped after the remote accepted the push',
        );
        delete world.afterPush;
      } else {
        expect(pass().merged).toBeNull();
      }
      const next = remoteHead();
      expect(next).not.toBe(head);
      git('fetch', remote, 'work-80');
      expect(git('show', '-s', '--format=%P', next)).toBe(`${head} ${base}`);
      const patch = git('diff', '--no-color', base, next);
      expect(patch).toContain('Main line 5');
      expect(readReviews(paths)).toEqual([]);
      world.pulls[0]!.head!.sha = next;
      world.compares[next] = {
        ...ahead([file(filename, patch.slice(patch.indexOf('@@')))]),
        base_commit: { sha: base },
      };
      expect(pass({ now: '2026-12-10T12:05:00Z' }).merged).toBeNull();
      expect(readReviews(paths)).toEqual([]);

      world.runs[next] = [green(next)];
      // The files GitHub lists for the head: the refreshed rows carry its tier.
      world.files = {
        80: [{ filename: 'docs/a.md', additions: 150, deletions: 0 }],
      };
      expect(pass({ now: '2026-12-10T12:10:00Z' }).merged).toBeNull();
      expect(pass({ now: '2026-12-10T12:15:00Z' }).merged).toBeNull();
      expect(readReviews(paths)).toMatchObject(
        ['g5', 'g6'].map((reviewer) => ({
          repo: FACTORY_REPO,
          number: 80,
          head: next,
          reviewer,
          proofPlan: false,
          status: 'queued',
          tier: { tier: 2, head: next },
        })),
      );

      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: g5(80, next),
      });
      expect(pass({ now: '2026-12-10T12:35:00Z' }).merged).toBeNull();
      expect(merges()).toHaveLength(0);
      world.comments[80]!.push({ user: { login: REVIEWER }, body: g6(next) });
      expect(pass({ now: '2026-12-10T12:40:00Z' }).merged).toBe(80);
      expect(merges()[0]?.at(-1)).toBe(next);
    },
  );

  test('updates a patch when main only shifts its hunk line numbers', () => {
    const { head, remoteHead } = branchHistory({ shift: true });
    switchOn();
    pass();
    expect(remoteHead()).not.toBe(head);
  });

  test.each([
    [
      'a conflicting merge',
      { conflict: true },
      'would conflict',
      'resolve the conflicts',
    ],
    [
      'a changed review patch after a clean merge',
      { changedContext: true },
      'reviewed patch',
      'approvals would not carry',
    ],
  ] as const)(
    'leaves the branch alone on %s and defers notice to a closed owner',
    (_, setup, detail, action) => {
      const { head, remoteHead } = branchHistory(setup);
      switchOn();
      world.notifyResult = 'absent';
      expect(pass().lines).toEqual([expect.stringContaining(detail)]);
      expect(remoteHead()).toBe(head);
      expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
      expect(world.notices).toEqual([
        { owner: OWNER, message: expect.stringContaining(action) },
      ]);
      expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toEqual([
        expect.stringContaining(action),
      ]);

      pass({ now: '2026-12-10T12:05:00Z' });
      expect(world.notices).toHaveLength(1);
      world.pulls[0]!.draft = true;
      pass({ now: '2026-12-10T12:10:00Z' });
      expect(
        factoryRefusalPrompts(
          paths,
          OWNER,
          0,
          new Date('2026-12-10T12:10:00Z'),
        ),
      ).toEqual([]);
    },
  );

  test.each(['live', 'closed', 'missing'] as const)(
    'reports a changed review patch once with a %s owner',
    (session) => {
      const { head, remoteHead } = branchHistory({ changedContext: true });
      if (session === 'missing') delete world.pulls[0]!.body;
      if (session === 'closed') world.notifyResult = 'absent';
      const desk: string[] = [];
      const notifyDesk = (message: string) => {
        desk.push(message);
        return true;
      };
      switchOn();

      expect(pass({ notifyDesk }).lines).toEqual([
        expect.stringContaining(
          'the candidate changes or cannot reproduce the reviewed patch',
        ),
      ]);
      pass({ notifyDesk, now: '2026-12-10T12:05:00Z' });

      const notices =
        session === 'live' ? world.notices.map(({ message }) => message) : desk;
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain(
        `https://github.com/${FACTORY_REPO}/pull/80`,
      );
      expect(notices[0]).toContain(head);
      expect(notices[0]).toContain('approvals would not carry');
      expect(notices[0]).toContain('Overlapping files include reviewed.txt.');
      expect(notices[0]).not.toContain('base.txt');
      if (session === 'live') {
        expect(world.notices[0]?.owner).toBe(OWNER);
        expect(desk).toEqual([]);
      } else {
        expect(desk[0]).toContain('no live owner session');
        expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toEqual(
          [],
        );
      }
      expect(remoteHead()).toBe(head);
      expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
      expect(merges()).toHaveLength(0);
    },
  );

  test('the desk gets an already-deferred conflict and unsafe paths stay out of the notice', () => {
    const { head } = branchHistory({
      conflict: true,
      filename: 'untrusted.txt\n',
    });
    switchOn();
    world.notifyResult = 'absent';
    pass();
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toHaveLength(
      1,
    );

    const desk: string[] = [];
    const notifyDesk = (message: string) => {
      desk.push(message);
      return true;
    };
    const now = '2026-12-10T12:05:00Z';
    pass({ notifyDesk, now });

    expect(desk).toEqual([
      expect.stringContaining('merging the base would conflict'),
    ]);
    expect(desk[0]).toContain(head);
    expect(desk[0]).toContain('No overlapping files could be listed.');
    expect(desk[0]).not.toContain('untrusted.txt');
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(now))).toEqual([]);
  });

  test('an unavailable owner lookup retries without prompting recycle', () => {
    branchHistory({ conflict: true });
    switchOn();
    world.notifyResult = false;
    const desk: string[] = [];
    const notifyDesk = (message: string) => {
      desk.push(message);
      return true;
    };
    pass({ notifyDesk });
    expect(desk).toEqual([]);
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toEqual([]);

    world.notifyResult = 'absent';
    pass({ notifyDesk, now: '2026-12-10T12:05:00Z' });
    expect(desk).toEqual([expect.stringContaining('no live owner session')]);
  });

  test('a failed desk delivery is retried on the next pass', () => {
    branchHistory({ conflict: true });
    switchOn();
    writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');
    world.notifyResult = 'absent';
    const desk: string[] = [];
    const notifyDesk = (message: string) => {
      expect(
        factoryRefusalPrompts(
          paths,
          OWNER,
          0,
          new Date('2026-12-10T12:10:00Z'),
        ),
      ).toEqual([]);
      desk.push(message);
      return desk.length > 1;
    };
    expect(pass({ notifyDesk }).failed).toBe(true);
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toEqual([]);
    expect(pass({ notifyDesk, now: '2026-12-10T12:05:00Z' }).failed).toBe(
      false,
    );
    pass({ notifyDesk, now: '2026-12-10T12:10:00Z' });
    expect(desk).toHaveLength(2);
    expect(desk[1]).toBe(desk[0]);
    expect(desk[1]).toContain('Overlapping files include reviewed.txt.');
  });

  test('updates only the oldest branch and waits for its CI before advancing a younger PR', () => {
    const { git, head, remote, remoteHead } = branchHistory();
    git('push', remote, 'work-80:work-81');
    const older = world.pulls[0]!;
    world.pulls.unshift({
      ...older,
      number: 81,
      created_at: '2026-12-10T10:00:00Z',
      head: { ...older.head, ref: 'work-81' },
    });
    older.created_at = '2026-12-10T09:00:00Z';
    world.comments[81] = [
      { user: { login: REVIEWER }, body: g5(81, head) },
      { user: { login: REVIEWER }, body: g6(head) },
    ];
    switchOn();

    expect(pass().merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    expect(remoteHead('work-81')).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toHaveLength(1);

    older.head!.sha = next;
    expect(pass({ now: '2026-12-10T12:05:00Z' }).merged).toBeNull();
    expect(remoteHead('work-81')).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toHaveLength(1);
  });

  test('a dry pass or a missing switch never starts Git work on a behind branch', () => {
    const { head, remoteHead } = branchHistory();
    expect(pass().lines[0]).toContain('would check whether it can update');
    switchOn();
    expect(pass({ write: false }).lines[0]).toContain(
      'would check whether it can update',
    );
    expect(remoteHead()).toBe(head);
    expect(world.calls.filter(([command]) => command === 'git')).toEqual([]);
  });

  test('does not push when the PR state changes before the push', () => {
    const { head, remoteHead } = branchHistory();
    switchOn();
    world.reread = { 80: { ...world.pulls[0]!, draft: true } };
    expect(pass().lines[0]).toContain('the pull request changed');
    expect(remoteHead()).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
    expect(world.notices).toEqual([]);
  });

  test('does not push when the fetched base differs from the compared base', () => {
    const { git, head, remote, remoteHead } = branchHistory();
    git('commit', '--allow-empty', '-m', 'Main advances again');
    git('push', remote, 'main');
    switchOn();
    expect(pass().lines[0]).toContain('the branch or base moved');
    expect(remoteHead()).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
    expect(world.notices).toEqual([]);
  });

  test('does not push if main moves after the candidate is built', () => {
    const { git, head, remote, remoteHead } = branchHistory();
    world.beforeBaseProbe = () => {
      git('commit', '--allow-empty', '-m', 'Main moves during branch update');
      git('push', remote, 'main');
    };
    switchOn();
    expect(pass().lines[0]).toContain('the base moved');
    expect(remoteHead()).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
    expect(world.notices).toEqual([]);
  });

  test('refuses a patch whose file modes change even when its text patch carries', () => {
    const { head, remoteHead } = branchHistory({ mode: true });
    switchOn();
    expect(pass().lines[0]).toContain(
      'could not prove the same files and modes',
    );
    expect(remoteHead()).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
    expect(world.notices[0]?.message).toContain('approvals would not carry');
  });

  test('a rewind immediately before push stays intact even though the candidate could fast-forward it', () => {
    const { common, git, remote, remoteHead } = branchHistory();
    switchOn();
    world.beforePush = () =>
      git('push', remote, '+' + common + ':refs/heads/work-80');
    expect(pass().lines[0]).toContain('the branch moved during the push');
    expect(remoteHead()).toBe(common);
    expect(world.notices).toEqual([]);
  });

  test('a transport failure after push is recovered without a second branch write', () => {
    const { head, remoteHead } = branchHistory();
    switchOn();
    world.afterPush = () => true;
    expect(pass().lines[0]).toContain('updated branch');
    expect(remoteHead()).not.toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toHaveLength(1);
    expect(world.notices).toHaveLength(1);
  });

  test('merges an approved, green pull request that contains main, squashed at its exact head', () => {
    mergeable(80);
    switchOn();
    const { lines, failed, merged } = pass();
    expect(failed).toBe(false);
    expect(merged).toBe(80);
    expect(merges()).toEqual([
      [
        'gh',
        'pr',
        'merge',
        '80',
        '--repo',
        FACTORY_REPO,
        '--squash',
        '--match-head-commit',
        HEAD,
      ],
    ]);
    expect(lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: merged (G5 and G6 approved, Factory CI result green, contains main)',
    ]);
  });

  test('without factory-merge.on, or without --write, it only says it would merge', () => {
    mergeable(80);
    const tick = pass();
    expect(tick.lines.join('\n')).toContain(
      '#80 at aaaaaaaa: would merge (G5 and G6 approved, Factory CI result green, contains main); factory-merge.on is not there',
    );
    switchOn();
    const dry = pass({ write: false });
    expect(dry.lines.join('\n')).toContain('#80 at aaaaaaaa: would merge');
    expect(dry.merged).toBeNull();
    expect(merges()).toEqual([]);
  });

  test('a dry pass keeps no state and paces nothing', () => {
    mergeable(80);
    pass({ write: false });
    expect(existsSync(join(paths.root, 'factory-merge.json'))).toBe(false);
    expect(pass({ write: false }).lines).toHaveLength(1);
  });

  test('a docs-only pull request needs no G6', () => {
    mergeable(81, HEAD, [file('docs/program/train-bot.md'), file('README.md')]);
    world.comments[81] = [{ user: { login: REVIEWER }, body: g5(81, HEAD) }];
    switchOn();
    expect(pass().lines).toEqual([
      'factory-merge: #81 at aaaaaaaa: merged (G5 approved, Factory CI result green, contains main)',
    ]);
  });

  test.each([
    [
      'a draft',
      () => {
        world.pulls[0]!.draft = true;
      },
      'it is a draft',
    ],
    [
      'the hold label',
      () => {
        world.pulls[0]!.labels = [{ name: 'hold' }];
      },
      'it has the hold label',
    ],
    [
      'no G5 verdict',
      () => {
        world.comments[80] = [{ user: { login: REVIEWER }, body: g6(HEAD) }];
      },
      'G5 has not reviewed aaaaaaaa',
    ],
    [
      'G5 asking for changes after approving',
      () => {
        world.comments[80]!.push({
          user: { login: REVIEWER },
          body: g5(80, HEAD, 'CHANGES requested', true),
        });
      },
      "G5's latest verdict (on aaaaaaaa) is CHANGES",
    ],
    [
      'G5 approval by another login',
      () => {
        world.comments[80]![0]!.user.login = 'outsider';
      },
      'G5 has not reviewed aaaaaaaa',
    ],
    [
      'no G6 approval on a script change',
      () => {
        world.comments[80] = [
          { user: { login: REVIEWER }, body: g5(80, HEAD) },
        ];
      },
      'G6 has not approved aaaaaaaa (it changes scripts/factory/x.ts)',
    ],
    [
      'a red Factory CI result',
      () => {
        world.runs[HEAD] = [{ ...green(HEAD), conclusion: 'failure' }];
      },
      'Factory CI result is failure on aaaaaaaa',
    ],
    [
      'Factory CI result still running',
      () => {
        world.runs[HEAD] = [
          { ...green(HEAD), status: 'queued', conclusion: null },
        ];
      },
      'Factory CI result is still running on aaaaaaaa',
    ],
    [
      'a head behind main',
      () => {
        world.compares[HEAD] = {
          status: 'diverged',
          behind_by: 3,
          files: [file('scripts/factory/x.ts')],
        };
      },
      'aaaaaaaa does not contain the current main (3 behind): merge main',
    ],
    [
      'G5 approving another head with another change',
      () => {
        world.comments[80]![0]!.body = g5(80, OLD);
        world.compares[OLD] = ahead([file('scripts/factory/y.ts')]);
      },
      'G5 has not approved aaaaaaaa: its approval of bbbbbbbb does not carry',
    ],
    [
      'G6 approving another head GitHub cannot compare',
      () => {
        world.comments[80]![1]!.body = g6(OLD);
        world.compares[OLD] = 422;
      },
      'G6 has not approved aaaaaaaa: its approval of bbbbbbbb does not carry, GitHub would not compare bbbbbbbb with the base',
    ],
  ])('refuses on %s and says why', (_, change, reason) => {
    mergeable(80);
    switchOn();
    change();
    const { lines, failed } = pass();
    expect(failed).toBe(false);
    expect(merges()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      `factory-merge: #80 at aaaaaaaa: not merged, ${reason}`,
    );
  });

  test.each(['open', 'moved'] as const)(
    'replays factory PR 182 behind main without its G6 verdict (%s)',
    (current) => {
      const number = 182;
      mergeable(number, HEAD, [file('scripts/factory/project.ts')]);
      const pull = world.pulls[0]!;
      pull.body = `<!-- factory-owner: ${OWNER} -->`;
      world.comments[number]!.pop();
      world.compares[HEAD] = {
        ...ahead([file('scripts/factory/project.ts')]),
        status: 'diverged',
        behind_by: 3,
      };
      if (current === 'moved')
        world.reread = {
          [number]: { ...pull, head: { ...pull.head, sha: OLD } },
        };
      switchOn();

      expect(pass().lines[0]).toContain('not merged');
      pass({ now: '2026-12-10T12:06:00Z' });
      expect(merges()).toEqual([]);
      if (current === 'moved') expect(world.notices).toEqual([]);
      else
        expect(world.notices).toEqual([
          {
            owner: OWNER,
            message: expect.stringMatching(/pull\/182.*behind.*G6/),
          },
        ]);
    },
  );

  test('an outstanding review and a later GitHub refusal each notify once on the same head', () => {
    mergeable(80);
    world.pulls[0]!.body = `<!-- factory-owner: ${OWNER} -->`;
    const securityApproval = world.comments[80]!.pop()!;
    switchOn();
    pass();
    world.comments[80]!.push(securityApproval);
    world.mergeFails = 'GraphQL: The branch rules prohibit this merge.';
    pass({ now: '2026-12-10T12:06:00Z' });
    pass({ now: '2026-12-10T12:12:00Z' });
    expect(world.notices.map(({ message }) => message)).toEqual([
      expect.stringContaining('Outstanding approval from G6'),
      expect.stringContaining('GitHub refused the merge'),
    ]);
  });

  test.each(['queued', 'changes'] as const)(
    'leaves the owner asleep when G6 is already %s',
    (status) => {
      mergeable(80);
      world.pulls[0]!.body = `<!-- factory-owner: ${OWNER} -->`;
      world.comments[80]!.pop();
      if (status === 'queued') {
        enqueueReview(
          paths,
          {
            repo: FACTORY_REPO,
            number: 80,
            head: HEAD,
            reviewer: 'g6',
            proofPlan: false,
          },
          new Date(NOW),
        );
      } else {
        world.comments[80]!.push({
          user: { login: REVIEWER },
          body: `g6-changes ${HEAD}`,
        });
      }
      switchOn();
      expect(pass().lines[0]).toContain('not merged');
      expect(world.notices).toEqual([]);
      expect(merges()).toEqual([]);
    },
  );

  test('rearms a deferred refusal when CI goes red and the same refusal recurs', () => {
    mergeable(80);
    world.pulls[0]!.body = `<!-- factory-owner: ${OWNER} -->`;
    world.comments[80]!.pop();
    world.notifyResult = 'absent';
    switchOn();
    pass();
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toHaveLength(
      1,
    );

    world.runs[HEAD] = [{ ...green(HEAD), conclusion: 'failure' }];
    const red = '2026-12-10T12:06:00Z';
    pass({ now: red });
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(red))).toEqual([]);

    world.runs[HEAD] = [green(HEAD, 2)];
    const greenAgain = '2026-12-10T12:12:00Z';
    pass({ now: greenAgain });
    pass({ now: '2026-12-10T12:18:00Z' });
    expect(
      factoryRefusalPrompts(paths, OWNER, 0, new Date(greenAgain)),
    ).toEqual([expect.stringContaining('Outstanding approval from G6')]);
    expect(world.notices).toHaveLength(2);
  });

  test('a pull request from a fork is never merged', () => {
    mergeable(80);
    world.pulls[0]!.head!.repo = { full_name: 'someone/old-factory' };
    switchOn();
    expect(pass().lines[0]).toContain('its branch is not in this repository');
    expect(merges()).toEqual([]);
  });

  test("G5's and G6's approvals of the real #71's 576a7d3 carry to its clean merge of main, df84c95", () => {
    mergeable(71, PR71.head, PR71.headCompare.files);
    world.compares[PR71.head] = PR71.headCompare;
    world.compares[PR71.approved] = PR71.approvedCompare;
    world.proof = { code: 0, stdout: 'clean merge verified\n', stderr: '' };
    world.comments[71] = [
      { user: { login: REVIEWER }, body: g5(71, PR71.approved) },
      { user: { login: REVIEWER }, body: g6(PR71.approved) },
    ];
    switchOn();
    const { lines, merged } = pass();
    expect(merged).toBe(71);
    expect(lines[0]).toContain(
      '#71 at df84c95d: merged (G5 and G6 approved, G5 carried from 576a7d3',
    );
    expect(lines[0]).toContain('G6 carried from 576a7d3');
    expect(proofCalls()).toEqual([
      [
        process.execPath,
        '--experimental-strip-types',
        expect.stringMatching(/\/scripts\/train\/review-clean-merge-run\.ts$/),
        FACTORY_REPO,
        PR71.approved,
        PR71.head,
        PR71_MAIN,
        join(paths.root, 'scratch'),
      ],
    ]);
    // The approved head is compared once for both.
    expect(
      requests().filter((call) =>
        call.some((arg) => arg.endsWith(`compare/main...${PR71.approved}`)),
      ),
    ).toHaveLength(1);
  });

  test("the real #57's approval of 637cba1 does not carry to dff31b2, which changed after merging main", () => {
    mergeable(57, PR57.head, PR57.headCompare.files);
    world.compares[PR57.head] = PR57.headCompare;
    world.compares[PR57.approved] = PR57.approvedCompare;
    world.comments[57] = [
      { user: { login: REVIEWER }, body: g5(57, PR57.approved) },
      { user: { login: REVIEWER }, body: g6(PR57.head) },
    ];
    switchOn();
    const { lines, merged } = pass();
    expect(merged).toBeNull();
    expect(lines[0]).toMatch(
      /#57 at dff31b23: not merged, G5 has not approved dff31b23: its approval of 637cba19 does not carry/,
    );
  });

  test('G6 only carries on #71 when its earlier verdict has a clean-merge proof', () => {
    mergeable(71, PR71.head, PR71.headCompare.files);
    world.compares[PR71.head] = PR71.headCompare;
    world.compares[PR71.approved] = PR71.approvedCompare;
    world.proof = { code: 0, stdout: 'clean merge verified\n', stderr: '' };
    world.comments[71] = [
      { user: { login: REVIEWER }, body: g6(PR71.approved) },
      { user: { login: REVIEWER }, body: g5(71, PR71.head) },
    ];
    switchOn();
    const result = pass();
    expect(result.merged).toBe(71);
    expect(result.lines[0]).toContain('G6 carried from 576a7d3');
    expect(result.lines[0]).not.toContain('G5 carried');
  });

  test.each([
    [PR71_MAIN, 0, '', 'no clean-merge proof'],
    [
      PR71_MAIN,
      1,
      'no clean-merge proof (file modes differ)',
      'no clean-merge proof (file modes differ)',
    ],
    [
      PR71_MAIN,
      1,
      'no clean-merge proof (Git could not reproduce a conflict-free merge tree)',
      'no clean-merge proof (Git could not reproduce a conflict-free merge tree)',
    ],
    [
      HEAD,
      0,
      'clean merge verified\n',
      'no clean-merge proof (main changed or could not be verified)',
    ],
  ])(
    'G6 declines carry without a valid proof on %s (%s, %s)',
    (earlierBase, code, stdout, reason) => {
      mergeable(71, PR71.head, PR71.headCompare.files);
      world.compares[PR71.head] = PR71.headCompare;
      world.compares[PR71.approved] = {
        ...PR71.approvedCompare,
        base_commit: { sha: earlierBase },
      };
      world.proof = { code, stdout, stderr: '' };
      world.comments[71] = [
        { user: { login: REVIEWER }, body: g5(71, PR71.approved) },
        { user: { login: REVIEWER }, body: g6(PR71.approved) },
      ];
      switchOn();
      const { lines, merged } = pass();
      expect(merged).toBeNull();
      expect(lines[0]).toContain(
        `G6 has not approved df84c95d: its approval of 576a7d3e does not carry, ${reason}`,
      );
      expect(lines[0]).not.toContain('G5 has not approved');
      expect(proofCalls()).toHaveLength(earlierBase === PR71_MAIN ? 1 : 0);
    },
  );

  test('G6 does not carry on the real #57, which changed after merging main', () => {
    mergeable(57, PR57.head, PR57.headCompare.files);
    world.compares[PR57.head] = PR57.headCompare;
    world.compares[PR57.approved] = PR57.approvedCompare;
    world.comments[57] = [
      { user: { login: REVIEWER }, body: g5(57, PR57.head) },
      { user: { login: REVIEWER }, body: g6(PR57.approved) },
    ];
    switchOn();
    const result = pass();
    expect(result.merged).toBeNull();
    expect(result.lines[0]).toMatch(
      /#57 at dff31b23: not merged, G6 has not approved dff31b23: its approval of 637cba19 does not carry/,
    );
  });

  describe('a file GitHub gives no patch of (issue 4868)', () => {
    const png = 'docs/shot.png';
    const EARLIER_BASE = sha('e');
    const BASE = sha('d');
    const blobA = { mode: '100644', sha: sha('1') };
    const blobB = { mode: '100644', sha: sha('2') };
    const binary = (extra: Partial<Comparison['files'][number]> = {}) => ({
      filename: png,
      status: 'added',
      additions: 0,
      deletions: 0,
      ...extra,
    });
    /** The trees of a commit with a file at one path, as GitHub lists them. */
    const treesWith = (
      commit: string,
      path: string,
      entry: { mode: string; sha: string } | null,
    ) => {
      const parts = path.split('/');
      const id = (depth: number) =>
        depth === 0 ? commit : commit.slice(0, 39) + depth.toString(16);
      return Object.fromEntries(
        parts.map((part, depth) => [
          id(depth),
          {
            truncated: false,
            tree:
              depth < parts.length - 1
                ? [
                    {
                      path: part,
                      mode: '040000',
                      type: 'tree',
                      sha: id(depth + 1),
                    },
                  ]
                : entry === null
                  ? []
                  : [{ path: part, type: 'blob', ...entry }],
          },
        ]),
      );
    };
    /** G5 approved OLD; its change and the head's are the one PNG. */
    const world80 = (
      atEarlier: typeof blobA | null,
      atHead: typeof blobA | null,
      files = [binary()],
      earlierFiles = files,
      /** What both merge bases have at the PNG's path. */
      atBase: typeof blobA | null = null,
    ) => {
      mergeable(80, HEAD, files);
      world.compares[HEAD] = {
        ...ahead(files),
        merge_base_commit: { sha: BASE },
      };
      world.compares[OLD] = {
        ...ahead(earlierFiles),
        merge_base_commit: { sha: EARLIER_BASE },
      };
      world.comments[80]![0]!.body = g5(80, OLD);
      world.trees = {
        ...treesWith(EARLIER_BASE, png, atBase),
        ...treesWith(BASE, png, atBase),
        ...treesWith(OLD, png, atEarlier),
        ...treesWith(HEAD, png, atHead),
      };
      switchOn();
    };

    test('G5 carries across an unchanged PNG and the pull request merges', () => {
      world80(blobA, blobA);
      expect(pass().merged).toBe(80);
    });

    type Case = [
      string,
      typeof blobA | null,
      typeof blobA | null,
      string,
      Comparison['files']?,
      Comparison['files']?,
      (typeof blobA | null)?,
    ];
    test.each<Case>([
      [
        'a re-rendered PNG',
        blobA,
        blobB,
        `${png} is a different file at aaaaaaaa than at bbbbbbbb`,
      ],
      [
        'a PNG whose mode changed',
        blobA,
        { ...blobA, mode: '100755' },
        `${png} has mode 100755 at aaaaaaaa but 100644 at bbbbbbbb`,
      ],
      [
        'a PNG deleted at the head but modified at the approved head',
        blobA,
        null,
        `${png} is removed at aaaaaaaa but modified at bbbbbbbb`,
        [binary({ status: 'removed' })],
        [binary({ status: 'modified' })],
        blobA,
      ],
      [
        'a PNG listed as modified that the head does not have',
        blobA,
        null,
        `could not read the objects of ${png} at aaaaaaaa`,
        [binary({ status: 'modified' })],
        undefined,
        blobA,
      ],
    ])(
      'G5 does not carry across %s',
      (_name, atEarlier, atHead, reason, files, earlierFiles, atBase) => {
        world80(atEarlier, atHead, files, earlierFiles, atBase);
        const result = pass();
        expect(result.merged).toBeNull();
        expect(result.lines[0]).toContain(
          `G5 has not approved aaaaaaaa: its approval of bbbbbbbb does not carry, ${reason}`,
        );
        expect(merges()).toEqual([]);
      },
    );

    test('G5 does not carry when the old name of a renamed PNG changed on main', () => {
      const renamed = binary({
        status: 'renamed',
        previous_filename: 'old.png',
      });
      world80(blobB, blobB, [renamed]);
      world.trees = {
        ...treesWith(EARLIER_BASE, 'old.png', blobA),
        ...treesWith(BASE, 'old.png', blobB),
        ...treesWith(OLD, png, blobB),
        ...treesWith(HEAD, png, blobB),
      };
      const result = pass();
      expect(result.merged).toBeNull();
      expect(result.lines[0]).toContain(
        `old.png -> ${png} was a different file at the merge base of aaaaaaaa than at that of bbbbbbbb`,
      );
    });

    test('G5 does not carry when GitHub will not list the objects', () => {
      world80(blobA, blobA);
      world.trees = {};
      const result = pass();
      expect(result.merged).toBeNull();
      expect(result.lines[0]).toContain(
        `its approval of bbbbbbbb does not carry, could not read the objects of ${png} at bbbbbbbb`,
      );
    });

    test('a tree GitHub cuts short leaves the file unread', () => {
      world80(blobA, blobA);
      world.trees![HEAD] = { truncated: true, tree: [] };
      const result = pass();
      expect(result.merged).toBeNull();
      expect(result.lines[0]).toContain(
        `could not read the objects of ${png} at aaaaaaaa`,
      );
    });

    test('a tree read that fails for another reason makes the pass unreadable, with no refusal', () => {
      world80(blobA, blobA);
      world.pulls[0]!.body = `<!-- factory-owner: ${OWNER} -->`;
      world.failing = (path) => path.startsWith('git/trees/');
      const result = pass();
      expect(result.merged).toBeNull();
      expect(result.lines.join('\n')).toContain('git/trees/');
      expect(result.lines.join('\n')).not.toContain('does not carry');
      expect(world.notices).toEqual([]);
      expect(merges()).toEqual([]);
      // The next pass reads again, and carries.
      world.failing = undefined;
      expect(pass({ now: '2026-12-10T12:05:00Z' }).merged).toBe(80);
    });

    test('objects GitHub put in its answer are not trusted', () => {
      world80(blobA, blobA);
      // The objects cannot be read, so only what the answer claims is left.
      world.trees = {};
      const claimed = { base: null, head: blobA };
      for (const sha of [HEAD, OLD])
        for (const file of (world.compares[sha] as Comparison).files)
          file.blobs = claimed;
      const result = pass();
      expect(result.merged).toBeNull();
      expect(result.lines[0]).toContain(
        `could not read the objects of ${png} at bbbbbbbb`,
      );
    });

    test('a head approved where it stands reads no tree for its objects', () => {
      mergeable(80, HEAD, [binary()]);
      world.compares[HEAD] = {
        ...(world.compares[HEAD] as Comparison),
        merge_base_commit: { sha: BASE },
      };
      switchOn();
      expect(pass().merged).toBe(80);
      expect(
        world.calls.filter((call) =>
          call.some((arg) => /git\/trees/.test(arg)),
        ),
      ).toEqual([]);
    });

    test('a file with a patch reads no tree', () => {
      mergeable(80);
      world.compares[OLD] = ahead([file('scripts/factory/x.ts')]);
      world.comments[80]![0]!.body = g5(80, OLD);
      switchOn();
      expect(pass().merged).toBe(80);
      expect(
        world.calls.filter((call) =>
          call.some((arg) => /git\/trees/.test(arg)),
        ),
      ).toEqual([]);
    });
  });

  const script = file('scripts/factory/x.ts');
  const doc = file('docs/change.md');
  test.each([
    [
      'a hand-resolved merge',
      [
        file(
          script.filename,
          '@@ -1,1 +1,1 @@\n-main version\n+resolved version',
        ),
      ],
      [script],
      'scripts/factory/x.ts changes differently at aaaaaaaa',
    ],
    [
      'a file added',
      [script, doc],
      [script],
      'docs/change.md changes at aaaaaaaa but not at bbbbbbbb',
    ],
    [
      'a file dropped',
      [script],
      [script, doc],
      'docs/change.md changes at bbbbbbbb but not at aaaaaaaa',
    ],
    [
      'a file list that might be cut short',
      [script, ...Array.from({ length: 299 }, (_, n) => file(`docs/${n}.md`))],
      [script],
      'GitHub may have cut the files of aaaaaaaa short',
    ],
  ] as const)('G6 does not carry on %s', (_name, files, earlier, reason) => {
    mergeable(80, HEAD, [...files]);
    world.compares[OLD] = ahead([...earlier]);
    world.comments[80]![1]!.body = g6(OLD);
    switchOn();
    const result = pass();
    expect(result.merged).toBeNull();
    expect(result.lines[0]).toContain(
      `G6 has not approved aaaaaaaa: its approval of bbbbbbbb does not carry, ${reason}`,
    );
    expect(merges()).toEqual([]);
  });

  test('what cannot be read refuses and fails the pass', () => {
    mergeable(80);
    switchOn();
    world.failing = (path) => path.startsWith('issues/80/comments');
    const comments = pass({ write: false });
    expect(comments.failed).toBe(true);
    expect(comments.lines[0]).toContain(
      '#80 at aaaaaaaa: not merged, could not read issues/80/comments',
    );
    world.failing = (path) => path.startsWith('commits/');
    expect(pass({ write: false }).lines[0]).toContain(
      'could not read commits/',
    );
    world.failing = (path) => path.startsWith('compare/');
    const compare = pass({ write: false });
    expect(compare.failed).toBe(true);
    expect(compare.lines[0]).toContain('could not read compare/main...');
    world.failing = (path) => path.startsWith('pulls?');
    const list = pass({ write: false });
    expect(list.failed).toBe(true);
    expect(list.lines).toEqual([
      'factory-merge: could not list the open pull requests: pulls: gh: Server Error (HTTP 500)',
    ]);
    expect(merges()).toEqual([]);
  });

  test('a head GitHub will not compare is refused', () => {
    mergeable(80);
    world.compares[HEAD] = 404;
    expect(pass({ write: false }).lines[0]).toContain(
      'not merged, GitHub would not compare it with main',
    );
  });

  test('a pull request that changed after the list is read again and not merged', () => {
    mergeable(80);
    switchOn();
    world.reread = { 80: { ...world.pulls[0]!, labels: [{ name: 'hold' }] } };
    expect(pass().lines[0]).toContain('not merged, it has the hold label');
    world.reread = {
      80: {
        ...world.pulls[0]!,
        head: { sha: OLD, repo: { full_name: FACTORY_REPO } },
      },
    };
    expect(pass({ now: '2026-12-10T12:06:00Z' }).lines[0]).toContain(
      'not merged, its head moved',
    );
    expect(merges()).toEqual([]);
  });

  test('a merge GitHub refuses (a push since, the ruleset) fails the pass and says so', () => {
    mergeable(80);
    switchOn();
    world.mergeFails =
      'GraphQL: Head branch was modified. Review and try the merge again.';
    const { lines, failed, merged } = pass();
    expect(failed).toBe(true);
    expect(merged).toBeNull();
    expect(lines[0]).toContain(
      '#80 at aaaaaaaa: merge refused by GitHub: GraphQL: Head branch was modified',
    );
  });

  // The real refusal of #85 on 2026-12-10, twice, five minutes apart.
  const GITHUB_SIDE =
    'GraphQL: Something went wrong while executing your query on 2026-12-10T17:08:09Z. Please include `FDD8:140D49:18810D:2660A0:6B1ADC77` when reporting this issue.';
  const owned = (number: number) => {
    const body = `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3462`;
    mergeable(number);
    world.pulls.at(-1)!.body = body;
    world.mergedPulls[number] = { body, sha: MERGE_SHA };
    switchOn();
  };

  test("an error on GitHub's side is tried again in the same pass, after a wait", () => {
    owned(80);
    world.mergeFailures = [GITHUB_SIDE, GITHUB_SIDE];
    const { lines, failed, merged } = pass();
    expect(merged).toBe(80);
    expect(failed).toBe(false);
    expect(merges()).toHaveLength(MERGE_TRIES);
    expect(world.waits).toEqual([MERGE_RETRY_WAIT_MS, 2 * MERGE_RETRY_WAIT_MS]);
    expect(lines[0]).toBe(
      'factory-merge: #80 at aaaaaaaa: merged (G5 and G6 approved, Factory CI result green, contains main)',
    );
    expect(world.notices.map((notice) => notice.message)).toEqual([
      expect.stringContaining('landed as'),
    ]);
  });

  test('a failed call that merged all the same is a merge, not another try', () => {
    owned(80);
    world.mergeFails = GITHUB_SIDE;
    world.landsAnyway = true;
    expect(pass()).toMatchObject({ merged: 80, failed: false });
    expect(merges()).toHaveLength(1);
    expect(world.issues).toEqual({ 3462: 'closed' });
  });

  test('a head that moves between tries is not merged again', () => {
    owned(80);
    world.mergeFails = GITHUB_SIDE;
    world.afterMerge = () => {
      world.reread = {
        80: {
          ...world.pulls[0]!,
          head: { sha: sha('d'), repo: { full_name: FACTORY_REPO } },
        },
      };
    };
    const { lines, merged } = pass();
    expect(merged).toBeNull();
    expect(merges()).toHaveLength(1);
    expect(lines[0]).toBe(
      'factory-merge: #80 at aaaaaaaa: not merged, its head moved',
    );
    expect(world.notices).toEqual([]);
  });

  test('when every try fails, the owner is told once per head that it need not watch', () => {
    owned(80);
    world.mergeFails = GITHUB_SIDE;
    const first = pass();
    expect(first).toMatchObject({ merged: null, failed: true });
    expect(merges()).toHaveLength(MERGE_TRIES);
    expect(first.lines).toEqual([
      "factory-merge: #80 at aaaaaaaa: merge refused by GitHub (an error on GitHub's side, 3 tries): GraphQL: Something went wrong while executing your query",
    ]);
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          'GitHub failed the merge on its side (GraphQL: Something went wrong while executing your query). The factory tries again on its next pass, every 5 minutes, and messages you when it lands. Nothing for you to do',
        ),
      },
    ]);

    // The next pass fails the same way: the same line, and no second notice.
    const second = pass({ now: '2026-12-10T12:05:00Z' });
    expect(second.lines, second.lines.join('\n')).toEqual([]);
    expect(world.notices).toHaveLength(1);

    // It lands on the third.
    delete world.mergeFails;
    expect(pass({ now: '2026-12-10T12:10:00Z' }).merged).toBe(80);
    expect(world.notices.at(-1)!.message).toContain('landed as');
  });

  test("a refusal of GitHub's rules is not tried again, and the owner is told to look", () => {
    owned(80);
    world.mergeFails =
      'GraphQL: Head branch was modified. Review and try the merge again.';
    expect(pass()).toMatchObject({ merged: null, failed: true });
    expect(merges()).toHaveLength(1);
    expect(world.waits).toEqual([]);
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          'GitHub refused the merge: GraphQL: Head branch was modified. Review and try the merge again.. If that is your branch',
        ),
      },
    ]);
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toEqual([]);
  });

  test('defers an actionable merge refusal, but excludes a transient GitHub failure', () => {
    owned(80);
    world.notifyResult = 'absent';
    world.mergeFails = GITHUB_SIDE;
    pass();
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(NOW))).toEqual([]);

    world.mergeFails = 'GraphQL: The branch rules prohibit this merge.';
    world.notifyResult = false;
    const next = '2026-12-10T12:05:00Z';
    pass({ now: next });
    expect(factoryRefusalPrompts(paths, OWNER, 0, new Date(next))).toEqual([
      expect.stringContaining('Check the PR and its branch rules'),
    ]);
    expect(
      factoryRefusalPrompts(paths, 'other-owner', 0, new Date(next)),
    ).toEqual([]);
    expect(
      factoryRefusalPrompts(paths, OWNER, Date.parse(next), new Date(next)),
    ).toEqual([]);
  });

  test.each([
    [{ stderr: GITHUB_SIDE }, true],
    [{ stderr: 'gh: Server Error (HTTP 502)' }, true],
    [{ stderr: 'gh: Service Unavailable (HTTP 503)' }, true],
    [
      {
        stderr:
          'Post "https://api.github.com/graphql": read tcp: connection reset (ECONNRESET)',
      },
      true,
    ],
    [{ stderr: '', signal: 'SIGTERM' }, true],
    [
      {
        stderr:
          'GraphQL: Head branch was modified. Review and try the merge again.',
      },
      false,
    ],
    [{ stderr: 'GraphQL: Pull request is not mergeable' }, false],
    [{ stderr: 'gh: Not Found (HTTP 404)' }, false],
    [{ stderr: 'GraphQL: Repository rule violations found' }, false],
  ])('serverError(%j) is %s', (failure, expected) => {
    expect(serverError({ code: 1, stdout: '', ...failure })).toBe(expected);
  });

  test('merges one pull request a pass, oldest first: main moves under the rest', () => {
    mergeable(80);
    mergeable(82, sha('c'));
    switchOn();
    const { lines, merged } = pass();
    expect(merged).toBe(80);
    expect(merges()).toHaveLength(1);
    expect(lines[1]).toBe(
      'factory-merge: #82 at cccccccc: not merged, main moved (#80 merged)',
    );
  });

  test('stops before the GitHub rate limit', () => {
    mergeable(80);
    switchOn();
    world.remaining = 100;
    const { lines } = pass();
    expect(lines[0]).toContain('so this run was skipped');
    expect(requests()).toEqual([]);
  });
});

describe('product issue follow-up after a factory merge', () => {
  const stage = (body: string) => {
    mergeable(80);
    world.mergedPulls[80] = { body, sha: MERGE_SHA };
    switchOn();
  };

  test.each([
    [`Fixes: ${PRODUCT_REPO}#3555`, [3555]],
    [
      `Fixes: ${REPO_NAME}#3555\r\nFixes: ${PRODUCT_REPO}#3556\r\nFixes: ${REPO_NAME}#3555`,
      [3555, 3556],
    ],
  ])(
    'closes exactly the issues named by %j and tells the owner',
    (body, issues) => {
      stage('<!-- factory-owner: ' + OWNER + ' -->\n\n' + body);
      expect(pass()).toMatchObject({ merged: 80, failed: false });
      expect(world.issues).toEqual(
        Object.fromEntries(issues.map((issue) => [issue, 'closed'])),
      );
      for (const issue of issues) {
        expect(world.issueNotes[issue]).toHaveLength(1);
        expect(world.issueNotes[issue]![0]).toContain(
          'https://github.com/' + FACTORY_REPO + '/pull/80',
        );
        expect(world.issueNotes[issue]![0]).toContain(MERGE_SHA);
      }
      expect(world.notices).toEqual([
        {
          owner: OWNER,
          message:
            'https://github.com/' +
            FACTORY_REPO +
            '/pull/80 landed as ' +
            MERGE_SHA +
            '. If main goes red from it, revert within 15 minutes.',
        },
      ]);
    },
  );

  test('mentions, quoted lines and lookalikes close nothing', () => {
    stage(
      [
        `Refs: ${PRODUCT_REPO}#3555`,
        `This fixes: ${PRODUCT_REPO}#3556`,
        `> Fixes: ${REPO_NAME}#3557`,
        '',
        '~'.repeat(3),
        `Fixes: ${REPO_NAME}#3558`,
        '~'.repeat(3),
        '<!--',
        `Fixes: ${REPO_NAME}#3559`,
        '-->',
        `Fixes: someone/${REPO_NAME}#3560`,
        `Fixes: ${REPO_NAME}#3561 for now`,
        `Fixes: <!-- optional -->${REPO_NAME}#3562`,
      ].join('\n'),
    );
    expect(pass()).toMatchObject({ merged: 80, failed: false });
    expect(world.issueNotes).toEqual({});
    expect(world.issues).toEqual({});
  });

  test('a failed close keeps retrying without blocking another merge', () => {
    stage(`Fixes: ${REPO_NAME}#3555`);
    world.closeFails = 3555;
    expect(pass()).toMatchObject({ merged: 80, failed: true });

    world.pulls = [];
    mergeable(82);
    expect(pass({ now: '2026-12-10T12:05:00Z' })).toMatchObject({
      merged: 82,
      failed: true,
    });
    expect(world.issueNotes[3555]).toHaveLength(1);
  });

  test('a refused or dry merge has no follow-up side effects', () => {
    stage('<!-- factory-owner: ' + OWNER + ` -->\n\nFixes: ${REPO_NAME}#3555`);
    expect(pass({ write: false }).merged).toBeNull();
    world.mergeFails = 'merge refused';
    expect(pass()).toMatchObject({ merged: null, failed: true });
    expect(world.issueNotes).toEqual({});
    expect(world.notices).toEqual([]);
  });

  test('retries only failed work after the PR leaves the open list', () => {
    stage(
      '<!-- factory-owner: ' +
        OWNER +
        ` -->\n\nFixes: ${REPO_NAME}#3555\nFixes: ${REPO_NAME}#3556`,
    );
    world.closeFails = 3555;
    const first = pass();
    expect(first).toMatchObject({ merged: 80, failed: true });
    expect(first.lines.join('\n')).toContain('3555');
    expect(world.issues).toEqual({ 3556: 'closed' });
    expect(world.issueNotes[3555]).toHaveLength(1);
    expect(world.notices).toEqual([]);

    delete world.closeFails;
    world.pulls = [];
    expect(pass({ now: '2026-12-10T12:05:00Z' })).toMatchObject({
      merged: null,
      failed: false,
    });
    expect(merges()).toHaveLength(1);
    expect(world.issueNotes[3555]).toHaveLength(1);
    expect(world.issueNotes[3556]).toHaveLength(1);
    expect(world.issues).toEqual({ 3555: 'closed', 3556: 'closed' });
    expect(world.notices).toHaveLength(1);
  });
});

describe('its pace and its requests', () => {
  test(`a writing pass runs at most every ${PASS_EVERY_MS / 60_000} minutes and prints a line only when it changed`, () => {
    mergeable(80);
    world.comments[80] = [];
    expect(pass().lines).toHaveLength(1);
    const before = world.calls.length;
    expect(pass({ now: '2026-12-10T12:04:00Z' }).lines).toEqual([]);
    expect(world.calls.length).toBe(before);
    expect(pass({ now: '2026-12-10T12:05:00Z' }).lines).toEqual([]);
    world.runs[HEAD] = [];
    world.comments[80] = [{ user: { login: REVIEWER }, body: g5(80, HEAD) }];
    world.pulls[0]!.updated_at = '2026-12-10T12:06:00Z';
    expect(pass({ now: '2026-12-10T12:10:00Z' }).lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: not merged, Factory CI result has not run on aaaaaaaa',
    ]);
  });

  test('a pull request waiting for review costs no request until it changes, or for 30 minutes', () => {
    mergeable(80);
    world.comments[80] = [];
    pass();
    const comments = () =>
      requests().filter((call) =>
        call.some((arg) => arg.includes('issues/80/comments')),
      ).length;
    expect(comments()).toBe(1);
    pass({ now: '2026-12-10T12:05:00Z' });
    pass({ now: '2026-12-10T12:10:00Z' });
    expect(comments()).toBe(1);
    world.pulls[0]!.updated_at = '2026-12-10T12:12:00Z';
    pass({ now: '2026-12-10T12:15:00Z' });
    expect(comments()).toBe(2);
    pass({ now: '2026-12-10T12:46:00Z' });
    expect(comments()).toBe(3);
  });

  test('an approved pull request is always read afresh, never from what an earlier pass kept', () => {
    mergeable(80);
    world.runs[HEAD] = [];
    pass();
    pass({ now: '2026-12-10T12:05:00Z' });
    expect(
      requests().filter((call) =>
        call.some((arg) => arg.includes('issues/80/comments')),
      ),
    ).toHaveLength(2);
  });

  test('a merge without follow-up work adds only one read to confirm the landing', () => {
    mergeable(80);
    switchOn();
    pass();
    expect(
      requests().map(
        (call) =>
          call
            .find((arg) => arg.startsWith('repos/'))!
            .split('/')
            .slice(3)
            .join('/')
            .split('?')[0],
      ),
    ).toEqual([
      'pulls',
      'issues/80/comments',
      `commits/${HEAD}/check-runs`,
      `compare/main...${HEAD}`,
      'pulls/80',
      'pulls/80',
    ]);
    expect(merges()).toHaveLength(1);
  });

  test('state of closed pull requests is dropped', () => {
    mergeable(80);
    world.comments[80] = [];
    pass();
    world.pulls = [];
    pass({ now: '2026-12-10T12:05:00Z' });
    const kept = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    ) as { said: object; reviews: object };
    expect(kept.said).toEqual({});
    expect(kept.reviews).toEqual({});
  });
});

describe('another project, from its own config', () => {
  const OTHER: Project = {
    repo: 'acme/app',
    label: 'App',
    base: 'trunk',
    reviewerLogin: 'review-bot',
    reviewers: [
      { name: 'QA', header: /^QA ok (?<sha>[0-9a-f]{40})/ },
      {
        name: 'Security',
        header: /^SEC (?<sha>[0-9a-f]{40})/,
        needed: (path) => path.startsWith('infra/'),
      },
    ],
    requiredChecks: [
      { name: 'build', app: { id: 7, slug: 'ci' } },
      { name: 'e2e', app: { id: 7, slug: 'ci' } },
    ],
    mergeMethod: 'rebase',
    holdLabel: 'wait',
  };
  const check = (name: string, head = HEAD): CheckRun => ({
    id: name === 'build' ? 1 : 2,
    name,
    head_sha: head,
    status: 'completed',
    conclusion: 'success',
    app: { id: 7, slug: 'ci' },
  });
  beforeEach(() => {
    world.repo = OTHER.repo;
    world.pulls.push({
      number: 9,
      state: 'open',
      draft: false,
      updated_at: '2026-12-10T11:00:00Z',
      labels: [],
      base: { ref: 'trunk' },
      head: { sha: HEAD, repo: { full_name: OTHER.repo } },
    });
    world.comments[9] = [
      { user: { login: 'review-bot' }, body: `QA ok ${HEAD}` },
    ];
    world.runs[HEAD] = [check('build'), check('e2e')];
    world.compares[HEAD] = ahead([file('src/app.ts')]);
    switchOn();
  });
  const otherPass = (now = NOW) =>
    factoryMerge({
      paths,
      run,
      now: new Date(now),
      write: true,
      project: OTHER,
    });

  test('merges by its own method into its own base, with its own reviewers and checks', () => {
    const { lines, merged } = otherPass();
    expect(merged).toBe(9);
    expect(merges()).toEqual([
      [
        'gh',
        'pr',
        'merge',
        '9',
        '--repo',
        'acme/app',
        '--rebase',
        '--match-head-commit',
        HEAD,
      ],
    ]);
    expect(lines).toEqual([
      'factory-merge: #9 at aaaaaaaa: merged (QA approved, build, e2e green, contains trunk)',
    ]);
    expect(requests()[0]!.join(' ')).toContain(
      'repos/acme/app/pulls?state=open&base=trunk',
    );
  });

  test('every required check counts, and a reviewer is needed only for its paths', () => {
    world.runs[HEAD] = [check('build')];
    expect(otherPass().lines[0]).toContain(
      'not merged, e2e has not run on aaaaaaaa',
    );
    world.runs[HEAD] = [check('build'), check('e2e')];
    world.compares[HEAD] = ahead([file('infra/main.tf')]);
    expect(otherPass('2026-12-10T12:06:00Z').lines[0]).toContain(
      'not merged, Security has not approved aaaaaaaa (it changes infra/main.tf)',
    );
  });

  test('its hold label and its reviewer login are its own', () => {
    world.comments[9] = [{ user: { login: REVIEWER }, body: `QA ok ${HEAD}` }];
    expect(otherPass().lines[0]).toContain('QA has not approved aaaaaaaa');
    world.pulls[0]!.labels = [{ name: 'wait' }];
    expect(
      factoryMerge({
        paths,
        run,
        now: new Date('2026-12-10T12:06:00Z'),
        write: true,
        project: OTHER,
      }).lines[0],
    ).toContain('it has the wait label');
  });
});

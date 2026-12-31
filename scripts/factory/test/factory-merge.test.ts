import {
  ordinary,
  project as controlsProject,
  settingsChange,
  settingsObjects,
  source as committedProject,
} from './review-settings-fixture.ts';
import { turnLines } from '../merge-turns.ts';
import { MARKER, MARKER_TEXT } from '../scratch.ts';
import { appendLines } from '../log.ts';
import {
  enqueueReview,
  readReviews,
  REVIEW_ROLLOUT,
} from '../review-request.ts';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as judgeInput from '../../train/fixed-issues.ts';
import { useNamePolicy } from '../../ci/project-names.ts';
import { SHORT, TEST_POLICY } from '../../ci/test/name-policy-fixture.ts';
import {
  baseProblem,
  carryProblem,
  checkProblem,
  asRead,
  type CheckRun,
  type Comparison,
  DEFAULT_BRANCH_UPDATES_IN_FLIGHT,
  factoryMerge,
  factoryRefusalPrompts,
  forkNeeds,
  FORK_TEXT_LIMIT,
  MERGE_RETRY_WAIT_MS,
  MERGE_TRIES,
  neededFor,
  PASS_EVERY_MS,
  type Pull,
  pullProblem,
  serverError,
  UPDATED_CI_WAIT_MS,
  verdictProblem,
  verdicts,
} from '../factory-merge.ts';
import { reviewFacts } from '../review-facts.ts';
import { PRODUCT_DIR } from '../product.ts';
import { FACTORY, PRODUCT_REPO, type Project } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { factoryPaths, type Paths } from '../log.ts';
import { emptyState } from '../fold.ts';
import { mergeJobReason, readFactoryMerge, statusLines } from '../status.ts';
import { realRunner, type Runner } from '../runner.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { ContractTarget } from '../contract-runs.ts';

const CONTRACT_TARGETS: ContractTarget[] = [
  { context: 'Contract: project 1', repo: 'owner/project', url: 'u' },
];
import type { RecoverPull, RecoveryTarget } from '../pr-recovery.ts';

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
const SUCCESSOR = 'a3f7d9fd-3ec5-42c7-9efb-a6b10827ca31';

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
    // The app's style sheets are build input (esbuild inlines an @import).
    ['scripts/factory/dashboard/ui/style.css', true],
    ['scripts/factory/dashboard/ui/setup.css', true],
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
    ['scripts/factory/dashboard/src/views.ts', true],
    ['scripts/factory/dashboard/src/access.ts', true],
    ['scripts/factory/dashboard/ui/app.tsx', true],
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

  test("a title or body that names a project is no candidate in the factory's public repository, and a project's own pull request may name itself", () => {
    // A placeholder project's short name (name-policy-fixture.ts).
    const short = SHORT;
    onTestFinished(useNamePolicy(TEST_POLICY));
    const guard = {
      factoryRepo: FACTORY_REPO.toLowerCase(),
      terms: ['acme/storefront', 'storefront'],
    };
    expect(
      pullProblem(FACTORY, pull({ title: `Fix the ${short} stall` }), guard),
    ).toBe('its title or body names a project');
    expect(
      pullProblem(FACTORY, pull({ body: `Seen on ${short} #12.` }), guard),
    ).toBe('its title or body names a project');
    // A registered project the policy does not know is a name too.
    expect(
      pullProblem(FACTORY, pull({ body: 'Seen on acme/storefront.' }), guard),
    ).toBe('its title or body names a project');
    expect(
      pullProblem(
        FACTORY,
        pull({
          title: 'Hold a project whose areas are incomplete',
          body: 'A generic change.\n<!-- factory-owner-project: storefront -->',
        }),
        guard,
      ),
    ).toBeNull();
    // The project's own repository: its pull requests cite it by design.
    const product = { ...FACTORY, repo: 'acme/storefront' };
    expect(
      pullProblem(
        product,
        pull({
          title: `Fix the ${short} stall on storefront`,
          body: `Seen on acme/storefront#12 and ${short} #13.`,
          head: { sha: HEAD, repo: { full_name: 'acme/storefront' } },
        }),
        guard,
      ),
    ).toBeNull();
    // Outside an installation nothing is the factory's repository.
    expect(
      pullProblem(FACTORY, pull({ title: `Fix the ${short} stall` }), {
        factoryRepo: undefined,
        terms: [],
      }),
    ).toBeNull();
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
  settingsObjects?: Record<string, unknown>;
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
  mergedPulls: Record<
    number,
    {
      body: string;
      sha: string;
      head?: string;
      mergedBy?: string;
      /** The head's repository, the factory's own unless a fork's. */
      headRepo?: string | null;
    }
  >;
  issues: Record<number, 'open' | 'closed'>;
  /** GitHub's closingIssuesReferences of a pull request, none by default. */
  closing?: Record<number, { repo: string; number: number }[]>;
  /** The head GitHub answers them at, the pull request's own by default. */
  closingHead?: Record<number, string>;
  /** Their total count, when more than one page. */
  closingTotal?: Record<number, number>;
  closingDown?: boolean;
  issueNotes: Record<number, string[]>;
  closeFails?: number;
  notices: { owner: string; message: string }[];
  failing?: (path: string) => boolean;
  // Issues of another repository (acme/other), which a fork may also close.
  otherIssues?: Record<number, string>;
  proof?: { code: number; stdout: string; stderr: string };
  /** When set, runs the verifier subprocess for real with this PATH (mapping FACTORY_REPO to a local bare remote). */
  realProofPath?: string;
  /** Optional FACTORY_CI_RUNNER variable value; unset returns HTTP 404 (hosted runners). */
  ciRunner?: string;
  /** Self-hosted runners returned by actions/runners. */
  runners?: { id: number; status: string; labels: { name: string }[] }[];
  /** Repository variables by name; one that is absent answers 404. */
  variables?: Record<string, string>;
  /** Comments the pass posted on this repository's pull requests. */
  posted?: { number: number; body: string }[];
  /** Each pull request's issue events (labels added and removed). */
  events?: Record<
    number,
    {
      event: string;
      label: { name: string };
      actor: { login: string };
      created_at: string;
    }[]
  >;
  /** Closed pull requests, newest update first. */
  closed?: Pull[];
  /** The review-gates environment, as GitHub answers for it; absent answers 404. */
  environment?: unknown;
  /** Its deployment branch policies. */
  branchPolicies?: unknown[];
  /** The repository's rulesets, listed and each by id. */
  rulesets?: unknown[];
  rulesetDetails?: Record<number, unknown>;
  /** Workflow dispatches the pass asked for, as `gh` arguments. */
  dispatched?: string[][];
  /** A dispatch GitHub refuses. */
  dispatchFails?: boolean;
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

  if (command === process.execPath && world.realProofPath)
    return realRunner(command, args, {
      ...options,
      env: { ...process.env, PATH: world.realProofPath },
    });

  if (
    command === process.execPath &&
    args[1]?.endsWith('/scripts/factory/review-clean-merge-run.ts')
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
  if (command === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
    const number = Number(
      args.find((arg) => arg.startsWith('number='))?.slice(7),
    );
    if (world.closingDown) return { code: 1, stdout: '', stderr: 'HTTP 502' };
    const refs = world.closing?.[number] ?? [];
    const open = world.pulls.find((one) => one.number === number);
    return ok({
      data: {
        repository: {
          pullRequest: {
            headRefOid:
              world.closingHead?.[number] ??
              open?.head?.sha ??
              world.mergedPulls[number]?.head ??
              HEAD,
            closingIssuesReferences: {
              totalCount: world.closingTotal?.[number] ?? refs.length,
              nodes: refs.map(({ repo, number: issue }) => ({
                number: issue,
                repository: { nameWithOwner: repo },
              })),
            },
          },
        },
      },
    });
  }
  if (args[1] === 'rate_limit')
    return ok({
      resources: { core: { limit: 5000, remaining: world.remaining } },
    });
  const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
  if (path.startsWith('repos/acme/other/issues/')) {
    const number = Number(path.split('/')[4]);
    const other = (world.otherIssues ??= {});
    if (args.includes('PATCH'))
      return ok({
        state: (other[number] = args.includes('state=open')
          ? 'open'
          : 'closed'),
      });
    return ok({ state: other[number] ?? 'open' });
  }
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
      const state = args.includes('state=open') ? 'open' : 'closed';
      world.issues[number] = state;
      return ok({ state });
    }
    if (path.includes('/comments'))
      return ok([
        notes.map((body, index) => ({
          id: index + 1,
          author_association: 'OWNER',
          body,
          user: { login: REVIEWER },
        })),
      ]);
    return ok({ state: world.issues[number] ?? 'open' });
  }
  const repo = world.repo ?? FACTORY_REPO;
  expect(path.startsWith(`repos/${repo}/`)).toBe(true);
  const rest = path.slice(`repos/${repo}/`.length);
  if (world.failing?.(rest))
    return { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 500)' };
  if (rest.startsWith('pulls?state=closed')) return ok(world.closed ?? []);
  if (rest.startsWith('pulls?')) return ok(world.pulls);
  const posting = /^issues\/(\d+)\/comments$/.exec(rest);
  if (posting && args.includes('POST')) {
    const body = args.find((arg) => arg.startsWith('body='))!.slice(5);
    (world.posted ??= []).push({ number: Number(posting[1]), body });
    return ok({ id: 9000 + world.posted.length, created_at: NOW });
  }
  const labelling = /^issues\/(\d+)\/labels(?:\/(.+))?$/.exec(rest);
  if (labelling) {
    const pull = world.pulls.find(
      (one) => one.number === Number(labelling[1]),
    )!;
    if (args.includes('DELETE'))
      pull.labels = (pull.labels ?? []).filter(
        (label) => label.name !== decodeURIComponent(labelling[2]!),
      );
    else
      pull.labels = [
        ...(pull.labels ?? []),
        { name: args.find((arg) => arg.startsWith('labels[]='))!.slice(9) },
      ];
    return ok([]);
  }
  const events = /^issues\/(\d+)\/events\?/.exec(rest);
  if (events) return ok([world.events?.[Number(events[1])] ?? []]);
  const one = /^pulls\/(\d+)$/.exec(rest);
  if (one) {
    const number = Number(one[1]);
    const landing = world.mergedPulls[number] ?? { body: '', sha: MERGE_SHA };
    if (world.landed.has(number))
      return ok({
        number,
        state: 'closed',
        merged: true,
        merged_at: NOW,
        merge_commit_sha: landing.sha,
        body: landing.body,
        head: {
          sha: landing.head ?? HEAD,
          repo:
            landing.headRepo === null
              ? null
              : { full_name: landing.headRepo ?? FACTORY_REPO },
        },
        ...(landing.mergedBy ? { merged_by: { login: landing.mergedBy } } : {}),
      });
    const closed = world.closed?.find((pull) => pull.number === number);
    if (closed) return ok(closed);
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
  if (world.settingsObjects && Object.hasOwn(world.settingsObjects, rest))
    return ok(world.settingsObjects[rest]);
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
  if (rest === 'actions/variables/FACTORY_CI_RUNNER') {
    if (world.ciRunner === undefined)
      return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    return ok({ name: 'FACTORY_CI_RUNNER', value: world.ciRunner });
  }
  const variable = /^actions\/variables\/([A-Z_]+)$/.exec(rest);
  if (variable) {
    const value = world.variables?.[variable[1]!];
    return value === undefined
      ? { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }
      : ok({
          name: variable[1],
          value,
          updated_at: '2026-12-10T10:00:00Z',
        });
  }
  if (rest === 'environments/review-gates')
    return world.environment
      ? ok(world.environment)
      : { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
  if (rest.startsWith('environments/review-gates/deployment-branch-policies?'))
    return ok({ branch_policies: world.branchPolicies ?? [] });
  if (rest.startsWith('rulesets?')) return ok(world.rulesets ?? []);
  const ruleset = /^rulesets\/(\d+)$/.exec(rest);
  if (ruleset) return ok(world.rulesetDetails?.[Number(ruleset[1])] ?? {});
  if (/^actions\/workflows\/[^/]+\/dispatches$/.test(rest)) {
    (world.dispatched ??= []).push(args);
    return world.dispatchFails
      ? { code: 1, stdout: '', stderr: 'gh: Server Error (HTTP 500)' }
      : { code: 0, stdout: '', stderr: '' };
  }
  if (rest.startsWith('actions/runners?')) {
    const list = world.runners ?? [];
    return ok({ total_count: list.length, runners: list });
  }
  return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
};

const pass = (
  options: {
    write?: boolean;
    now?: string;
    scratch?: string;
    notifyDesk?: (message: string) => boolean;
    project?: Project;
    contractTargets?: () => ContractTarget[];
  } = {},
) =>
  factoryMerge({
    paths,
    run,
    write: options.write ?? true,
    scratch: options.scratch ?? join(paths.root, 'scratch'),
    notify: (owner, message) => {
      world.notices.push({ owner, message });
      return world.notifyResult ?? true;
    },
    ...(options.notifyDesk ? { notifyDesk: options.notifyDesk } : {}),
    ...(options.project ? { project: options.project } : {}),
    contractTargets: options.contractTargets ?? (() => CONTRACT_TARGETS),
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

test('the writing merge pass isolates unverified names and never reassigns receipts on disk', () => {
  const file = join(paths.root, 'factory-merge.json');
  const old = 'example/before';
  const project = { ...FACTORY, repo: PRODUCT_REPO };
  world.repo = PRODUCT_REPO;
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));
  const boundary = (id: number, slug: string, second: number, move = false) => {
    const ts = `2026-12-09T12:00:0${second}Z`;
    appendLines(paths, [
      JSON.stringify({
        v: 1,
        op: 'repository',
        subject: 'collector:repository',
        by: 'collector:repository',
        ts,
        fields: { id, slug, ...(move ? { cut: ts } : {}) },
      }),
    ]);
  };
  writeFileSync(
    file,
    JSON.stringify({
      repo: old,
      held: { [old]: [42] },
      reviewHeads: { [old]: { '42': 'previous' } },
    }),
  );
  boundary(101, old, 1);
  const before = readFileSync(file, 'utf8');
  expect(pass({ project }).failed).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(saved().held[PRODUCT_REPO] ?? []).toEqual([]);
  expect(saved().held[old]).toEqual([42]);
  boundary(101, PRODUCT_REPO, 2);
  expect(pass({ project }).failed).toBe(false);
  expect(saved().held[old]).toEqual([42]);
  expect(saved().held[PRODUCT_REPO]).toBeUndefined();
  boundary(102, 'example/after', 3, true);
  boundary(102, PRODUCT_REPO, 4);
  expect(pass({ project, now: '2026-12-10T15:00:00Z' }).failed).toBe(false);
  expect(saved().held[PRODUCT_REPO] ?? []).toEqual([]);
  boundary(103, 'example/temporary', 5, true);
  boundary(103, PRODUCT_REPO, 6);
  writeFileSync(
    file,
    JSON.stringify({
      held: {
        [PRODUCT_REPO]: [42],
        'example/temporary': [7],
        [FACTORY.repo]: [19],
      },
    }),
  );
  expect(pass({ project, now: '2026-12-10T16:00:00Z' }).failed).toBe(false);
  expect(saved().held['example/temporary']).toEqual([7]);
  expect(saved().held[PRODUCT_REPO]).toEqual([42]);
  // A new file is scoped to the verified numeric identity. The old file
  // keeps the old hold even while the live view records another hold.
  const scoped = join(paths.root, 'factory-merge.103.json');
  const third = JSON.parse(readFileSync(scoped, 'utf8'));
  expect(third.held['example/temporary']).toEqual([7]);
  expect(third.held[FACTORY.repo]).toEqual([19]);
  expect(third.held[PRODUCT_REPO]).toBeUndefined();
  third.held[PRODUCT_REPO] = [77];
  third.alerts[PRODUCT_REPO] = { admit: '2026-12-10T16:00:00.000Z' };
  writeFileSync(scoped, JSON.stringify(third));
  const paced = () => pass({ project, now: '2026-12-10T16:01:00Z' });
  const beforeCalls = world.calls.length;
  expect(paced().failed).toBe(false);
  expect(paced().failed).toBe(false);
  expect(world.calls).toHaveLength(beforeCalls);
  expect(JSON.parse(readFileSync(scoped, 'utf8'))).toEqual(third);

  const again = '2026-12-10T16:06:00Z';
  expect(pass({ project, now: again }).failed).toBe(false);
  const after = JSON.parse(readFileSync(scoped, 'utf8'));
  expect(after.last).toBe(new Date(again).toISOString());
  expect(after.held[PRODUCT_REPO]).toEqual([77]);
  expect(after.alerts[PRODUCT_REPO]).toEqual(third.alerts[PRODUCT_REPO]);
});

test('a recreated repository retains new receipts across writing passes with no temporary alias', () => {
  const book = join(paths.root, 'factory-merge.102.json');
  world.repo = PRODUCT_REPO;
  const project = { ...FACTORY, repo: PRODUCT_REPO };
  appendLines(
    paths,
    [101, 102].map((id) => {
      const ts = `2026-12-09T12:00:0${id - 100}Z`;
      return JSON.stringify({
        v: 1,
        ts,
        op: 'repository',
        by: 'collector:repository',
        subject: 'collector:repository',
        fields: { id, slug: PRODUCT_REPO, ...(id === 102 ? { cut: ts } : {}) },
      });
    }),
  );
  const old = join(paths.root, 'factory-merge.json');
  writeFileSync(old, JSON.stringify({ held: { [PRODUCT_REPO]: [42] } }));
  expect(pass({ project, now: '2026-12-10T17:00:00Z' }).failed).toBe(false);
  const saved = JSON.parse(readFileSync(book, 'utf8'));
  expect(saved.held[PRODUCT_REPO] ?? []).toEqual([]);
  saved.held[PRODUCT_REPO] = [77];
  saved.alerts[PRODUCT_REPO] = { admit: '2026-12-10T17:00:00.000Z' };
  writeFileSync(book, JSON.stringify(saved));
  for (const minute of ['06', '12']) {
    const now = `2026-12-10T17:${minute}:00Z`;
    expect(pass({ project, now }).failed).toBe(false);
    const view = JSON.parse(readFileSync(book, 'utf8'));
    expect(view.last).toBe(new Date(now).toISOString());
    expect(view.held[PRODUCT_REPO]).toEqual([77]);
    expect(view.alerts[PRODUCT_REPO]).toEqual(saved.alerts[PRODUCT_REPO]);
  }
});

test('product repository reuse does not switch an independent factory merge job between files', () => {
  expect(FACTORY.repo).not.toBe(PRODUCT_REPO);
  const file = join(paths.root, 'factory-merge.json');
  writeFileSync(
    file,
    JSON.stringify({ repo: FACTORY.repo, held: { [FACTORY.repo]: [77] } }),
  );
  for (const [index, slug] of [
    PRODUCT_REPO,
    PRODUCT_REPO,
    'example/next',
  ].entries()) {
    const ts = `2026-12-09T12:00:0${index}Z`;
    appendLines(paths, [
      JSON.stringify({
        v: 1,
        ts,
        op: 'repository',
        by: 'collector:repository',
        subject: 'collector:repository',
        fields: { slug, id: 101 + index, ...(index ? { cut: ts } : {}) },
      }),
    ]);
    const now = `2026-12-10T1${index}:00:00Z`;
    expect(pass({ now }).failed).toBe(false);
    expect(readFactoryMerge(paths.root)?.last).toBe(
      new Date(now).toISOString(),
    );
    expect(existsSync(join(paths.root, 'factory-merge.102.json'))).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).held[FACTORY.repo]).toEqual([
      77,
    ]);
  }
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
  test('a second direct conflict runs before a competing merge', () => {
    const { head } = branchHistory({ conflict: true });
    switchOn();
    const project = { ...FACTORY, turnMinutes: 120 };
    const path = join(paths.root, 'factory-merge.json');
    writeFileSync(
      path,
      JSON.stringify({
        repo: FACTORY_REPO,
        turns: {
          candidates: { 80: { head: OLD, approved: 1, conflict: OLD } },
          waiting: {},
        },
      }),
    );
    mergeable(81, sha('4'), [file('reviewed.txt')]);
    mergeable(82, sha('5'), [file('reviewed.txt')]);
    Object.assign(world.pulls[2]!.head!, { ref: 'work-82' });
    world.compares[sha('5')] = { ...(world.compares[head] as Comparison) };

    const result = pass({ project });
    expect(result.merged).toBeNull();
    expect(result.lines.join(' ')).toContain('second conflict');
    expect(result.lines.join(' ')).toContain(
      '#82 at 55555555: waiting for #80',
    );
    expect(
      JSON.parse(readFileSync(path, 'utf8')).turns.candidates[80],
    ).toMatchObject({ head, until: Date.parse(NOW) + 120 * 60000 });
  });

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
      const filename = 'reviewed.txt';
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

  test('with branchUpdatesInFlight=1, updates only the oldest branch and waits for its CI before advancing a younger PR', () => {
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
    const serial = { ...FACTORY, branchUpdatesInFlight: 1 };

    expect(pass({ project: serial }).merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    expect(remoteHead('work-81')).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toHaveLength(1);

    older.head!.sha = next;
    expect(
      pass({ now: '2026-12-10T12:05:00Z', project: serial }).merged,
    ).toBeNull();
    expect(remoteHead('work-81')).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toHaveLength(1);
  });

  test('updates two approved behind PRs together, lands the first, re-updates the second, and lands it without a new review', () => {
    expect(DEFAULT_BRANCH_UPDATES_IN_FLIGHT).toBe(2);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const work = testTempDir('factory-merge-parallel-work-');
    const remote = testTempDir('factory-merge-parallel-remote-');
    const git = (...args: string[]) => {
      const result = realRunner(realGit, [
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
    git('init', '--initial-branch=main', '--template=');
    mkdirSync(join(work, 'scripts/factory'), { recursive: true });
    writeFileSync(join(work, 'README.md'), 'Base\n');
    git('add', 'README.md');
    git('commit', '-m', 'Base');
    const m0 = git('rev-parse', 'HEAD');

    const makeBranch = (branch: string, filepath: string, content: string) => {
      git('switch', '-c', branch, m0);
      mkdirSync(join(work, 'scripts/factory'), { recursive: true });
      writeFileSync(join(work, filepath), content);
      git('add', filepath);
      git('commit', '-m', `Change ${filepath}`);
      return git('rev-parse', 'HEAD');
    };
    const a0 = makeBranch(
      'work-80',
      'scripts/factory/a.ts',
      'export const a = 1;\n',
    );
    const b0 = makeBranch(
      'work-81',
      'scripts/factory/b.ts',
      'export const b = 1;\n',
    );
    const c0 = makeBranch(
      'work-82',
      'scripts/factory/c.ts',
      'export const c = 1;\n',
    );

    git('switch', 'main');
    writeFileSync(join(work, 'README.md'), 'Base\nMain 1\n');
    git('commit', '-am', 'Main 1');
    const m1 = git('rev-parse', 'HEAD');

    if (
      realRunner(realGit, ['init', '--bare', '--template=', remote]).code !==
        0 ||
      realRunner(realGit, [
        '-C',
        remote,
        'config',
        'uploadpack.allowFilter',
        'true',
      ]).code !== 0 ||
      realRunner(realGit, [
        '-C',
        remote,
        'config',
        'uploadpack.allowAnySHA1InWant',
        'true',
      ]).code !== 0
    )
      throw new Error('bare remote setup failed');
    git('push', remote, 'main', 'work-80', 'work-81', 'work-82');
    world.remote = remote;

    // Wire real review-clean-merge-run.ts against the local bare remote.
    const bin = testTempDir('factory-merge-parallel-bin-');
    const target = `https://github.com/${FACTORY_REPO}.git`;
    standIn(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'i=0',
        'n=$#',
        'while [ "$i" -lt "$n" ]; do',
        '  arg=$1',
        '  shift',
        `  if [ "$arg" = ${JSON.stringify(target)} ]; then`,
        `    set -- "$@" ${JSON.stringify(remote)}`,
        '  else',
        '    set -- "$@" "$arg"',
        '  fi',
        '  i=$((i + 1))',
        'done',
        `exec ${JSON.stringify(realGit)} "$@"`,
        '',
      ].join('\n'),
    );
    world.realProofPath = `${bin}:${process.env.PATH ?? ''}`;

    const diffFile = (from: string, to: string, filepath: string) => {
      const full = git('diff', '--no-color', from, to, '--', filepath);
      return {
        ...file(filepath, full.slice(full.indexOf('@@'))),
        status: 'added',
        deletions: 0,
      };
    };
    const remoteHead = (branch: string) =>
      git('ls-remote', remote, `refs/heads/${branch}`).split('\t')[0]!;
    const addPull = (
      number: number,
      branch: string,
      head: string,
      filepath: string,
      createdAt: string,
    ) => {
      mergeable(number, head, [diffFile(m0, head, filepath)]);
      const pull = world.pulls.at(-1)!;
      pull.created_at = createdAt;
      pull.body = `<!-- factory-owner: ${OWNER} -->`;
      Object.assign(pull.base!, { sha: m0 });
      Object.assign(pull.head!, { ref: branch });
      world.compares[head] = {
        status: 'diverged',
        behind_by: 1,
        base_commit: { sha: m1 },
        merge_base_commit: { sha: m0 },
        files: [diffFile(m0, head, filepath)],
      };
    };
    addPull(80, 'work-80', a0, 'scripts/factory/a.ts', '2026-12-10T09:00:00Z');
    addPull(81, 'work-81', b0, 'scripts/factory/b.ts', '2026-12-10T10:00:00Z');
    addPull(82, 'work-82', c0, 'scripts/factory/c.ts', '2026-12-10T11:00:00Z');
    switchOn();

    // Pass 1: updates #80 and #81 together; #82 waits behind the 2 in-flight updates.
    const pass1 = pass();
    expect(pass1.merged).toBeNull();
    const a1 = remoteHead('work-80');
    const b1 = remoteHead('work-81');
    expect(a1).not.toBe(a0);
    expect(b1).not.toBe(b0);
    expect(remoteHead('work-82')).toBe(c0);
    expect(pass1.lines.join('\n')).toContain(
      'waiting after branch updates (#80, #81)',
    );

    // Pass 2: while #80 and #81 still await CI, #82 stays waiting (no 3rd push).
    world.pulls[0]!.head!.sha = a1;
    world.pulls[1]!.head!.sha = b1;
    const pass2 = pass({ now: '2026-12-10T12:05:00Z' });
    expect(pass2.merged).toBeNull();
    expect(remoteHead('work-82')).toBe(c0);

    // Pass 3: CI passes on #80 (a1) and #81 (b1); #80 merges cleanly without new review.
    git('fetch', remote, 'work-80', 'work-81');
    world.runs[a1] = [green(a1)];
    world.runs[b1] = [green(b1)];
    world.compares[a1] = {
      ...ahead([diffFile(m1, a1, 'scripts/factory/a.ts')]),
      base_commit: { sha: m1 },
      merge_base_commit: { sha: m1 },
    };
    world.compares[b1] = {
      ...ahead([diffFile(m1, b1, 'scripts/factory/b.ts')]),
      base_commit: { sha: m1 },
      merge_base_commit: { sha: m1 },
    };
    const pass3 = pass({ now: '2026-12-10T12:10:00Z' });
    expect(pass3.merged, pass3.lines.join('\n')).toBe(80);
    expect(pass3.lines[0]).toContain(`G5 carried from ${a0.slice(0, 8)}`);
    expect(pass3.lines[0]).toContain(`G6 carried from ${a0.slice(0, 8)}`);

    // Simulate #80's squash merge advancing main to m2 on the remote.
    world.pulls = world.pulls.filter((pull) => pull.number !== 80);
    git('switch', 'main');
    mkdirSync(join(work, 'scripts/factory'), { recursive: true });
    writeFileSync(join(work, 'scripts/factory/a.ts'), 'export const a = 1;\n');
    git('add', 'scripts/factory/a.ts');
    git('commit', '-m', 'Squash #80');
    const m2 = git('rev-parse', 'HEAD');
    git('push', remote, 'main');

    // Update GitHub comparisons against the new main (m2).
    world.compares[b0] = {
      status: 'diverged',
      behind_by: 2,
      base_commit: { sha: m2 },
      merge_base_commit: { sha: m0 },
      files: [diffFile(m0, b0, 'scripts/factory/b.ts')],
    };
    world.compares[b1] = {
      status: 'diverged',
      behind_by: 1,
      base_commit: { sha: m2 },
      merge_base_commit: { sha: m1 },
      files: [diffFile(m1, b1, 'scripts/factory/b.ts')],
    };
    world.compares[c0] = {
      status: 'diverged',
      behind_by: 2,
      base_commit: { sha: m2 },
      merge_base_commit: { sha: m0 },
      files: [diffFile(m0, c0, 'scripts/factory/c.ts')],
    };

    // Pass 4: #81 is re-updated onto m2 and #82 is updated onto m2 in parallel.
    const pass4 = pass({ now: '2026-12-10T12:15:00Z' });
    expect(pass4.merged).toBeNull();
    const b2 = remoteHead('work-81');
    const c1 = remoteHead('work-82');
    expect(b2).not.toBe(b1);
    expect(c1).not.toBe(c0);

    // Pass 5: CI passes on b2; #81 merges without any new G5 or G6 review (real verifier!).
    git('fetch', remote, 'work-81');
    world.pulls[0]!.head!.sha = b2;
    world.runs[b2] = [green(b2)];
    world.compares[b2] = {
      ...ahead([diffFile(m2, b2, 'scripts/factory/b.ts')]),
      base_commit: { sha: m2 },
      merge_base_commit: { sha: m2 },
    };
    const pass5 = pass({ now: '2026-12-10T12:20:00Z' });
    expect(pass5.merged, pass5.lines.join('\n')).toBe(81);
    expect(pass5.lines[0]).toContain(`G5 carried from ${b0.slice(0, 8)}`);
    expect(pass5.lines[0]).toContain(`G6 carried from ${b0.slice(0, 8)}`);
    expect(world.comments[81]).toHaveLength(2);
  });

  test('never updates a conflicting second PR and lets a clean third PR use the remaining slot', () => {
    const { git, head, base, common, remote, remoteHead } = branchHistory();
    // Create a second PR branch that conflicts with main on base.txt.
    git('switch', '-c', 'work-81', common);
    writeFileSync(
      join(git('rev-parse', '--show-toplevel'), 'base.txt'),
      'Conflicting base.txt from PR 81\n',
    );
    git('add', 'base.txt');
    git('commit', '-m', 'Conflicting change');
    const conflictHead = git('rev-parse', 'HEAD');
    const conflictPatch = git(
      'diff',
      '--no-color',
      common,
      conflictHead,
      '--',
      'base.txt',
    );
    git('push', remote, 'work-81', 'work-80:work-82');

    const older = world.pulls[0]!;
    older.created_at = '2026-12-10T09:00:00Z';
    mergeable(81, conflictHead, [
      {
        ...file('base.txt', conflictPatch.slice(conflictPatch.indexOf('@@'))),
        status: 'added',
        deletions: 0,
      },
    ]);
    const second = world.pulls.at(-1)!;
    second.created_at = '2026-12-10T10:00:00Z';
    second.body = `<!-- factory-owner: ${OWNER} -->`;
    Object.assign(second.base!, { sha: common });
    Object.assign(second.head!, { ref: 'work-81' });
    world.compares[conflictHead] = {
      status: 'diverged',
      behind_by: 1,
      base_commit: { sha: base },
      merge_base_commit: { sha: common },
      files: [
        {
          ...file('base.txt', conflictPatch.slice(conflictPatch.indexOf('@@'))),
          status: 'added',
          deletions: 0,
        },
      ],
    };

    world.pulls.push({
      ...older,
      number: 82,
      created_at: '2026-12-10T11:00:00Z',
      head: { ...older.head, ref: 'work-82' },
    });
    world.comments[82] = [
      { user: { login: REVIEWER }, body: g5(82, head) },
      { user: { login: REVIEWER }, body: g6(head) },
    ];
    switchOn();

    const result = pass();
    expect(result.merged).toBeNull();
    expect(remoteHead('work-80')).not.toBe(head);
    expect(remoteHead('work-81')).toBe(conflictHead);
    expect(remoteHead('work-82')).not.toBe(head);
    expect(result.lines.join('\n')).toContain('#81');
    expect(result.lines.join('\n')).toContain(
      'merging the base would conflict',
    );
    expect(
      world.notices.some((notice) => notice.message.includes('pull/81')),
    ).toBe(true);
  });

  test('merges an approved, green PR containing main even while an older PR has a pending branch update', () => {
    const { head, remoteHead } = branchHistory();
    world.pulls[0]!.created_at = '2026-12-10T09:00:00Z';
    switchOn();

    // Pass 1: #80 updates its branch and waits for CI.
    expect(pass().merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    world.pulls[0]!.head!.sha = next;

    // A younger PR #81 is already approved, green, and contains main.
    const readyHead = sha('c');
    mergeable(81, readyHead);
    world.pulls.at(-1)!.created_at = '2026-12-10T10:00:00Z';

    // Pass 2: #80 is still awaiting CI, yet #81 merges immediately.
    const second = pass({ now: '2026-12-10T12:05:00Z' });
    expect(second.merged, second.lines.join('\n')).toBe(81);
    expect(second.lines[0]).toContain('#80');
    expect(second.lines[1]).toContain('#81 at cccccccc: merged');

    // #80's pending branch update is still tracked after #81 merged.
    const kept = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    ) as {
      pending: Record<string, Record<string, { number: number; head: string }>>;
    };
    expect(kept.pending[FACTORY_REPO]?.['80']?.head).toBe(next);
  });

  test('retargets a persisted branch-update receipt when the watcher has already repaired its owner', () => {
    const { head, remoteHead } = branchHistory();
    switchOn();
    world.notifyResult = 'absent';
    expect(pass().merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    expect(world.notices).toEqual([
      { owner: OWNER, message: expect.stringContaining('branch updated') },
    ]);
    world.pulls[0]!.head!.sha = next;
    world.pulls[0]!.body = world.pulls[0]!.body!.replace(OWNER, SUCCESSOR);
    world.notifyResult = true;
    expect(pass({ now: '2026-12-10T12:05:00Z' }).merged).toBeNull();
    expect(pass({ now: '2026-12-10T12:10:00Z' }).merged).toBeNull();
    expect(world.notices).toEqual([
      { owner: OWNER, message: expect.stringContaining('branch updated') },
      { owner: SUCCESSOR, message: expect.stringContaining('branch updated') },
    ]);
  });

  test('a PR waiting for fresh reviews after CI completes does not block a ready PR or consume a CI slot', () => {
    const { git, head, base, remote, remoteHead } = branchHistory({
      changedContext: true,
      filename: 'reviewed.txt',
    });
    world.pulls[0]!.created_at = '2026-12-10T09:00:00Z';
    switchOn();
    writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');

    // Pass 1: #80 pushes an approval-changing merge and awaits CI.
    expect(pass().merged).toBeNull();
    const next = remoteHead();
    expect(next).not.toBe(head);
    git('fetch', remote, 'work-80');
    const patch = git('diff', '--no-color', base, next);
    world.pulls[0]!.head!.sha = next;
    world.runs[next] = [green(next)];
    world.compares[next] = {
      ...ahead([file('reviewed.txt', patch.slice(patch.indexOf('@@')))]),
      base_commit: { sha: base },
    };

    // Add a ready younger PR #81 containing main.
    mergeable(81, sha('c'));
    world.pulls.at(-1)!.created_at = '2026-12-10T10:00:00Z';

    // Pass 2: #80's CI is green and queues fresh reviews, and #81 still merges immediately.
    const second = pass({ now: '2026-12-10T12:05:00Z' });
    expect(second.merged, second.lines.join('\n')).toBe(81);
    expect(second.lines[0]).toContain('waiting for fresh G5 and G6 approval');
    expect(second.lines[1]).toContain('#81 at cccccccc: merged');

    // #80's CI slot is freed once CI completed.
    const kept = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    ) as { pending: Record<string, Record<string, unknown>> };
    expect(kept.pending[FACTORY_REPO]).toEqual({});
  });

  test('does not push a stale branch update for an older behind PR when a younger PR merges in the same pass', () => {
    const { head, remoteHead } = branchHistory();
    world.pulls[0]!.created_at = '2026-12-10T09:00:00Z';
    const readyHead = sha('c');
    mergeable(81, readyHead);
    world.pulls.at(-1)!.created_at = '2026-12-10T10:00:00Z';
    switchOn();

    const result = pass();
    expect(result.merged).toBe(81);
    expect(remoteHead()).toBe(head);
    expect(world.calls.filter((args) => args.includes('push'))).toEqual([]);
    expect(result.lines.join('\n')).toContain('main moved (#81 merged)');
  });

  test('caps in-flight branch updates by online CI slots and fails safe when runner state is unreadable', () => {
    const { git, head, remote, remoteHead } = branchHistory();
    git('push', remote, 'work-80:work-81', 'work-80:work-82');
    const older = world.pulls[0]!;
    older.created_at = '2026-12-10T09:00:00Z';
    for (const [number, created] of [
      [81, '2026-12-10T10:00:00Z'],
      [82, '2026-12-10T11:00:00Z'],
    ] as const) {
      world.pulls.push({
        ...older,
        number,
        created_at: created,
        head: { ...older.head, ref: `work-${number}` },
      });
      world.comments[number] = [
        { user: { login: REVIEWER }, body: g5(number, head) },
        { user: { login: REVIEWER }, body: g6(head) },
      ];
    }
    switchOn();

    // Matching repo runners exist and are all offline -> 0 updates started.
    world.ciRunner = 'crewmill';
    world.runners = [
      { id: 1, status: 'offline', labels: [{ name: 'crewmill' }] },
      { id: 2, status: 'online', labels: [{ name: 'other' }] },
    ];
    const zero = pass({ project: { ...FACTORY, branchUpdatesInFlight: 3 } });
    expect(zero.merged).toBeNull();
    expect(remoteHead('work-80')).toBe(head);
    expect(zero.lines[0]).toContain('waiting for an online CI slot');

    // No repository runner matches the label (for example, org-level runners) -> logs fallback and caps to 1 (does not stall at 0).
    world.runners = [{ id: 2, status: 'online', labels: [{ name: 'other' }] }];
    const noRepoMatch = pass({
      now: '2026-12-10T12:05:00Z',
      project: { ...FACTORY, branchUpdatesInFlight: 3 },
    });
    expect(noRepoMatch.merged).toBeNull();
    const head80 = remoteHead('work-80');
    expect(head80).not.toBe(head);
    expect(remoteHead('work-81')).toBe(head);
    expect(remoteHead('work-82')).toBe(head);
    expect(noRepoMatch.lines.join('\n')).toContain(
      'no repository runner matches FACTORY_CI_RUNNER; capping branch updates in flight to 1',
    );

    // Non-404 FACTORY_CI_RUNNER error -> logs fallback and caps to 1 (already held by #80).
    world.pulls[0]!.head!.sha = head80;
    world.failing = (path) => path === 'actions/variables/FACTORY_CI_RUNNER';
    const badVar = pass({
      now: '2026-12-10T12:10:00Z',
      project: { ...FACTORY, branchUpdatesInFlight: 3 },
    });
    expect(badVar.merged).toBeNull();
    expect(remoteHead('work-81')).toBe(head);
    expect(badVar.lines.join('\n')).toContain(
      'could not read FACTORY_CI_RUNNER; capping branch updates in flight to 1',
    );

    // Unreadable runners endpoint -> logs fallback and caps to 1 (already held by #80).
    world.failing = (path) => path.startsWith('actions/runners?');
    const unreadable = pass({
      now: '2026-12-10T12:15:00Z',
      project: { ...FACTORY, branchUpdatesInFlight: 3 },
    });
    expect(unreadable.merged).toBeNull();
    expect(remoteHead('work-81')).toBe(head);
    expect(unreadable.lines.join('\n')).toContain(
      'could not read repository CI runners; capping branch updates in flight to 1',
    );

    // 2 online runners + branchUpdatesInFlight=3 -> at most 2 total in flight (#80 + #81; #82 waits).
    world.failing = undefined;
    world.runners = [
      { id: 1, status: 'online', labels: [{ name: 'crewmill' }] },
      { id: 2, status: 'online', labels: [{ name: 'CREWMILL' }] },
    ];
    const twoSlots = pass({
      now: '2026-12-10T12:20:00Z',
      project: { ...FACTORY, branchUpdatesInFlight: 3 },
    });
    expect(twoSlots.merged).toBeNull();
    expect(remoteHead('work-81')).not.toBe(head);
    expect(remoteHead('work-82')).toBe(head);
    expect(twoSlots.lines.join('\n')).toContain(
      'waiting after branch updates (#80, #81)',
    );
  });

  test('respects project.ciSlots even on hosted runners', () => {
    const { git, head, remote, remoteHead } = branchHistory();
    git('push', remote, 'work-80:work-81');
    const older = world.pulls[0]!;
    older.created_at = '2026-12-10T09:00:00Z';
    world.pulls.push({
      ...older,
      number: 81,
      created_at: '2026-12-10T10:00:00Z',
      head: { ...older.head, ref: 'work-81' },
    });
    world.comments[81] = [
      { user: { login: REVIEWER }, body: g5(81, head) },
      { user: { login: REVIEWER }, body: g6(head) },
    ];
    switchOn();

    pass({ project: { ...FACTORY, branchUpdatesInFlight: 3, ciSlots: 1 } });
    expect(remoteHead('work-80')).not.toBe(head);
    expect(remoteHead('work-81')).toBe(head);
  });

  test('migrates legacy single-object pending state and releases slots when CI fails or expires', () => {
    const { git, head, remote, remoteHead } = branchHistory();
    git('push', remote, 'work-80:work-81');
    const older = world.pulls[0]!;
    older.created_at = '2026-12-10T09:00:00Z';
    // Make #80 awaiting CI at head, recorded in legacy single-object pending format.
    world.runs[head] = [
      { ...green(head), status: 'in_progress', conclusion: null },
    ];
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({
        said: {},
        reviews: {},
        followups: {},
        told: {},
        refusals: {},
        pending: {
          [FACTORY_REPO]: {
            number: 80,
            head,
            at: '2026-12-10T11:55:00Z',
          },
        },
        reviewHeads: {},
      }),
    );
    world.pulls.push({
      ...older,
      number: 81,
      created_at: '2026-12-10T10:00:00Z',
      head: { ...older.head, ref: 'work-81' },
    });
    // Give #81 its own green head on work-81 so its checks are independent of #80's.
    const head81 = git(
      'commit-tree',
      `${head}^{tree}`,
      '-p',
      head,
      '-m',
      'Empty PR 81',
    );
    git('push', remote, `${head81}:refs/heads/work-81`);
    world.pulls[1]!.head!.sha = head81;
    world.comments[81] = [
      { user: { login: REVIEWER }, body: g5(81, head81) },
      { user: { login: REVIEWER }, body: g6(head81) },
    ];
    world.runs[head81] = [green(head81)];
    world.compares[head81] = world.compares[head]!;
    switchOn();

    // With branchUpdatesInFlight=1, legacy pending #80 holds the slot and #81 waits.
    const held = pass({ project: { ...FACTORY, branchUpdatesInFlight: 1 } });
    expect(held.merged).toBeNull();
    expect(remoteHead('work-81')).toBe(head81);
    expect(held.lines.join('\n')).toContain(
      "waiting after #80's branch update",
    );

    // Once #80's CI completes with failure, its slot is freed and #81 updates.
    world.runs[head] = [
      { ...green(head), status: 'completed', conclusion: 'failure' },
    ];
    const freed = pass({
      now: '2026-12-10T12:05:00Z',
      project: { ...FACTORY, branchUpdatesInFlight: 1 },
    });
    expect(freed.merged).toBeNull();
    expect(remoteHead('work-81')).not.toBe(head81);

    // After UPDATED_CI_WAIT_MS, #81's pending slot expires automatically.
    const expiredAt = new Date(
      Date.parse('2026-12-10T12:05:00Z') + UPDATED_CI_WAIT_MS + 60_000,
    ).toISOString();
    world.pulls[1]!.head!.sha = remoteHead('work-81');
    pass({ now: expiredAt, project: { ...FACTORY, branchUpdatesInFlight: 1 } });
    const kept = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    ) as { pending: Record<string, Record<string, unknown>> };
    expect(kept.pending[FACTORY_REPO]).toEqual({});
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

  test("with contract-runs.on, it merges only once the installation's contract runs passed on the head", () => {
    mergeable(80);
    switchOn();
    writeFileSync(join(paths.root, 'contract-runs.on'), '');
    const record = (state: 'passed' | 'failed' | null, pairRef = '') => {
      writeFileSync(
        join(paths.root, 'contract-runs.json'),
        JSON.stringify({
          version: 1,
          heads: {
            [HEAD]: {
              subject: 'pr:80',
              pairs: JSON.stringify({ 'Contract: project 1': pairRef }),
              contexts: ['Contract: project 1'],
              results: state
                ? { 'Contract: project 1': { state, at: NOW } }
                : {},
              at: NOW,
            },
          },
        }),
      );
    };
    expect(pass().lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: not merged, the contract runs have not run on aaaaaaaa',
    ]);
    record(null);
    expect(pass({ now: '2026-12-10T12:05:00Z' }).lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: not merged, the contract runs are still running on aaaaaaaa',
    ]);
    record('failed');
    world.pulls[0]!.updated_at = '2026-12-10T12:06:00Z';
    expect(pass({ now: '2026-12-10T12:10:00Z' }).lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: not merged, Contract: project 1 failed on aaaaaaaa',
    ]);
    expect(merges()).toEqual([]);
    // Run for other pair lines, or before another project was added: not yet.
    record('passed', 'refs/pull/5/merge');
    world.pulls[0]!.updated_at = '2026-12-10T12:11:00Z';
    expect(pass({ now: '2026-12-10T12:15:00Z' }).lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: not merged, the contract runs have not run on aaaaaaaa with the current projects and pair lines',
    ]);
    record('passed');
    world.pulls[0]!.updated_at = '2026-12-10T12:16:00Z';
    // The same refusal as before, so the pass prints no new line.
    const more = pass({
      now: '2026-12-10T12:20:00Z',
      contractTargets: () => [
        ...CONTRACT_TARGETS,
        { context: 'Contract: project 2', repo: 'owner/other', url: 'u' },
      ],
    });
    expect(more.merged).toBeNull();
    expect(merges()).toEqual([]);
    world.pulls[0]!.updated_at = '2026-12-10T12:21:00Z';
    const done = pass({ now: '2026-12-10T12:25:00Z' });
    expect(done.merged).toBe(80);
    expect(done.lines).toEqual([
      'factory-merge: #80 at aaaaaaaa: merged (G5 and G6 approved, Factory CI result green, contract runs passed, contains main)',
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

  test('the merge job asks for a path proof for each earlier approval on a changed head', () => {
    const generated = 'generated/weights.json';
    mergeable(80);
    const files = [file('scripts/factory/x.ts')];
    world.compares[HEAD] = { ...ahead(files), base_commit: { sha: PR71_MAIN } };
    world.compares[OLD] = {
      ...ahead([...files, file(generated)]),
      base_commit: { sha: PR71_MAIN },
    };
    world.comments[80] = [
      { user: { login: REVIEWER }, body: g5(80, OLD) },
      { user: { login: REVIEWER }, body: g6(OLD) },
    ];
    world.proof = { code: 0, stdout: 'clean merge verified\n', stderr: '' };
    switchOn();
    mkdirSync(join(paths.root, 'scratch'), { recursive: true, mode: 0o700 });
    writeFileSync(join(paths.root, 'scratch', MARKER), MARKER_TEXT);
    const result = pass({ project: { ...FACTORY, carryPaths: [generated] } });
    expect(result.merged).toBe(80);
    expect(proofCalls().map((args) => args.slice(-5))).toEqual([
      [OLD, HEAD, PR71_MAIN, join(paths.root, 'scratch'), generated],
      [OLD, HEAD, PR71_MAIN, join(paths.root, 'scratch'), generated],
    ]);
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
    const privateFolder = join(paths.root, 'scratch', 'session-merge');
    mkdirSync(privateFolder, { recursive: true, mode: 0o700 });
    writeFileSync(join(paths.root, 'scratch', MARKER), MARKER_TEXT);
    writeFileSync(join(privateFolder, '.factory-session'), 'session-merge');
    const { lines, merged } = pass({ scratch: privateFolder });
    expect(merged).toBe(71);
    expect(lines[0]).toContain(
      '#71 at df84c95d: merged (G5 and G6 approved, G5 carried from 576a7d3',
    );
    expect(lines[0]).toContain('G6 carried from 576a7d3');
    expect(proofCalls()).toEqual([
      [
        process.execPath,
        '--experimental-strip-types',
        expect.stringMatching(
          /\/scripts\/factory\/review-clean-merge-run\.ts$/,
        ),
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

  test('G6 carries with the factory verifier on a project without scripts/train/', () => {
    expect(existsSync(join(PRODUCT_DIR, 'scripts/train'))).toBe(false);

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const work = testTempDir('factory-merge-clean-work-');
    const remote = testTempDir('factory-merge-clean-remote-');
    const git = (...args: string[]) => {
      const result = realRunner(realGit, [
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
    const filePath = 'scripts/factory/x.ts';
    git('init', '--initial-branch=main', '--template=');
    mkdirSync(join(work, 'scripts/factory'), { recursive: true });
    writeFileSync(join(work, filePath), 'export const v = 1;\n');
    git('add', filePath);
    git('commit', '-m', 'Base');
    const common = git('rev-parse', 'HEAD');

    git('switch', '-c', 'pr-80');
    writeFileSync(join(work, filePath), 'export const v = 2;\n');
    git('commit', '-am', 'Reviewed change');
    const approved = git('rev-parse', 'HEAD');

    git('switch', 'main');
    writeFileSync(join(work, 'README.md'), 'Main update\n');
    git('add', 'README.md');
    git('commit', '-m', 'Advance main');
    const base = git('rev-parse', 'HEAD');

    git('switch', 'pr-80');
    git('merge', '--no-edit', 'main');
    const head = git('rev-parse', 'HEAD');

    if (
      realRunner(realGit, ['init', '--bare', '--template=', remote]).code !==
        0 ||
      realRunner(realGit, [
        '-C',
        remote,
        'config',
        'uploadpack.allowFilter',
        'true',
      ]).code !== 0 ||
      realRunner(realGit, [
        '-C',
        remote,
        'config',
        'uploadpack.allowAnySHA1InWant',
        'true',
      ]).code !== 0
    )
      throw new Error('bare remote setup failed');
    git('push', remote, 'main', 'pr-80');

    const bin = testTempDir('factory-merge-clean-bin-');
    const target = `https://github.com/${FACTORY_REPO}.git`;
    standIn(
      join(bin, 'git'),
      [
        '#!/bin/sh',
        'i=0',
        'n=$#',
        'while [ "$i" -lt "$n" ]; do',
        '  arg=$1',
        '  shift',
        `  if [ "$arg" = ${JSON.stringify(target)} ]; then`,
        `    set -- "$@" ${JSON.stringify(remote)}`,
        '  else',
        '    set -- "$@" "$arg"',
        '  fi',
        '  i=$((i + 1))',
        'done',
        `exec ${JSON.stringify(realGit)} "$@"`,
        '',
      ].join('\n'),
    );
    world.realProofPath = `${bin}:${process.env.PATH ?? ''}`;

    const diffOf = (from: string, to: string) => {
      const full = git('diff', '--no-color', from, to, '--', filePath);
      return file(filePath, full.slice(full.indexOf('@@')));
    };
    mergeable(80, head, [diffOf(base, head)]);
    world.compares[head] = {
      status: 'ahead',
      behind_by: 0,
      base_commit: { sha: base },
      merge_base_commit: { sha: base },
      files: [diffOf(base, head)],
    };
    world.compares[approved] = {
      status: 'diverged',
      behind_by: 1,
      base_commit: { sha: base },
      merge_base_commit: { sha: common },
      files: [diffOf(common, approved)],
    };
    world.comments[80] = [
      { user: { login: REVIEWER }, body: g5(80, approved) },
      { user: { login: REVIEWER }, body: g6(approved) },
    ];
    switchOn();

    const verified = pass();
    expect(verified.merged, verified.lines.join('\n')).toBe(80);
    expect(verified.lines[0]).toContain(
      `G6 carried from ${approved.slice(0, 8)}`,
    );

    // A clean merge whose file mode changed on main must still be refused.
    git('switch', 'main');
    chmodSync(join(work, filePath), 0o755);
    git('update-index', '--chmod=+x', filePath);
    git('commit', '-m', 'Make file executable on main');
    const modeBase = git('rev-parse', 'HEAD');
    git('switch', 'pr-80');
    git('merge', '--no-edit', 'main');
    const modeHead = git('rev-parse', 'HEAD');
    git('push', remote, 'main', 'pr-80');

    world.pulls = [];
    mergeable(81, modeHead, [diffOf(modeBase, modeHead)]);
    world.compares[modeHead] = {
      status: 'ahead',
      behind_by: 0,
      base_commit: { sha: modeBase },
      merge_base_commit: { sha: modeBase },
      files: [diffOf(modeBase, modeHead)],
    };
    world.compares[approved] = {
      status: 'diverged',
      behind_by: 2,
      base_commit: { sha: modeBase },
      merge_base_commit: { sha: common },
      files: [diffOf(common, approved)],
    };
    world.comments[81] = [
      { user: { login: REVIEWER }, body: g5(81, approved) },
      { user: { login: REVIEWER }, body: g6(approved) },
    ];
    const refused = pass({ now: '2026-12-10T12:06:00Z' });
    expect(refused.merged).toBeNull();
    expect(refused.lines[0]).toContain(
      'no clean-merge proof (file modes differ)',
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

    // The next pass fails the same way: it says why again, and sends no second notice.
    const second = pass({ now: '2026-12-10T12:05:00Z' });
    expect(second.failed).toBe(true);
    expect(second.lines).toEqual(first.lines);
    expect(world.notices).toHaveLength(1);

    // It lands on the third.
    delete world.mergeFails;
    expect(pass({ now: '2026-12-10T12:10:00Z' }).merged).toBe(80);
    expect(world.notices.at(-1)!.message).toContain('landed as');
  });

  test('a same-head server refusal is sent once to the newly repaired owner even when another job repaired it', () => {
    owned(80);
    world.mergeFails = GITHUB_SIDE;
    expect(pass().failed).toBe(true);
    world.pulls[0]!.body = world.pulls[0]!.body!.replace(OWNER, SUCCESSOR);
    expect(pass({ now: '2026-12-10T12:05:00Z' }).failed).toBe(true);
    expect(pass({ now: '2026-12-10T12:10:00Z' }).failed).toBe(true);
    expect(world.notices.map(({ owner }) => owner)).toEqual([OWNER, SUCCESSOR]);
  });

  test('a legacy head-only refusal receipt is replaced by one receipt for the current exact owner', () => {
    owned(80);
    world.pulls[0]!.body = world.pulls[0]!.body!.replace(OWNER, SUCCESSOR);
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({ told: { 80: HEAD } }),
    );
    world.runs[HEAD] = [];
    expect(pass().merged).toBeNull();
    const migrated = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    );
    expect(migrated.told).toEqual({});
    world.runs[HEAD] = [green(HEAD)];
    world.mergeFails = GITHUB_SIDE;
    expect(pass({ now: '2026-12-10T12:05:00Z' }).failed).toBe(true);
    expect(pass({ now: '2026-12-10T12:10:00Z' }).failed).toBe(true);
    expect(world.notices.map(({ owner }) => owner)).toEqual([SUCCESSOR]);
    const saved = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    );
    expect(saved.told['80']).toEqual({ head: HEAD, owner: SUCCESSOR });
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

describe('open pull requests with no owner marker, for crewmill status (issue 4939)', () => {
  // The shape of #257 on 2026-12-17: a builder's open pull request whose body
  // has no session marker, beside a marked one, a fork's, a malformed one and
  // the lead's branch.
  const open = (number: number, branch: string, body: string | null) => {
    world.pulls.push({
      number,
      state: 'open',
      draft: false,
      updated_at: '2026-12-10T11:00:00Z',
      labels: [],
      base: { ref: 'main' },
      head: { sha: HEAD, ref: branch, repo: { full_name: FACTORY_REPO } },
      body,
    });
    world.comments[number] = [];
  };
  const unmarkedLines = () =>
    statusLines({
      state: emptyState(),
      now: new Date(NOW),
      watch: [],
      capacity: [],
      cost: null,
      costAt: null,
      factoryMerge: readFactoryMerge(paths.root),
    }).filter((line) => /without an owner marker|adopt factory-pr/.test(line));

  test('a writing pass records them and status lists those on a builder branch to adopt', () => {
    open(257, 'backend-a/issue-4986-20261217-1214', 'Fixes: issue 4986');
    open(258, 'backend-b/issue-4987', null);
    open(259, 'backend-a/issue-4988', `<!-- factory-owner: ${OWNER} -->`);
    open(260, 'backend-a/issue-4989', '<!-- factory-owner: not-a-session -->');
    // A hand edit that no marker pattern reads is malformed, not missing.
    open(263, 'backend-a/issue-4991', `<!--factory-owner:${OWNER}-->`);
    open(261, 'lead/notes', '');
    open(262, 'backend-a/issue-4990', '');
    world.pulls.at(-1)!.head!.repo = { full_name: 'someone/fork' };
    pass();
    expect(unmarkedLines()).toEqual([
      'Builder PRs without an owner marker: 2',
      `  ${FACTORY.label} #257: backend-a/issue-4986-20261217-1214 (as of the merge job's last pass; adopt it: crewmill-task adopt factory-pr:257 --for <session>)`,
      `  ${FACTORY.label} #258: backend-b/issue-4987 (as of the merge job's last pass; adopt it: crewmill-task adopt factory-pr:258 --for <session>)`,
    ]);

    // A pass that cannot read the list keeps the last record.
    const listed = unmarkedLines();
    world.failing = (rest) => rest.startsWith('pulls?');
    expect(pass({ now: '2026-12-10T12:05:00Z' }).failed).toBe(true);
    expect(unmarkedLines()).toEqual(listed);

    // The next list read replaces it: one adopted, one closed.
    delete world.failing;
    world.pulls = world.pulls.filter(({ number }) => number !== 258);
    world.pulls[0]!.body = `<!-- factory-owner: ${OWNER} -->\nFixes: issue 4986`;
    pass({ now: '2026-12-10T12:10:00Z' });
    expect(unmarkedLines()).toEqual([
      'Builder PRs without an owner marker: none',
    ]);
  });

  test('one the pass merged is no longer listed', () => {
    mergeable(80);
    world.pulls[0]!.head!.ref = 'backend-a/issue-4986';
    world.pulls[0]!.body = '';
    switchOn();
    expect(pass().merged).toBe(80);
    expect(unmarkedLines()).toEqual([
      'Builder PRs without an owner marker: none',
    ]);
  });

  test('a dry pass records nothing', () => {
    open(257, 'backend-a/issue-4986', '');
    pass({ write: false });
    expect(readFactoryMerge(paths.root)).toBeNull();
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

describe('the merge queue (issue 352)', () => {
  const QUEUE = {
    bot: 'mergify[bot]',
    branchPrefix: 'mergify/merge-queue/',
    variable: 'FACTORY_MERGE_QUEUE',
    value: 'mergify',
    freezeVariable: 'FACTORY_MERGE_QUEUE_FREEZE',
  };
  const project: Project = { ...FACTORY, mergeQueue: QUEUE };
  let desk: string[];
  let deskDown = false;
  const queuePass = (now = NOW, write = true, recover?: RecoverPull) =>
    factoryMerge({
      paths,
      run,
      write,
      project,
      scratch: join(paths.root, 'scratch'),
      notify: (owner, message) => {
        world.notices.push({ owner, message });
        return world.notifyResult ?? true;
      },
      notifyDesk: (message) => {
        if (deskDown) return false;
        desk.push(message);
        return true;
      },
      now: new Date(now),
      recover,
      wait: (ms) => world.waits.push(ms),
    });
  const later = (minutes: number) =>
    new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
  const posted = () => (world.posted ?? []).map(({ body }) => body);
  const pushes = () =>
    world.calls.filter((call) => call[0] === 'git' && call.includes('push'));
  /** An approved, green pull request behind main that merges cleanly. */
  const ready = (number: number, head = HEAD, owner = OWNER) => {
    mergeable(number, head);
    const pull = world.pulls.at(-1)!;
    Object.assign(pull, {
      mergeable: true,
      body: `<!-- factory-owner: ${owner} -->`,
    });
    Object.assign(pull.head!, { ref: `platform-a/issue-${number}` });
    world.compares[head] = {
      ...(world.compares[head] as Comparison),
      status: 'diverged',
      behind_by: 3,
      base_commit: { sha: sha('e') },
    };
    return pull;
  };
  /** Mergify labels the pull request queued, as it does a few seconds after the command. */
  const labelQueued = (pull: Pull, at: string, login = QUEUE.bot) => {
    pull.labels = [{ name: 'queued' }];
    ((world.events ??= {})[pull.number] ??= []).push({
      event: 'labeled',
      label: { name: 'queued' },
      actor: { login },
      created_at: at,
    });
  };
  const status = (state: string, reason?: string, leftAt = later(20)) =>
    [
      '<!---',
      'DO NOT EDIT',
      '-*- Mergify Payload -*-',
      JSON.stringify({
        version: 1,
        state,
        queued_at: NOW,
        left_at: leftAt,
        ...(reason ? { dequeue_reason: { code: 'x', label: reason } } : {}),
      }),
      '-*- Mergify Payload End -*-',
      '-->',
    ].join('\n');
  const botSays = (number: number, body: string) =>
    world.comments[number]!.push({ user: { login: QUEUE.bot }, body });
  beforeEach(() => {
    desk = [];
    deskDown = false;
    switchOn();
    world.variables = { FACTORY_MERGE_QUEUE: 'mergify' };
  });

  test('with the variable unset it merges as before, after one read of it', () => {
    delete world.variables;
    mergeable(80);
    expect(queuePass()).toMatchObject({ merged: 80, failed: false });
    expect(merges()).toHaveLength(1);
    expect(posted()).toEqual([]);
    expect(
      world.calls.filter((call) =>
        call.some((arg) => arg.includes('actions/variables/')),
      ),
    ).toHaveLength(1);
  });

  test('with it on, every admitted pull request is queued in one pass, behind main, with no merge or branch update', () => {
    ready(80);
    ready(81, OLD);
    const { lines, failed, merged } = queuePass();
    expect({ failed, merged }).toEqual({ failed: false, merged: null });
    expect(world.posted).toEqual([
      { number: 80, body: '@mergifyio queue' },
      { number: 81, body: '@mergifyio queue' },
    ]);
    expect(merges()).toEqual([]);
    expect(pushes()).toEqual([]);
    expect(lines.join('\n')).toContain(
      `#80 at ${HEAD.slice(0, 8)}: queued (G5 and G6 approved, ${CI_CHECK} green)`,
    );
    queuePass(later(3));
    expect(posted()).toHaveLength(2);
  });

  describe("a fork's pull request (outside contributions)", () => {
    const FORK = 'someone/crewmill-fork';
    // Forks switched on (factory.forks), as after the hosted-runner move.
    const forked = { ...project, forks: true };
    const forkPass = (now = NOW, on: Project = forked) =>
      factoryMerge({
        paths,
        run,
        write: true,
        project: on,
        factoryRepo: FACTORY_REPO,
        scratch: join(paths.root, 'scratch'),
        contractTargets: () => CONTRACT_TARGETS,
        notify: (owner, message) => {
          world.notices.push({ owner, message });
          return true;
        },
        notifyDesk: (message) => {
          desk.push(message);
          return true;
        },
        now: new Date(now),
        wait: (ms) => world.waits.push(ms),
      });
    /** An approved, green fork pull request. */
    const fromFork = (number: number, head = HEAD, body = 'A change.') => {
      const pull = ready(number, head);
      pull.head = { ...pull.head!, repo: { full_name: FORK } };
      // GitHub's visibility of the base repository: public, as forks need.
      pull.base = { ...pull.base!, repo: { private: false } };
      pull.body = body;
      return pull;
    };
    test('a fork with two approved conflicting heads earns no turn or conflict count', () => {
      const enabled = { ...forked, turnMinutes: 120 };
      fromFork(80).mergeable = false;
      expect(forkPass(NOW, enabled).lines.join(' ')).toContain(
        'would conflict',
      );
      world.pulls = [];
      fromFork(80, OLD).mergeable = false;
      ready(81, sha('4'));
      expect(forkPass(later(5), enabled).lines.join(' ')).toContain(
        'would conflict',
      );
      expect(
        readFactoryMerge(paths.root)?.turns?.candidates[80],
      ).toBeUndefined();
      expect(world.posted?.map((p) => p.number)).toEqual([81]);
    });

    const forged = `<!-- factory-owner: ${OWNER} -->\n<!-- factory-owner-role: lead -->\nA change.`;

    test('is queued once its gates approved its exact head and CI passed', () => {
      fromFork(80);
      const { lines } = forkPass();
      expect(posted()).toEqual(['@mergifyio queue']);
      expect(lines.join('\n')).toContain(`#80 at ${HEAD.slice(0, 8)}: queued`);
    });

    test.each([
      ['plain', forged],
      [
        'nested in another, which drops to a whole one in a single pass',
        `<!-- factory-own<!-- factory-owner: x -->er: ${OWNER} --> <!-- factory-owner-ro<!-- factory-owner: y -->le: lead -->\nA change.`,
      ],
      ['differently cased', `<!-- FACTORY-OWNER: ${OWNER} -->\nA change.`],
      // A line the merge job's own name check would no longer see.
      [
        'beside other text',
        `<!-- factory-owner --> anything at all\nA change.`,
      ],
    ])(
      'a body with owner-marker lines (%s) is refused, and no session it names is told anything',
      (_, body) => {
        fromFork(80, HEAD, body).mergeable = false;
        const { lines } = forkPass();
        expect(posted()).toEqual([]);
        expect(lines.join('\n')).toContain(
          "not merged, its body has owner-marker lines, which a fork's may not",
        );
        expect(world.notices).toEqual([]);
      },
    );

    const linkTo = (number: number, issue: number, login = REVIEWER) =>
      (world.comments[number] ??= []).push({
        user: { login },
        body: `fork-fixes ${issue}\n\nLinked.`,
      });

    test("is queued when GitHub's closingIssuesReferences at its head hold only issues the lead linked", () => {
      fromFork(80, HEAD, 'A change.\n\nFixes #12');
      world.closing = { 80: [{ repo: PRODUCT_REPO, number: 12 }] };
      linkTo(80, 12);
      forkPass();
      expect(posted()).toEqual(['@mergifyio queue']);
      const query = world.calls.find((call) => call.includes('graphql'))!;
      expect(query).toContain('number=80');
      expect(query.join(' ')).toContain('closingIssuesReferences');
    });

    test.each([
      ['an issue nobody linked', () => {}, `${PRODUCT_REPO}#12`],
      [
        'an issue linked by another login',
        () => linkTo(80, 12, 'someone'),
        `${PRODUCT_REPO}#12`,
      ],
      [
        'the linked number in another repository',
        () => {
          linkTo(80, 12);
          world.closing = { 80: [{ repo: 'acme/other', number: 12 }] };
        },
        'acme/other#12',
      ],
      [
        'a linked issue while the links cannot be read',
        () => {
          linkTo(80, 12);
          // The verdicts read the same comments first; only the link read,
          // after them, fails.
          let reads = 0;
          world.failing = (path) =>
            path === 'issues/80/comments?per_page=100' && ++reads > 1;
        },
        `${PRODUCT_REPO}#12`,
      ],
    ])('is refused when GitHub would close %s', (_, arrange, named) => {
      fromFork(80);
      world.closing = { 80: [{ repo: PRODUCT_REPO, number: 12 }] };
      arrange();
      const { lines } = forkPass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        `not merged, it would close ${named}, which the lead has not linked it to with \`crewmill fork-link\``,
      );
    });

    test.each([
      ['the query fails', () => (world.closingDown = true)],
      [
        'GitHub answers for another head',
        () => (world.closingHead = { 80: OLD }),
      ],
      [
        'the issues run past one page',
        () => (world.closingTotal = { 80: 101 }),
      ],
    ])('is refused when %s', (_, arrange) => {
      fromFork(80);
      arrange();
      const { lines } = forkPass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        'not merged, GitHub would not say which issues it closes at this head',
      );
    });

    test('a branch of the repository is not asked which issues it closes', () => {
      ready(80);
      queuePass();
      expect(world.calls.some((call) => call.includes('graphql'))).toBe(false);
    });

    test.each([
      'Fixes #12',
      'Part of # 3',
      'Closes GH-12',
      'closes gh-7',
      'See https://github.com/x/y/issues/4',
      'After https://github.com/x/y/pull/9',
    ])('a title naming an issue or pull request (%j) is refused', (title) => {
      fromFork(80).title = title;
      const { lines } = forkPass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        'not merged, its title names an issue or pull request',
      );
    });

    test.each([
      ['a long title', 1, 0],
      ['a long body', 0, 1],
      // Each under the cap, but not together.
      ['a title and body together', 0.6, 0.6],
    ])('%s past the size cap is refused', (_, title, body) => {
      const pull = fromFork(80);
      const of = (share: number) =>
        'x'.repeat(Math.ceil(share * FORK_TEXT_LIMIT) + (share ? 1 : 0));
      pull.title = of(title) || 'A change';
      pull.body = of(body) || 'A change.';
      const { lines } = forkPass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        `not merged, its title and body are longer than ${FORK_TEXT_LIMIT} characters together`,
      );
    });

    test('a fork just under the size cap is queued', () => {
      fromFork(80).body = 'x'.repeat(FORK_TEXT_LIMIT - 100);
      forkPass();
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test('after a fork lands, an issue GitHub closed that nobody linked is reopened, a linked one is not, and the lead is told once', () => {
      world.landed.add(78);
      world.mergedPulls[78] = {
        body: 'A change.',
        sha: MERGE_SHA,
        head: HEAD,
        mergedBy: QUEUE.bot,
        headRepo: FORK,
      };
      world.closed = [
        {
          number: 78,
          merged_at: later(-5),
          merge_commit_sha: MERGE_SHA,
          head: { sha: HEAD, repo: { full_name: FORK } },
        },
      ];
      world.closing = {
        78: [
          { repo: PRODUCT_REPO, number: 3557 },
          { repo: PRODUCT_REPO, number: 3558 },
        ],
      };
      world.issues = { 3557: 'closed', 3558: 'closed' };
      linkTo(78, 3557);
      const { failed, lines } = forkPass();
      expect(failed).toBe(false);
      expect(world.issues).toEqual({ 3557: 'closed', 3558: 'open' });
      expect(lines.join('\n')).toContain(
        `#78: reopened ${PRODUCT_REPO}#3558, which the lead had not linked`,
      );
      const reopened = () =>
        desk.filter((message) => message.includes('so the factory reopened'));
      expect(reopened()).toEqual([
        `https://github.com/${FACTORY_REPO}/pull/78 landed from a fork and GitHub closed ${PRODUCT_REPO}#3558, which nobody linked with crewmill fork-link, so the factory reopened it. Check how it passed admission.`,
      ]);
      forkPass(later(6));
      expect(reopened()).toHaveLength(1);
    });

    test('after a fork lands, an issue of another repository with a linked number is reopened', () => {
      world.landed.add(78);
      world.mergedPulls[78] = {
        body: 'A change.',
        sha: MERGE_SHA,
        head: HEAD,
        mergedBy: QUEUE.bot,
        headRepo: FORK,
      };
      world.closed = [
        {
          number: 78,
          merged_at: later(-5),
          merge_commit_sha: MERGE_SHA,
          head: { sha: HEAD, repo: { full_name: FORK } },
        },
      ];
      world.closing = { 78: [{ repo: 'acme/other', number: 3557 }] };
      world.issues = { 3557: 'closed' };
      world.otherIssues = { 3557: 'closed' };
      linkTo(78, 3557);
      const { failed, lines } = forkPass();
      expect(failed).toBe(false);
      expect(world.otherIssues).toEqual({ 3557: 'open' });
      expect(world.issues).toEqual({ 3557: 'closed' });
      expect(lines.join('\n')).toContain(
        '#78: reopened acme/other#3557, which the lead had not linked',
      );
    });

    test("a fork's landing whose closed issues GitHub will not list reopens nothing yet, and tries again", () => {
      world.landed.add(78);
      world.mergedPulls[78] = {
        body: 'A change.',
        sha: MERGE_SHA,
        head: HEAD,
        mergedBy: QUEUE.bot,
        headRepo: FORK,
      };
      world.closed = [
        {
          number: 78,
          merged_at: later(-5),
          merge_commit_sha: MERGE_SHA,
          head: { sha: HEAD, repo: { full_name: FORK } },
        },
      ];
      world.closing = { 78: [{ repo: PRODUCT_REPO, number: 3558 }] };
      world.issues = { 3558: 'closed' };
      world.closingDown = true;
      expect(forkPass().failed).toBe(true);
      expect(world.issues).toEqual({ 3558: 'closed' });
      world.closingDown = false;
      forkPass(later(6));
      expect(world.issues).toEqual({ 3558: 'open' });
    });

    test("a fork's landing closes only the Fixes: issues the lead linked it to", () => {
      // This project's fix line names the issue repository (`Fixes: shop#N`),
      // which is no GitHub keyword here; the factory's own is `Fixes: issue N`.
      // The forged owner line could not pass admission: it reaches only the
      // follow-up, which is what this test reads.
      world.landed.add(78);
      world.mergedPulls[78] = {
        body: `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3557\nFixes: ${REPO_NAME}#3558\nFixes: ${REPO_NAME}#3559`,
        sha: MERGE_SHA,
        head: HEAD,
        mergedBy: QUEUE.bot,
        headRepo: FORK,
      };
      world.closed = [
        {
          number: 78,
          merged_at: later(-5),
          merge_commit_sha: MERGE_SHA,
          head: { sha: HEAD, repo: { full_name: FORK } },
        },
      ];
      world.comments[78] = [
        { user: { login: REVIEWER }, body: 'fork-fixes 3557\n\nLinked.' },
        // Anybody else's link, or one not on the first line, is none.
        { user: { login: 'someone' }, body: 'fork-fixes 3558' },
        { user: { login: REVIEWER }, body: 'Note.\nfork-fixes 3559' },
      ];
      // This production import participates in the verdict even though it
      // lives outside scripts/factory. First registration must protect it.
      const judgeLines = vi.spyOn(judgeInput, 'fixedIssueLines');
      onTestFinished(() => {
        judgeLines.mockRestore();
      });
      const { failed, lines } = forkPass();
      expect(judgeLines).toHaveReturnedWith([3557, 3558, 3559]);
      expect(failed).toBe(false);
      expect(world.issues).toEqual({ 3557: 'closed' });
      expect(lines.join('\n')).toContain(
        '#78: left issue 3558 open, the lead has not linked this fork to it',
      );
      // Its forged owner line names nobody to tell.
      expect(world.notices).toEqual([]);
      // The lead hears once of what stays open (beside the incident for a
      // landing the pass never admitted).
      const unlinked = () =>
        desk.filter((message) => message.includes('nobody linked'));
      expect(unlinked()).toEqual([
        `https://github.com/${FACTORY_REPO}/pull/78 landed from a fork naming issue 3558, issue 3559 on a Fixes: line that nobody linked with crewmill fork-link, so the factory left it open. Close it by hand if the landing fixed it.`,
      ]);
      forkPass(later(6));
      expect(unlinked()).toHaveLength(1);
    });

    test("a fork's landing whose links cannot be read closes nothing yet", () => {
      world.landed.add(78);
      world.mergedPulls[78] = {
        body: `Fixes: ${REPO_NAME}#3557`,
        sha: MERGE_SHA,
        head: HEAD,
        mergedBy: QUEUE.bot,
        headRepo: null,
      };
      world.closed = [
        {
          number: 78,
          merged_at: later(-5),
          merge_commit_sha: MERGE_SHA,
          head: { sha: HEAD, repo: null },
        },
      ];
      world.failing = (path) => path.startsWith('issues/78/comments');
      expect(forkPass().failed).toBe(true);
      expect(world.issues).toEqual({});
      delete world.failing;
      world.comments[78] = [
        { user: { login: REVIEWER }, body: 'fork-fixes 3557' },
      ];
      forkPass(later(6));
      expect(world.issues).toEqual({ 3557: 'closed' });
    });

    test('with contract-runs.on, a released fork whose contract runs passed on its head is queued, and one still held waits', () => {
      const fork = fromFork(80);
      writeFileSync(join(paths.root, 'contract-runs.on'), '');
      const record = (fields: object) =>
        writeFileSync(
          join(paths.root, 'contract-runs.json'),
          JSON.stringify({
            version: 1,
            heads: {
              [HEAD]: {
                subject: 'pr:80',
                pairs: JSON.stringify({ 'Contract: project 1': '' }),
                contexts: ['Contract: project 1'],
                results: {},
                at: NOW,
                ...fields,
              },
            },
          }),
        );
      // Not released yet: the lane holds its head, and the job waits.
      record({
        pairs: 'held',
        contexts: [],
        held: 'fork #80: G6 has not approved this head',
      });
      const held = forkPass();
      expect(posted()).toEqual([]);
      expect(held.lines.join('\n')).toContain(
        `#80 at ${HEAD.slice(0, 8)}: not merged, the contract runs hold ${HEAD.slice(0, 8)}: fork #80: G6 has not approved this head`,
      );
      // Released, and its contract runs passed on this head: it lands.
      record({
        results: { 'Contract: project 1': { state: 'passed', at: NOW } },
      });
      fork.updated_at = later(5);
      const { lines } = forkPass(later(6));
      expect(posted()).toEqual(['@mergifyio queue']);
      expect(lines.join('\n')).toContain(`#80 at ${HEAD.slice(0, 8)}: queued`);
    });

    test.each([
      ['private', { private: true }],
      ['of unknown visibility', {}],
    ])('is refused while the repository is %s', (_, repo) => {
      fromFork(80).base = { ref: 'main', repo };
      const { lines } = forkPass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        "not merged, it is a fork's, and the factory takes forks only in a public repository",
      );
    });

    test('a conflict of a fork goes to the lead: no session owns it', () => {
      fromFork(80).mergeable = false;
      forkPass();
      expect(posted()).toEqual([]);
      expect(world.notices).toEqual([]);
      expect(desk).toEqual([
        expect.stringContaining('Merging the base would conflict'),
      ]);
    });

    test("asRead drops a fork's owner lines and flags them; a branch of the repository is read as it is", () => {
      const fork = {
        number: 80,
        head: { repo: { full_name: FORK } },
        body: forged,
      } as Pull;
      expect(asRead(project, fork)).toMatchObject({
        body: 'A change.',
        ownerLines: true,
      });
      expect(
        asRead(project, { ...fork, body: 'A change.' }),
      ).not.toHaveProperty('ownerLines');
      const own = { ...fork, head: { repo: { full_name: project.repo } } };
      expect(asRead(project, own)).toBe(own);
    });

    test('is never taken while forks are switched off (factory.forks), the default', () => {
      fromFork(80);
      expect(forkPass(NOW, project).lines.join('\n')).toContain(
        'not merged, its branch is not in this repository',
      );
      expect(posted()).toEqual([]);
    });

    test('is never taken without the merge queue', () => {
      delete world.variables;
      fromFork(80);
      expect(forkPass().lines.join('\n')).toContain(
        'not merged, its branch is not in this repository',
      );
      expect(merges()).toEqual([]);
      expect(posted()).toEqual([]);
    });

    test("is never taken in a repository other than the factory's", () => {
      fromFork(80);
      const { lines } = factoryMerge({
        paths,
        run,
        write: true,
        project: forked,
        factoryRepo: 'acme/elsewhere',
        scratch: join(paths.root, 'scratch'),
        now: new Date(NOW),
        wait: () => {},
      });
      expect(lines.join('\n')).toContain(
        'its branch is not in this repository',
      );
      expect(posted()).toEqual([]);
    });

    test('an approval of an earlier head is not carried to a fork head', () => {
      fromFork(80);
      world.comments[80] = [
        { user: { login: REVIEWER }, body: g5(80, OLD) },
        { user: { login: REVIEWER }, body: g6(OLD) },
      ];
      world.compares[OLD] = world.compares[HEAD]!;
      const { lines } = forkPass(NOW, { ...forked, carryPaths: ['weights'] });
      expect(proofCalls()).toEqual([]);
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        `a fork's approval counts only on its exact head, not ${OLD.slice(0, 8)}`,
      );
      // Nothing of the fork is merged or proved on this machine.
      expect(world.calls.filter((call) => call[0] === 'git')).toEqual([]);
    });

    test("the job never asks a fork's reviews itself, on any head, labelled or not: the lead asks for each head", () => {
      writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');
      const pull = fromFork(80);
      world.comments[80] = [];
      forkPass();
      expect(readReviews(paths)).toEqual([]);
      pull.labels = [{ name: 'fork-review' }];
      pull.updated_at = later(9);
      forkPass(later(10));
      // A later green head, pushed after anybody read the first.
      pull.head = { ...pull.head!, sha: OLD };
      pull.updated_at = later(19);
      world.compares[OLD] = world.compares[HEAD]!;
      world.runs[OLD] = [green(OLD)];
      forkPass(later(20));
      expect(readReviews(paths)).toEqual([]);
      expect(posted()).toEqual([]);
    });
  });

  test('a fork needs every gate of the default set and G6, whatever paths it changes', () => {
    const [g5Reviewer, g6Reviewer] = FACTORY.reviewers;
    expect(forkNeeds({ ...g5Reviewer!, needed: () => false })).toBe(
      "it is a fork's pull request",
    );
    expect(
      forkNeeds({ ...g6Reviewer!, needed: () => false, inDefault: false }),
    ).toBe("it is a fork's pull request");
    expect(
      forkNeeds({
        ...g5Reviewer!,
        inDefault: false,
        requiresCleanMerge: undefined,
      }),
    ).toBeNull();
  });

  test('admission is the merge rules: no G6 approval or red CI keeps it out', () => {
    ready(80);
    world.comments[80] = [{ user: { login: REVIEWER }, body: g5(80, HEAD) }];
    ready(81, OLD);
    world.runs[OLD] = [{ ...green(OLD), conclusion: 'failure' }];
    const { lines } = queuePass();
    expect(posted()).toEqual([]);
    expect(lines.join('\n')).toContain('G6 has not approved');
    expect(lines.join('\n')).toContain(`${CI_CHECK} is failure`);
  });

  describe('an approval that lists fold-in items (issue 505)', () => {
    const NEW = sha('d');
    const withFoldIns = (head: string) =>
      `${g6(head)}\n\n**APPROVE**\n\n## Findings\n\n1. [new] [fold-in] scripts/factory/x.ts:12 rename the helper\n2. [new] [optional] scripts/factory/x.ts:30 a shorter name\n`;
    const release = (head: string, login = REVIEWER) => ({
      user: { login },
      body: `land-as-is ${head}: fold-ins deferred\n\nThe rename waits for the next change.\n\n<!-- factory-land-as-is: ${head} -->`,
    });

    test('holds its exact head out of the queue and out of a branch update, and tells its owner once', () => {
      ready(80);
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: withFoldIns(HEAD),
      });
      const { lines } = queuePass();
      queuePass(later(10));
      expect(posted()).toEqual([]);
      expect(pushes()).toEqual([]);
      expect(lines.join('\n')).toContain(
        `#80 at ${HEAD.slice(0, 8)}: not merged, approved, fold-ins pending: 1 from G6`,
      );
      expect(world.notices).toEqual([
        {
          owner: OWNER,
          message: `#80 at ${HEAD} is approved, fold-ins pending: 1 from G6, so it is not queued. Push the fold-in items; the new head is queued once its approval carries or is given again. If the lead defers them, the lead runs crewmill land-as-is on this exact head.`,
        },
      ]);
    });

    test('a newer head approved again is queued', () => {
      ready(80);
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: withFoldIns(HEAD),
      });
      queuePass();
      expect(posted()).toEqual([]);
      world.pulls = [];
      ready(80, NEW);
      world.comments[80]!.unshift({
        user: { login: REVIEWER },
        body: withFoldIns(HEAD),
      });
      queuePass(later(10));
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test('the lead releasing that exact head queues it', () => {
      ready(80);
      world.comments[80]!.push(
        { user: { login: REVIEWER }, body: withFoldIns(HEAD) },
        release(HEAD),
      );
      queuePass();
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test.each([
      ['an older head', () => release(OLD)],
      ['another login', () => release(HEAD, 'someone-else')],
    ])('a release of %s does not queue it', (_case, comment) => {
      ready(80);
      world.comments[80]!.push(
        { user: { login: REVIEWER }, body: withFoldIns(HEAD) },
        comment(),
      );
      queuePass();
      expect(posted()).toEqual([]);
    });

    test('a fold-in approval posted after the release still holds', () => {
      ready(80);
      world.comments[80] = [
        { user: { login: REVIEWER }, body: g5(80, HEAD) },
        release(HEAD),
        { user: { login: REVIEWER }, body: withFoldIns(HEAD) },
      ];
      queuePass();
      expect(posted()).toEqual([]);
    });

    test('with the queue switched off, a held head behind main gets no branch update', () => {
      delete world.variables;
      ready(80);
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: withFoldIns(HEAD),
      });
      const { lines } = queuePass();
      expect(lines.join('\n')).toContain('fold-ins pending');
      expect(lines.join('\n')).not.toContain('update its branch');
      expect(world.calls.filter((call) => call[0] === 'git')).toEqual([]);
      expect(pushes()).toEqual([]);
      expect(merges()).toEqual([]);
    });

    test('with the queue switched off, the hold keeps it unmerged too', () => {
      delete world.variables;
      mergeable(80);
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: withFoldIns(HEAD),
      });
      expect(queuePass()).toMatchObject({ merged: null });
      expect(merges()).toEqual([]);
      world.comments[80]!.push(release(HEAD));
      expect(queuePass(later(10))).toMatchObject({ merged: 80 });
    });
  });

  test('a head that would conflict with main is not queued, and its owner is told', () => {
    ready(80).mergeable = false;
    const { lines } = queuePass();
    expect(posted()).toEqual([]);
    expect(lines.join('\n')).toContain('merging main would conflict');
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining('Merging the base would conflict'),
      },
    ]);
  });

  describe("the reason crewmill status gives for an approved head not queued is the merge job's own (issue 316)", () => {
    const reason = (head = HEAD) =>
      mergeJobReason(readFactoryMerge(paths.root), '80', head, FACTORY_REPO);

    test('one waiting for its contract runs names them and its place in their order, not a gate', () => {
      ready(80);
      writeFileSync(join(paths.root, 'contract-runs.on'), '');
      writeFileSync(
        join(paths.root, 'contract-runs.json'),
        JSON.stringify({
          version: 1,
          heads: {},
          order: [sha('1'), sha('2'), sha('3'), HEAD],
        }),
      );
      queuePass();
      expect(posted()).toEqual([]);
      expect(reason()).toBe(
        'the contract runs are queued on aaaaaaaa, 3 heads ahead',
      );
      // Of another head, or another repository, the line says nothing.
      expect(reason(OLD)).toBeNull();
      expect(
        mergeJobReason(readFactoryMerge(paths.root), '80', HEAD, 'org/other'),
      ).toBeNull();
    });

    test.each([
      [
        'a missing approval',
        () => {
          world.comments[80] = [
            { user: { login: REVIEWER }, body: g5(80, HEAD) },
          ];
        },
        'G6 has not approved aaaaaaaa (it changes scripts/factory/x.ts)',
      ],
      [
        'a conflict',
        () => {
          world.pulls[0]!.mergeable = false;
        },
        'merging main would conflict',
      ],
      [
        'a red Factory CI result',
        () => {
          world.runs[HEAD] = [{ ...green(HEAD), conclusion: 'failure' }];
        },
        `${CI_CHECK} is failure on aaaaaaaa`,
      ],
      [
        'the hold label',
        () => {
          world.pulls[0]!.labels = [{ name: 'hold' }];
        },
        'it has the hold label',
      ],
    ])('one with %s names it', (_, change, expected) => {
      ready(80);
      change();
      queuePass();
      expect(posted()).toEqual([]);
      expect(reason()).toBe(expected);
    });
  });

  test('an unanswered command is posted once more after 5 minutes and the lead is told once', () => {
    const pull = ready(80);
    queuePass();
    queuePass(later(3));
    expect(posted()).toEqual(['@mergifyio queue']);
    const { lines } = queuePass(later(6));
    expect(lines.join('\n')).toContain('#80 at aaaaaaaa: queued again (');
    const waiting = queuePass(later(12));
    expect(waiting.lines.join('\n')).toContain(
      '#80 at aaaaaaaa: waiting for the merge queue to answer',
    );
    expect(waiting.lines.join('\n')).not.toContain('in the merge queue');
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio queue']);
    expect(desk).toEqual([
      `Mergify did not label https://github.com/${FACTORY_REPO}/pull/80 queued within 5 minutes of the factory's queue command (comment 9001). The factory posts the command once more if the pull request still passes every merge rule; check the queue if Mergify does not answer that either.`,
    ]);
    labelQueued(pull, later(13));
    queuePass(later(18));
    queuePass(later(24));
    expect(posted()).toHaveLength(2);
    expect(desk).toHaveLength(1);
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          'is in the merge queue: Mergify tests it on top of main',
        ),
      },
    ]);
  });

  test('a desk notice that did not go out is sent on a later pass', () => {
    ready(80);
    queuePass();
    deskDown = true;
    expect(queuePass(later(6)).failed).toBe(true);
    expect(posted()).toHaveLength(2);
    deskDown = false;
    queuePass(later(12));
    queuePass(later(18));
    expect(desk).toHaveLength(1);
    expect(posted()).toHaveLength(2);
  });

  test('the retry is an admission: a head held before it is not queued again', () => {
    const pull = ready(80);
    queuePass();
    pull.labels = [{ name: 'hold' }];
    const { lines } = queuePass(later(6));
    expect(lines.join('\n')).toContain('it has the hold label');
    expect(posted()).toEqual(['@mergifyio queue']);
    expect(desk).toHaveLength(1);
    queuePass(later(12));
    expect(posted()).toEqual(['@mergifyio queue']);
    pull.labels = [];
    queuePass(later(18));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio queue']);
    queuePass(later(24));
    expect(posted()).toHaveLength(2);
    expect(desk).toHaveLength(1);
  });

  test("only Mergify's queued label after the command is its answer, not a label left from an earlier head", () => {
    const pull = ready(80);
    labelQueued(pull, later(-60));
    pull.labels = [{ name: 'dequeued' }];
    labelQueued(ready(81, OLD), later(1), REVIEWER);
    world.pulls.at(-1)!.labels = [];
    queuePass();
    expect(posted()).toHaveLength(2);
    queuePass(later(6));
    expect(posted()).toHaveLength(4);
    expect(desk).toHaveLength(2);
    labelQueued(pull, later(7));
    labelQueued(world.pulls.at(-1)!, later(7));
    queuePass(later(12));
    queuePass(later(18));
    expect(posted()).toHaveLength(4);
    expect(desk).toHaveLength(2);
  });

  test('a dequeued head is not queued again; a new head is', () => {
    const pull = ready(80);
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    pull.labels = [{ name: 'dequeued' }];
    const { lines } = queuePass(later(12));
    expect(lines.join('\n')).toContain(
      '#80 at aaaaaaaa: not queued, it left the merge queue; waiting for a new head',
    );
    queuePass(later(18));
    expect(posted()).toEqual(['@mergifyio queue']);
    expect(desk).toEqual([]);
    pull.head!.sha = OLD;
    world.comments[80] = [
      { user: { login: REVIEWER }, body: g5(80, OLD) },
      { user: { login: REVIEWER }, body: g6(OLD) },
    ];
    world.runs[OLD] = [green(OLD)];
    world.compares[OLD] = world.compares[HEAD]!;
    queuePass(later(24));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio queue']);
  });

  test('switched off, an admitted head the queue does not hold is merged by the old path, with no second command', () => {
    mergeable(80);
    Object.assign(world.pulls.at(-1)!, { mergeable: true });
    queuePass();
    expect(posted()).toEqual(['@mergifyio queue']);
    delete world.variables;
    expect(queuePass(later(6))).toMatchObject({ merged: 80, failed: false });
    expect(merges()).toHaveLength(1);
    expect(posted()).toEqual(['@mergifyio queue']);
    expect(desk).toEqual([]);
  });

  test('switched off, an answered head Mergify dequeued is merged by the old path', () => {
    mergeable(80);
    const pull = world.pulls.at(-1)!;
    Object.assign(pull, { mergeable: true });
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    pull.labels = [{ name: 'dequeued' }];
    delete world.variables;
    expect(queuePass(later(12))).toMatchObject({ merged: 80, failed: false });
    expect(posted()).toEqual(['@mergifyio queue']);
  });

  test('a head with nothing to land is not queued, whether main moved on or not', () => {
    ready(80);
    world.compares[HEAD] = {
      ...(world.compares[HEAD] as Comparison),
      status: 'behind',
      behind_by: 2,
      files: [],
    };
    const { lines } = queuePass();
    expect(posted()).toEqual([]);
    expect(lines.join('\n')).toContain('aaaaaaaa changes nothing');
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          'The head has no changes against the base. Check whether the change already landed.',
        ),
      },
    ]);
  });

  describe('file turns', () => {
    const enabled = { ...project, turnMinutes: 120 };
    const tick = (minutes: number) =>
      pass({ project: enabled, now: later(minutes) });

    const receipt = () => readFactoryMerge(paths.root)?.turns?.candidates[80];
    function holdFiles() {
      ready(80).mergeable = false;
      tick(0);
      world.pulls = [];
      const holder = ready(80, OLD);
      holder.mergeable = false;
      tick(5);
      expect(receipt()?.until).toBe(Date.parse(later(125)));
      return holder;
    }

    test.each(['CHANGES requested', 'WITHDRAWN'])(
      'a %s verdict releases an admitted holder after dequeue',
      (word) => {
        const holder = holdFiles();
        holder.mergeable = true;
        tick(10);
        labelQueued(holder, later(11));
        tick(15);
        holder.labels = [{ name: 'dequeued' }];
        world.comments[80]!.push({
          user: { login: REVIEWER },
          body: g5(80, OLD, word, true),
        });
        ready(81, sha('4'));
        const after = tick(20);
        expect(after.lines.join(' ')).toContain('left the merge queue');
        expect(receipt()).toBeUndefined();
        expect(world.posted?.map((p) => p.number)).toEqual([80, 81]);
      },
    );

    test('a fold-in holds admission without changing the deadline', () => {
      holdFiles();
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: `${g6(OLD)}\n\n**APPROVE**\n\n## Findings\n\n1. [new] [fold-in] scripts/factory/x.ts:12 fix the name\n`,
      });
      world.runs[OLD] = [];
      tick(10);
      expect(receipt()?.until).toBe(Date.parse(later(125)));
    });

    test('a resolution on a newer base and later pushes keep the original deadline while review and CI catch up', () => {
      const holder = holdFiles();
      const before = receipt();
      for (const [minute, id] of [
        [10, '6'],
        [20, '7'],
        [115, '8'],
        [125, '9'],
      ] as const) {
        const next = sha(id);
        holder.head!.sha = next;
        world.compares[next] = {
          ...ahead([
            file(
              'scripts/factory/x.ts',
              '@@ -1 +1 @@\n-main advanced\n+resolved',
            ),
          ]),
          base_commit: { sha: sha('f') },
        };
        world.runs[next] = minute === 20 ? [] : [green(next)];
        if (minute === 10) ready(81, sha('1'));
        tick(minute);
        if (minute < 125) {
          expect(receipt()?.conflict).toBe(before?.conflict);
          expect(receipt()?.until).toBe(before?.until);
          expect(posted()).toEqual([]);
        }
      }
      expect(receipt()?.until).toBeUndefined();
      expect(world.posted?.map((p) => p.number)).toEqual([81]);
    });

    test('a failed verdict read keeps the turn but holds no one until the next pass', () => {
      holdFiles();
      const before = receipt();
      world.failing = (path) => path.startsWith('issues/80/comments');
      ready(81, sha('3'));
      expect(tick(10).failed).toBe(true);
      expect(receipt()).toEqual(before);
      expect(world.posted?.map((p) => p.number)).toEqual([81]);
      world.failing = undefined;
      ready(82, sha('6'));
      tick(15);
      expect(receipt()?.until).toBe(before?.until);
      expect(world.posted?.map((p) => p.number)).toEqual([81]);
    });

    test('a negative verdict releases a pushed holder before CI', () => {
      const holder = holdFiles();
      holder.head!.sha = sha('6');
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: g5(80, OLD, 'CHANGES requested', true),
      });
      world.runs[sha('6')] = [];
      ready(81, sha('1'));
      tick(10);
      expect(receipt()).toBeUndefined();
      expect(world.posted?.map((p) => p.number)).toEqual([81]);
    });

    test('head movement at the last read preserves the turn for revalidation', () => {
      const holder = holdFiles();
      world.reread = {
        80: { ...holder, head: { ...holder.head, sha: sha('9') } },
      };
      tick(10);
      expect(receipt()?.until).toBe(Date.parse(later(125)));
    });

    test('CI comes before refresh on a pushed holder and frees the update slot', () => {
      const holder = holdFiles();
      const next = sha('4');
      holder.head!.sha = next;
      world.compares[next] = {
        ...ahead([file('scripts/factory/x.ts')]),
        base_commit: { sha: sha('f') },
      };
      world.runs[next] = [
        { ...green(next), status: 'in_progress', conclusion: null },
      ];
      const path = join(paths.root, 'factory-merge.json');
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      saved.reviewHeads = { [project.repo]: { 80: next } };
      saved.pending = {
        [project.repo]: { 80: { head: next, number: 80, at: later(5) } },
      };
      writeFileSync(path, JSON.stringify(saved));
      const pending = () =>
        JSON.parse(readFileSync(path, 'utf8')).pending[project.repo];
      const ci = tick(10);
      expect(ci.lines.join(' ')).not.toContain('waiting for fresh');
      expect(pending()[80].head).toBe(next);
      world.runs[next] = [green(next)];
      const reviewed = tick(15);
      expect(reviewed.lines.join(' ')).toContain('waiting for fresh');
      expect(pending()).toEqual({});
      expect(receipt()?.until).toBe(Date.parse(later(125)));
    });

    test('fresh approvals on the requested head retain the turn', () => {
      holdFiles();
      const path = join(paths.root, 'factory-merge.json');
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      saved.reviewHeads = { [project.repo]: { 80: OLD } };
      writeFileSync(path, JSON.stringify(saved));
      tick(10);
      expect(receipt()?.until).toBe(Date.parse(later(125)));
    });

    test('a disabled switch or a different repository discards the old receipt', () => {
      holdFiles();
      const path = join(paths.root, 'factory-merge.json');
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      queuePass(later(10));
      expect(JSON.parse(readFileSync(path, 'utf8')).turns).toBeUndefined();
      writeFileSync(
        path,
        JSON.stringify({ ...saved, repo: 'example/another' }),
      );
      tick(15);
      expect(receipt()?.until).toBeUndefined();
    });

    test.each(['fork', 'draft', 'hold'])(
      'a %s cannot link the holder and a waiter',
      (kind) => {
        holdFiles();
        const outsider = ready(83, sha('4'));
        outsider.title = 'Revert "anything"';
        outsider.body += '\nLand together: #80, #81';
        if (kind === 'fork')
          outsider.head!.repo!.full_name = 'example/external';
        if (kind === 'draft') outsider.draft = true;
        if (kind === 'hold') outsider.labels = [{ name: project.holdLabel }];
        ready(81, sha('3'));
        tick(10);
        expect(posted()).toEqual([]);
        expect(
          world.calls.flat().filter((arg) => arg.includes('...' + sha('4'))),
        ).toEqual([]);
      },
    );

    test('a second conflict reserves the files through a fresh head until admission', () => {
      ready(80).mergeable = false;
      tick(0);
      tick(5);
      world.pulls = [];
      ready(80, OLD).mergeable = false;
      ready(81, sha('1'));
      tick(10);
      expect(posted()).toEqual([]);
      expect(
        turnLines(readFactoryMerge(paths.root)?.turns, Date.parse(later(10))),
      ).toEqual([
        `#80 has the turn until ${later(130)}`,
        '#81 waits for #80 on scripts/factory/x.ts',
      ]);
      tick(15);
      expect(
        world.notices.filter((n) => n.message.includes('turn until')),
      ).toHaveLength(1);
      world.pulls = [];
      ready(80, sha('2'));
      ready(82, sha('3'));
      tick(20);
      expect(world.posted?.map((p) => p.number)).toEqual([80]);
      world.pulls.shift();
      tick(25);
      expect(world.posted?.map((p) => p.number)).toEqual([80, 82]);
    });

    test.each(['draft', 'hold', 'closed', 'deadline'])(
      'releases on %s',
      (reason) => {
        ready(80).mergeable = false;
        tick(0);
        world.pulls = [];
        const holder = ready(80, OLD);
        holder.mergeable = false;
        tick(5);
        if (reason === 'draft') holder.draft = true;
        if (reason === 'hold') holder.labels = [{ name: project.holdLabel }];
        if (reason === 'closed') world.pulls = [];
        ready(81, sha('1'));
        tick(reason === 'deadline' ? 125 : 10);
        expect(world.posted?.map((p) => p.number)).toEqual([81]);
      },
    );

    test('leaves an already admitted pull in the queue', () => {
      ready(80).mergeable = false;
      const other = ready(81, sha('1'));
      tick(0);
      labelQueued(other, later(2));
      world.pulls.shift();
      ready(80, OLD).mergeable = false;
      tick(5);
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test('without the setting two conflicts do not change admission', () => {
      ready(80).mergeable = false;
      queuePass();
      world.pulls = [];
      ready(80, OLD).mergeable = false;
      ready(81, sha('1'));
      queuePass(later(5));
      expect(world.posted?.map((p) => p.number)).toEqual([81]);
    });
  });

  test('a conflicting head with no owner session is reported to the desk', () => {
    ready(80);
    Object.assign(world.pulls.at(-1)!, { mergeable: false, body: '' });
    queuePass();
    expect(posted()).toEqual([]);
    expect(desk).toEqual([expect.stringContaining('/pull/80')]);
  });

  test('while GitHub has not worked out whether it merges cleanly, the head waits', () => {
    ready(80).mergeable = null;
    const { lines, failed } = queuePass();
    expect(failed).toBe(false);
    expect(posted()).toEqual([]);
    expect(world.notices).toEqual([]);
    expect(lines.join('\n')).toContain(
      'not queued, GitHub has not yet worked out whether it merges cleanly',
    );
  });

  test('a command GitHub did not confirm fails the pass and is posted again on the next', () => {
    ready(80);
    world.failing = (path) => path === 'issues/80/comments';
    const { failed, lines } = queuePass();
    expect(failed).toBe(true);
    expect(lines.join('\n')).toContain(
      'not queued, GitHub did not confirm the queue command: gh: Server Error (HTTP 500)',
    );
    // A pass that fails the same way again still says why, never silently.
    const again = queuePass(later(6));
    expect(again.failed).toBe(true);
    expect(again.lines.join('\n')).toContain(
      'not queued, GitHub did not confirm the queue command: gh: Server Error (HTTP 500)',
    );
    delete world.failing;
    queuePass(later(12));
    expect(posted()).toEqual(['@mergifyio queue']);
  });

  test('a pull request closed unmerged leaves the queue state', () => {
    const pull = ready(80);
    queuePass();
    world.pulls = [];
    world.reread = { 80: { ...pull, state: 'closed' } };
    queuePass(later(6));
    delete world.reread;
    world.pulls = [pull];
    queuePass(later(12));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio queue']);
    expect(world.notices).toEqual([]);
  });

  test('its landing closes the issues it fixes and tells its owner', () => {
    const pull = ready(80);
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    world.notices = [];
    world.pulls = [];
    world.landed.add(80);
    world.mergedPulls[80] = {
      body: `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3555`,
      sha: MERGE_SHA,
    };
    expect(queuePass(later(31))).toMatchObject({ failed: false });
    expect(world.issues).toEqual({ 3555: 'closed' });
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: `https://github.com/${FACTORY_REPO}/pull/80 landed as ${MERGE_SHA}. If main goes red from it, revert within 15 minutes.`,
      },
    ]);
    expect(merges()).toEqual([]);
  });

  test('a pull request the lead queued by hand is left to the queue, with the switch on or off', () => {
    ready(80).labels = [{ name: 'queued' }];
    expect(queuePass().lines.join('\n')).toContain(
      '#80 at aaaaaaaa: in the merge queue',
    );
    delete world.variables;
    queuePass(later(6));
    expect(merges()).toEqual([]);
    expect(posted()).toEqual([]);
    expect(pushes()).toEqual([]);
  });

  test('a switch it cannot read neither merges nor queues', () => {
    ready(80);
    world.failing = (path) => path.startsWith('actions/variables/');
    const { failed, lines } = queuePass();
    expect(failed).toBe(true);
    expect(lines.join('\n')).toContain('nothing is merged or queued this pass');
    expect(merges()).toEqual([]);
    expect(posted()).toEqual([]);
  });

  test('a dry pass says it would queue and posts nothing', () => {
    ready(80);
    const { lines } = queuePass(NOW, false);
    expect(lines.join('\n')).toContain('#80 at aaaaaaaa: would queue');
    expect(world.calls.filter((call) => call.includes('POST'))).toEqual([]);
  });

  test("the queue's own draft pull requests are passed over", () => {
    ready(80);
    world.pulls.push({
      number: 90,
      state: 'open',
      draft: true,
      user: { login: QUEUE.bot },
      labels: [],
      base: { ref: 'main' },
      head: {
        sha: sha('f'),
        ref: 'mergify/merge-queue/123',
        repo: { full_name: FACTORY_REPO },
      },
    });
    expect(queuePass().lines.join('\n')).not.toContain('#90');
  });

  test('a non-bot pull request on the queue branch prefix is audited and dequeued', () => {
    const pull = ready(80);
    pull.user = { login: REVIEWER };
    pull.head!.ref = 'mergify/merge-queue/forged';
    pull.labels = [{ name: 'queued' }];
    world.comments[80] = [];
    queuePass();
    expect(posted()).toEqual(['@mergifyio dequeue']);
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT .*pull\/80 at aaaaaaaa was in the merge queue without the factory's admission/,
      ),
    ]);
  });

  test('a dequeue tells the owner with its reason, keeps that head out, and a second one alerts the lead', () => {
    const pull = ready(80);
    // An older dequeue comment from before admission must be ignored.
    botSays(80, status('dequeued', 'Stale reason', later(-30)));
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    world.notices = [];
    pull.labels = [{ name: 'dequeued' }];
    botSays(80, status('dequeued', 'Checks failed on the draft', later(10)));
    const { lines } = queuePass(later(12));
    expect(lines.join('\n')).toContain(
      `#80 at ${HEAD.slice(0, 8)}: not queued, it left the merge queue (Checks failed on the draft); waiting for a new head`,
    );
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          'left the merge queue (Checks failed on the draft). The factory does not queue this head again.',
        ),
      },
    ]);
    queuePass(later(18));
    expect(posted()).toEqual(['@mergifyio queue']);
    expect(world.notices).toHaveLength(1);
    expect(desk).toEqual([]);

    // The owner merges main and pushes: the new head is admitted afresh.
    pull.head!.sha = OLD;
    pull.labels = [];
    world.comments[80] = [
      { user: { login: REVIEWER }, body: g5(80, OLD) },
      { user: { login: REVIEWER }, body: g6(OLD) },
    ];
    world.runs[OLD] = [green(OLD)];
    world.compares[OLD] = world.compares[HEAD]!;
    queuePass(later(24));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio queue']);
    botSays(80, status('dequeued', 'Merge conflict', later(28)));
    queuePass(later(30));
    expect(desk).toEqual([
      expect.stringMatching(/^INCIDENT Repeated dequeue: .*Merge conflict/),
    ]);
  });

  test("the lead's queue command for a dequeued head (a flake) is respected and followed", () => {
    const pull = ready(80);
    queuePass();
    botSays(80, status('dequeued', 'Checks failed on the draft', later(4)));
    queuePass(later(6));
    pull.labels = [{ name: 'queued' }];
    const { lines } = queuePass(later(12));
    expect(lines.join('\n')).toContain(
      '#80 at aaaaaaaa: in the merge queue (G5 and G6 approved',
    );
    expect(posted()).toEqual(['@mergifyio queue']);
    botSays(80, status('dequeued', 'Checks failed again', later(16)));
    pull.labels = [{ name: 'dequeued' }];
    queuePass(later(18));
    expect(world.notices.map(({ message }) => message)).toEqual([
      expect.stringContaining('(Checks failed on the draft)'),
      expect.stringContaining('(Checks failed again)'),
    ]);
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT Repeated dequeue: .*Checks failed again/,
      ),
    ]);
  });

  test('a dequeue with no live owner goes to the lead, and untrusted reason text is sanitized', () => {
    ready(80);
    queuePass();
    world.notifyResult = 'absent';
    botSays(
      80,
      status(
        'dequeued',
        `Checks timed out\n\`rm -rf /\` <script>${'x'.repeat(200)}`,
        later(4),
      ),
    );
    queuePass(later(6));
    expect(desk).toHaveLength(1);
    expect(desk[0]).toMatch(/^INCIDENT No live PR owner: .*Checks timed out/);
    expect(desk[0]).not.toMatch(/[`<>\n]/);
    const reason = /\(([^)]+)\)/.exec(desk[0]!)?.[1] ?? '';
    expect(reason.length).toBeLessThanOrEqual(120);
  });

  test('a factory dequeue records ownerless work on its admitted head before acknowledging delivery', () => {
    const pull = ready(80);
    queuePass();
    pull.labels = [{ name: 'dequeued' }];
    world.notifyResult = 'absent';
    botSays(80, status('dequeued', 'Checks timed out', later(4)));
    const targets: RecoveryTarget[] = [];
    const recover: RecoverPull = (target) => {
      targets.push(target);
      return true;
    };
    expect(queuePass(later(6), true, recover).failed).toBe(false);
    expect(targets).toEqual([
      {
        repo: FACTORY.repo,
        number: 80,
        head: HEAD,
        notice: { kind: 'dequeue' },
        factoryAdmission: true,
      },
    ]);
    expect(desk).toEqual([]);
    expect(queuePass(later(12), true, recover).failed).toBe(false);
    expect(targets).toHaveLength(1);
  });

  test('a queued pull request without approval (a forged queue command) is dequeued and reported once, even past the pass cap or while CI is pending', () => {
    for (let i = 0; i < 11; i++) {
      const older = ready(50 + i, sha('c'));
      world.comments[50 + i] = [];
      older.labels = [];
    }
    const pull = ready(80);
    world.comments[80] = [{ user: { login: REVIEWER }, body: g5(80, HEAD) }];
    world.runs[HEAD] = [{ ...green(HEAD), status: 'in_progress' }];
    pull.labels = [{ name: 'queued' }];
    queuePass();
    expect(posted()).toEqual(['@mergifyio dequeue']);
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT .*pull\/80 at aaaaaaaa was in the merge queue without the factory's admission \(G6 has not approved aaaaaaaa/,
      ),
    ]);
    queuePass(later(31));
    expect(posted()).toEqual(['@mergifyio dequeue']);
    expect(desk).toHaveLength(1);
  });

  test('a queued head that differs from the admitted head (push between reread and command) is taken out and reported', () => {
    const pull = ready(80);
    queuePass();
    expect(posted()).toEqual(['@mergifyio queue']);
    // Unreviewed head pushed and picked up by Mergify under the pending command.
    pull.head!.sha = OLD;
    pull.labels = [{ name: 'queued' }];
    world.runs[OLD] = [green(OLD)];
    world.compares[OLD] = world.compares[HEAD]!;
    queuePass(later(6));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio dequeue']);
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT .*pull\/80 was in the merge queue at bbbbbbbb, not at aaaaaaaa, the head the factory admitted\. The factory posted @mergifyio dequeue/,
      ),
    ]);
  });

  test('an admitted pull request that lands at a different head alerts the lead, retrying if desk delivery fails', () => {
    const pull = ready(80);
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    world.pulls = [];
    world.landed.add(80);
    world.mergedPulls[80] = {
      body: `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3555`,
      sha: MERGE_SHA,
      head: OLD,
      mergedBy: QUEUE.bot,
    };
    world.closed = [
      {
        number: 80,
        merged_at: later(11),
        merge_commit_sha: MERGE_SHA,
        head: { sha: OLD },
      },
    ];
    deskDown = true;
    expect(queuePass(later(12)).failed).toBe(true);
    expect(desk).toEqual([]);
    deskDown = false;
    expect(queuePass(later(18)).failed).toBe(false);
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT .*pull\/80 landed at bbbbbbbb, not at aaaaaaaa, the head the factory admitted/,
      ),
    ]);
    expect(world.issues).toEqual({});
  });

  test('a dequeued pull request merged by hand triggers the bypass incident instead of a queue landing', () => {
    ready(80);
    queuePass();
    botSays(80, status('dequeued', 'Checks failed on the draft', later(4)));
    queuePass(later(6));
    world.pulls = [];
    world.landed.add(80);
    world.mergedPulls[80] = {
      body: `<!-- factory-owner: ${OWNER} -->`,
      sha: MERGE_SHA,
      head: HEAD,
      mergedBy: REVIEWER,
    };
    world.closed = [
      {
        number: 80,
        merged_at: later(11),
        merge_commit_sha: MERGE_SHA,
        head: { sha: HEAD },
      },
    ];
    deskDown = true;
    expect(queuePass(later(12)).failed).toBe(true);
    expect(desk).toEqual([]);
    deskDown = false;
    const second = queuePass(later(18));
    expect(second.failed).toBe(false);
    expect(second.lines.join('\n')).not.toContain(
      'landed through the merge queue',
    );
    expect(desk).toEqual([
      `INCIDENT https://github.com/${FACTORY_REPO}/pull/80 landed on main as ${MERGE_SHA}, merged by ${REVIEWER}, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
    ]);
  });

  test('unadmit persists and retries its desk incident even after Mergify removes the queued label, and sanitizes PR-controlled paths', () => {
    const pull = ready(80);
    world.comments[80] = [{ user: { login: REVIEWER }, body: g5(80, HEAD) }];
    world.compares[HEAD] = {
      ...(world.compares[HEAD] as Comparison),
      files: [file('scripts/factory/bad\n`rm -rf /`.ts')],
    };
    pull.labels = [{ name: 'queued' }];
    deskDown = true;
    expect(queuePass().failed).toBe(true);
    expect(posted()).toEqual(['@mergifyio dequeue']);
    expect(desk).toEqual([]);

    // Mergify processes @mergifyio dequeue and drops the queued label before desk recovers.
    pull.labels = [{ name: 'dequeued' }];
    deskDown = false;
    expect(queuePass(later(6)).failed).toBe(false);
    expect(desk).toHaveLength(1);
    expect(desk[0]).toMatch(
      /^INCIDENT .*pull\/80 at aaaaaaaa was in the merge queue without the factory's admission/,
    );
    expect(desk[0]).not.toMatch(/[\n`]/);
    // Retries stop once delivered.
    expect(queuePass(later(12)).failed).toBe(false);
    expect(desk).toHaveLength(1);
  });

  test('an ownerless dequeue whose desk delivery fails retries on the next pass', () => {
    ready(80);
    queuePass();
    world.notifyResult = 'absent';
    botSays(80, status('dequeued', 'Checks timed out', later(4)));
    deskDown = true;
    expect(queuePass(later(6)).failed).toBe(true);
    expect(desk).toEqual([]);
    deskDown = false;
    expect(queuePass(later(12)).failed).toBe(false);
    expect(desk).toEqual([
      expect.stringMatching(/^INCIDENT No live PR owner: .*Checks timed out/),
    ]);
    expect(queuePass(later(18)).failed).toBe(false);
    expect(desk).toHaveLength(1);
  });

  test('prefers dequeue_reason.message over generic label and ignores pre-command dequeue comments on quick re-admission', () => {
    const pull = ready(80);
    // Prior dequeue comment with id <= new command id (9001) within 60 seconds.
    (
      world.comments[80] as {
        id?: number;
        user: { login: string };
        body: string;
      }[]
    ).push({
      id: 9000,
      user: { login: QUEUE.bot },
      body: [
        '<!---',
        'DO NOT EDIT',
        '-*- Mergify Payload -*-',
        JSON.stringify({
          version: 1,
          state: 'dequeued',
          queued_at: later(-2),
          left_at: new Date(Date.parse(NOW) - 10_000).toISOString(),
          dequeue_reason: {
            code: 'PR_DEQUEUED',
            label: 'pull request dequeued',
            message: 'Stale pre-admission dequeue',
          },
        }),
        '-*- Mergify Payload End -*-',
        '-->',
      ].join('\n'),
    });
    queuePass();
    // Pass 2 (5 min later, unlabelled): id 9000 <= entry.comment (9001) is ignored,
    // so no false dequeue fires and the normal 5-minute unanswered retry runs (id 9002).
    const second = queuePass(later(5));
    expect(second.lines.join('\n')).toContain('queued again');
    expect(world.notices).toEqual([]);
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio queue']);

    // Now a real post-command dequeue comment (id 9003 > 9002) arrives with real Mergify payload shape.
    (
      world.comments[80] as {
        id?: number;
        user: { login: string };
        body: string;
      }[]
    ).push({
      id: 9003,
      user: { login: QUEUE.bot },
      body: [
        '<!---',
        'DO NOT EDIT',
        '-*- Mergify Payload -*-',
        JSON.stringify({
          version: 1,
          state: 'dequeued',
          queued_at: later(6),
          left_at: later(10),
          dequeue_reason: {
            code: 'PR_DEQUEUED',
            label: 'pull request dequeued',
            message: 'Queue conditions are not satisfied',
          },
        }),
        '-*- Mergify Payload End -*-',
        '-->',
      ].join('\n'),
    });
    queuePass(later(11));
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          'left the merge queue (Queue conditions are not satisfied)',
        ),
      },
    ]);
    expect(pull.number).toBe(80);
  });

  test('upgrading from a PR 375 state file without alerts floors the closed-PR audit at state.last', () => {
    // Simulate a live installation upgrading from PR 375 (state.last set, no alerts/landedQueue).
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({
        last: later(-10),
        said: {},
        reviews: {},
        followups: {},
        told: {},
        refusals: {},
        pending: {},
        reviewHeads: {},
        unowned: {},
        queue: {},
      }),
    );
    world.landed.add(75);
    world.mergedPulls[75] = {
      body: '',
      sha: MERGE_SHA,
      head: HEAD,
      mergedBy: QUEUE.bot,
    };
    world.landed.add(76);
    world.mergedPulls[76] = {
      body: '',
      sha: MERGE_SHA,
      head: OLD,
      mergedBy: REVIEWER,
    };
    world.closed = [
      // Landed BEFORE state.last: must NOT alert on upgrade.
      {
        number: 75,
        merged_at: later(-15),
        merge_commit_sha: MERGE_SHA,
        head: { sha: HEAD },
      },
      // Landed AFTER state.last: MUST alert.
      {
        number: 76,
        merged_at: later(-5),
        merge_commit_sha: MERGE_SHA,
        head: { sha: OLD },
      },
    ];
    queuePass();
    expect(desk).toEqual([
      `INCIDENT https://github.com/${FACTORY_REPO}/pull/76 landed on main as ${MERGE_SHA}, merged by ${REVIEWER}, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
    ]);
  });

  test('a head somebody else queued that meets admission is adopted, and its landing closes issues with no bypass incident', () => {
    const pull = ready(80);
    pull.labels = [{ name: 'queued' }];
    const { lines } = queuePass();
    expect(posted()).toEqual([]);
    expect(lines.join('\n')).toContain(
      'in the merge queue (G5 and G6 approved',
    );
    world.pulls = [];
    world.landed.add(80);
    world.mergedPulls[80] = {
      body: `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3556`,
      sha: MERGE_SHA,
      head: HEAD,
      mergedBy: QUEUE.bot,
    };
    world.closed = [
      {
        number: 80,
        merged_at: later(10),
        merge_commit_sha: MERGE_SHA,
        head: { sha: HEAD },
      },
    ];
    queuePass(later(11));
    expect(world.issues).toEqual({ 3556: 'closed' });
    expect(desk).toEqual([]);
  });

  test('a verdict withdrawn while queued takes it out and tells its owner', () => {
    const pull = ready(80);
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    world.comments[80]!.push({
      user: { login: REVIEWER },
      body: `g6-changes ${HEAD}`,
    });
    pull.updated_at = later(10);
    queuePass(later(12));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio dequeue']);
    expect(world.notices.at(-1)).toEqual({
      owner: OWNER,
      message: expect.stringContaining(
        "was taken out of the merge queue: G6's latest verdict",
      ),
    });
    // Mergify has not taken it out yet: still the job's own, no incident.
    pull.updated_at = later(16);
    queuePass(later(18));
    expect(posted()).toEqual(['@mergifyio queue', '@mergifyio dequeue']);
    expect(desk).toEqual([]);

    // G6 approves the head again: admitted afresh, and followed afresh.
    pull.labels = [{ name: 'dequeued' }];
    world.comments[80]!.push({ user: { login: REVIEWER }, body: g6(HEAD) });
    pull.updated_at = later(20);
    queuePass(later(24));
    expect(posted()).toEqual([
      '@mergifyio queue',
      '@mergifyio dequeue',
      '@mergifyio queue',
    ]);
    labelQueued(pull, later(25));
    world.comments[80]!.push({
      user: { login: REVIEWER },
      body: `g6-withdrawn ${HEAD}`,
    });
    pull.updated_at = later(26);
    queuePass(later(30));
    expect(posted()).toEqual([
      '@mergifyio queue',
      '@mergifyio dequeue',
      '@mergifyio queue',
      '@mergifyio dequeue',
    ]);
    expect(desk).toEqual([]);
  });

  test('a landing the pass did not admit is an incident for the lead, told once, reading merged_by from the pull endpoint', () => {
    // Closed list omits merged_by, as GitHub REST does; single PR read has it.
    world.landed.add(77);
    world.mergedPulls[77] = {
      body: '',
      sha: MERGE_SHA,
      head: OLD,
      mergedBy: REVIEWER,
    };
    world.closed = [
      {
        number: 77,
        merged_at: later(-5),
        merge_commit_sha: MERGE_SHA,
        head: { sha: OLD },
      },
      // Before the queue was switched on (10:00Z): the merge job's own.
      {
        number: 76,
        merged_at: '2026-12-10T09:00:00Z',
        merged_by: { login: REVIEWER },
        head: { sha: OLD },
      },
    ];
    queuePass();
    queuePass(later(6));
    expect(desk).toEqual([
      `INCIDENT https://github.com/${FACTORY_REPO}/pull/77 landed on main as ${MERGE_SHA}, merged by ${REVIEWER}, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
    ]);
  });

  test('a Mergify landing not seen in state.queue still closes its Fixes issues, with the switch off or on', () => {
    // Switch off (e.g. lead queued PR by hand before rollout): closes Fixes, no bypass incident.
    delete world.variables;
    world.landed.add(78);
    world.mergedPulls[78] = {
      body: `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3557`,
      sha: MERGE_SHA,
      head: HEAD,
      mergedBy: QUEUE.bot,
    };
    world.closed = [
      {
        number: 78,
        merged_at: later(-5),
        merge_commit_sha: MERGE_SHA,
        head: { sha: HEAD },
      },
    ];
    expect(queuePass()).toMatchObject({ failed: false });
    expect(world.issues).toEqual({ 3557: 'closed' });
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: `https://github.com/${FACTORY_REPO}/pull/78 landed as ${MERGE_SHA}. If main goes red from it, revert within 15 minutes.`,
      },
    ]);
    expect(desk).toEqual([]);

    // Switch on (e.g. merged in-place before a pass saw it open): closes Fixes and reports bypass.
    world.variables = { FACTORY_MERGE_QUEUE: 'mergify' };
    world.landed.add(79);
    world.mergedPulls[79] = {
      body: `<!-- factory-owner: ${OWNER} -->\n\nFixes: ${REPO_NAME}#3558`,
      sha: MERGE_SHA,
      head: OLD,
      mergedBy: QUEUE.bot,
    };
    world.closed.push({
      number: 79,
      merged_at: later(5),
      merge_commit_sha: MERGE_SHA,
      head: { sha: OLD },
    });
    expect(queuePass(later(6))).toMatchObject({ failed: false });
    expect(world.issues).toEqual({ 3557: 'closed', 3558: 'closed' });
    expect(desk).toEqual([
      `INCIDENT https://github.com/${FACTORY_REPO}/pull/79 landed on main as ${MERGE_SHA}, merged by ${QUEUE.bot}, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
    ]);
  });

  describe('the review-gates check (issue 5)', () => {
    const GATE = {
      name: 'Review gates',
      app: { id: 4242, slug: 'example-review-gates' },
      workflow: 'review-gates.yml',
      environment: 'review-gates',
    };
    const gated: Project = { ...project, gateCheck: GATE };
    const gatePass = (now = NOW, on: Project = gated) =>
      factoryMerge({
        paths,
        run,
        write: true,
        project: on,
        factoryRepo: FACTORY_REPO,
        scratch: join(paths.root, 'scratch'),
        contractTargets: () => CONTRACT_TARGETS,
        notify: (owner, message) => {
          world.notices.push({ owner, message });
          return true;
        },
        notifyDesk: (message) => {
          desk.push(message);
          return true;
        },
        now: new Date(now),
        wait: (ms) => world.waits.push(ms),
      });
    const gateRun = (
      head: string,
      conclusion = 'success',
      id = 7,
      app = GATE.app,
    ): CheckRun => ({
      id,
      name: GATE.name,
      head_sha: head,
      status: 'completed',
      conclusion,
      app: { ...app },
    });
    const dispatches = () =>
      (world.dispatched ?? []).map((args) =>
        args.filter((arg) => arg.startsWith('inputs[pr]=')).join(),
      );
    beforeEach(() => {
      world.environment = {
        can_admins_bypass: false,
        deployment_branch_policy: {
          protected_branches: false,
          custom_branch_policies: true,
        },
      };
      world.branchPolicies = [{ name: FACTORY.base, type: 'branch' }];
      world.rulesets = [{ id: 1, target: 'branch', enforcement: 'active' }];
      world.rulesetDetails = {
        1: {
          bypass_actors: [],
          conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } },
          rules: [
            { type: 'deletion' },
            { type: 'pull_request' },
            {
              type: 'required_status_checks',
              parameters: {
                required_status_checks: [
                  { context: CI_CHECK, integration_id: ACTIONS_APP.id },
                ],
              },
            },
          ],
        },
      };
    });

    test("queues a head only once the app's check passed on it", () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      gatePass();
      expect(posted()).toEqual(['@mergifyio queue']);
      expect(world.dispatched).toBeUndefined();
    });

    test('a missing or failing check keeps it out and asks the publisher once per head every 15 minutes', () => {
      ready(80);
      const { lines } = gatePass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        `#80 at ${HEAD.slice(0, 8)}: not queued, Review gates has not run on ${HEAD.slice(0, 8)}; asked review-gates.yml to judge it`,
      );
      expect(world.dispatched).toEqual([
        [
          'api',
          '--method',
          'POST',
          `repos/${FACTORY_REPO}/actions/workflows/review-gates.yml/dispatches`,
          '-f',
          `ref=${FACTORY.base}`,
          '-f',
          'inputs[pr]=80',
        ],
      ]);
      world.runs[HEAD]!.push(gateRun(HEAD, 'failure'));
      const again = gatePass(later(6));
      expect(again.lines.join('\n')).toContain(
        'not queued, Review gates is failure on',
      );
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      gatePass(later(16));
      expect(dispatches()).toEqual(['inputs[pr]=80', 'inputs[pr]=80']);
      expect(posted()).toEqual([]);
      // The publisher's newer run decides.
      world.runs[HEAD]!.push(gateRun(HEAD, 'success', 8));
      gatePass(later(22));
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test('a refused head whose check still passed asks the publisher again, once per head every 15 minutes', () => {
      const pull = ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      // The withdrawal's run published nothing, so the success stands.
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: `g6-changes ${HEAD}`,
      });
      const { lines } = gatePass();
      expect(posted()).toEqual([]);
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      expect(lines.join('\n')).toContain(
        `#80: Review gates passed on ${HEAD.slice(0, 8)}, which is refused: asked review-gates.yml to judge it again`,
      );
      pull.updated_at = later(5);
      gatePass(later(6));
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      pull.updated_at = later(15);
      gatePass(later(16));
      expect(dispatches()).toEqual(['inputs[pr]=80', 'inputs[pr]=80']);
      // Once the publisher's run says failure, nothing more is asked.
      world.runs[HEAD]!.push(gateRun(HEAD, 'failure', 8));
      pull.updated_at = later(31);
      gatePass(later(32));
      expect(dispatches()).toEqual(['inputs[pr]=80', 'inputs[pr]=80']);
      expect(posted()).toEqual([]);
    });

    test('a pending fold-in with a passing check asks the publisher again', () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: `${g6(HEAD)}\n\n**APPROVE**\n\n## Findings\n\n1. [new] [fold-in] scripts/factory/x.ts:12 rename the helper\n`,
      });
      const { lines } = gatePass();
      expect(lines.join('\n')).toContain(
        `#80 at ${HEAD.slice(0, 8)}: not merged, approved, fold-ins pending: 1 from G6`,
      );
      expect(posted()).toEqual([]);
      expect(dispatches()).toEqual(['inputs[pr]=80']);
    });

    test('a check of the same name from GitHub Actions or another app does not count', () => {
      ready(80);
      world.runs[HEAD]!.push(
        gateRun(HEAD, 'success', 9, { ...ACTIONS_APP }),
        gateRun(HEAD, 'success', 10, { id: 77, slug: 'another-app' }),
      );
      gatePass();
      expect(posted()).toEqual([]);
    });

    test('a guard setting changed queues nothing and tells the desk once, until it is put back', () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      world.environment = {
        ...(world.environment as object),
        can_admins_bypass: true,
      };
      const { lines } = gatePass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        'administrators may bypass the review-gates environment: nothing is queued this pass',
      );
      expect(desk).toHaveLength(1);
      expect(desk[0]).toMatch(
        /^INCIDENT .+: administrators may bypass the review-gates environment, so a branch's workflow could reach the review-gates app's key\. .+rotate the app's key/,
      );
      gatePass(later(6));
      expect(desk).toHaveLength(1);
      world.environment = {
        ...(world.environment as object),
        can_admins_bypass: false,
      };
      gatePass(later(12));
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test.each<[string, () => void, string]>([
      [
        'branches beyond the base',
        () => {
          world.branchPolicies!.push({ name: 'release/*', type: 'branch' });
        },
        "the review-gates environment's branches are not exactly",
      ],
      [
        'a tag policy in place of the base',
        () => {
          world.branchPolicies = [{ name: FACTORY.base, type: 'tag' }];
        },
        "the review-gates environment's branches are not exactly",
      ],
      [
        'protected branches in place of chosen ones',
        () => {
          world.environment = {
            can_admins_bypass: false,
            deployment_branch_policy: {
              protected_branches: true,
              custom_branch_policies: false,
            },
          };
        },
        'is not limited to chosen branches',
      ],
      [
        'no environment policy at all',
        () => {
          world.environment = {
            can_admins_bypass: false,
            deployment_branch_policy: null,
          };
        },
        'is not limited to chosen branches',
      ],
      [
        'a bypass actor on the ruleset',
        () => {
          (
            world.rulesetDetails![1] as { bypass_actors: unknown[] }
          ).bypass_actors = [
            {
              actor_id: 5,
              actor_type: 'RepositoryRole',
              bypass_mode: 'always',
            },
          ];
        },
        'no active ruleset on',
      ],
      [
        'the ruleset switched to evaluate',
        () => {
          world.rulesets = [
            { id: 1, target: 'branch', enforcement: 'evaluate' },
          ];
        },
        'no active ruleset on',
      ],
      [
        "the ruleset's required check dropped",
        () => {
          (world.rulesetDetails![1] as { rules: unknown[] }).rules = [
            { type: 'pull_request' },
          ];
        },
        'no active ruleset on',
      ],
      ...[
        '~DEFAULT_BRANCH',
        '~ALL',
        `refs/heads/${FACTORY.base}`,
        // GitHub takes fnmatch patterns in `exclude`, which may match the base.
        'refs/heads/*',
        'refs/heads/**',
        `refs/heads/${FACTORY.base.slice(0, 2)}*`,
      ].map(
        (excluded) =>
          [
            `the base excluded as ${excluded}`,
            () => {
              (
                world.rulesetDetails![1] as {
                  conditions: { ref_name: { exclude?: string[] } };
                }
              ).conditions.ref_name.exclude = [excluded];
            },
            'no active ruleset on',
          ] as [string, () => void, string],
      ),
      [
        "the ruleset's pull-request rule dropped",
        () => {
          const detail = world.rulesetDetails![1] as {
            rules: { type: string }[];
          };
          detail.rules = detail.rules.filter(
            ({ type }) => type !== 'pull_request',
          );
        },
        'no active ruleset on',
      ],
    ])('refuses %s', (_name, change, reason) => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      change();
      const { lines } = gatePass();
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(reason);
      expect(desk).toHaveLength(1);
    });

    test("a ruleset that excludes only another branch's plain ref still guards the base", () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      (
        world.rulesetDetails![1] as {
          conditions: { ref_name: { exclude?: string[] } };
        }
      ).conditions.ref_name.exclude = ['refs/heads/release'];
      gatePass();
      expect(posted()).toEqual(['@mergifyio queue']);
      expect(desk).toEqual([]);
    });

    test('a refused head with a passing check is not asked again while the guard reports a problem', () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      world.comments[80]!.push({
        user: { login: REVIEWER },
        body: `g6-changes ${HEAD}`,
      });
      world.environment = {
        ...(world.environment as object),
        can_admins_bypass: true,
      };
      gatePass();
      expect(posted()).toEqual([]);
      expect(world.dispatched).toBeUndefined();
    });

    test('a fork refused on the fork rules with a passing check asks the publisher again', () => {
      const pull = ready(80);
      pull.head = {
        ...pull.head!,
        repo: { full_name: 'someone/crewmill-fork' },
      };
      pull.base = { ...pull.base!, repo: { private: false } };
      pull.body = 'A change.';
      pull.title = 'Fixes #12';
      world.runs[HEAD]!.push(gateRun(HEAD));
      const { lines } = gatePass(NOW, { ...gated, forks: true });
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        'not merged, its title names an issue or pull request',
      );
      expect(dispatches()).toEqual(['inputs[pr]=80']);
    });

    test('an unreadable guard queues nothing that pass, with no incident', () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      world.failing = (path) => path.startsWith('rulesets');
      const { lines, failed } = gatePass();
      expect(failed).toBe(true);
      expect(posted()).toEqual([]);
      expect(lines.join('\n')).toContain(
        'the review-gates settings could not be read',
      );
      expect(desk).toEqual([]);
    });

    test('a freeze asks the publisher again for every passing check, once per freeze', () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      ready(81, OLD);
      world.runs[OLD]!.push(gateRun(OLD, 'failure'));
      gatePass();
      expect(world.dispatched).toEqual([
        [
          'api',
          '--method',
          'POST',
          `repos/${FACTORY_REPO}/actions/workflows/review-gates.yml/dispatches`,
          '-f',
          `ref=${FACTORY.base}`,
          '-f',
          'inputs[pr]=81',
        ],
      ]);
      world.dispatched = [];
      world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: incident';
      const { lines } = gatePass(later(6));
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      expect(lines.join('\n')).toContain(
        '#80: asked review-gates.yml to judge it again, the queue is frozen',
      );
      gatePass(later(12));
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      delete world.variables!.FACTORY_MERGE_QUEUE_FREEZE;
      gatePass(later(18));
      world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: again';
      world.dispatched = [];
      gatePass(later(24));
      expect(dispatches()).toEqual(['inputs[pr]=80']);
    });

    test("a freeze's end asks again at once for each check its refresh turned to failing, and keeps every other head's 15 minutes", () => {
      // #81's check already fails, and the job asked again for it before the
      // freeze: an ordinary dispatch, whose 15 minutes the freeze keeps.
      ready(81, OLD);
      world.runs[OLD]!.push(gateRun(OLD, 'failure'));
      gatePass(later(-6));
      expect(dispatches()).toEqual(['inputs[pr]=81']);
      world.dispatched = [];
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: rehearsal';
      gatePass();
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      // The refreshed check now fails, as the frozen judgement said.
      world.runs[HEAD]!.push(gateRun(HEAD, 'failure', 8));
      delete world.variables!.FACTORY_MERGE_QUEUE_FREEZE;
      const { lines } = gatePass(later(6));
      expect(posted()).toEqual([]);
      expect(dispatches()).toEqual(['inputs[pr]=80', 'inputs[pr]=80']);
      expect(lines.join('\n')).toMatch(
        /#80 at \w+: not queued, Review gates is failure on \w+; asked review-gates\.yml to judge it/,
      );
      // #81's budget from before the freeze ran out at 9 minutes; #80's
      // dispatch at the freeze's end keeps its own 15 minutes.
      gatePass(later(12));
      expect(dispatches()).toEqual([
        'inputs[pr]=80',
        'inputs[pr]=80',
        'inputs[pr]=81',
      ]);
      gatePass(later(24));
      expect(dispatches()).toEqual([
        'inputs[pr]=80',
        'inputs[pr]=80',
        'inputs[pr]=81',
        'inputs[pr]=80',
      ]);
      // The check passes again, and the head is queued.
      world.runs[HEAD]!.push(gateRun(HEAD, 'success', 9));
      gatePass(later(30));
      expect(posted()).toEqual(['@mergifyio queue']);
    });

    test("a refresh that fails for one pull request still leaves the others no pacing at the freeze's end", () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      ready(81, OLD);
      world.runs[OLD]!.push(gateRun(OLD));
      world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: rehearsal';
      // #81's check cannot be read, so the refresh is not complete.
      world.failing = (path) => path.startsWith(`commits/${OLD}/check-runs`);
      expect(gatePass().failed).toBe(true);
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      world.failing = undefined;
      world.runs[HEAD]!.push(gateRun(HEAD, 'failure', 8));
      delete world.variables!.FACTORY_MERGE_QUEUE_FREEZE;
      gatePass(later(6));
      expect(dispatches()).toEqual(['inputs[pr]=80', 'inputs[pr]=80']);
    });

    test('a refresh GitHub refuses is tried again on the next pass', () => {
      ready(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: incident';
      world.dispatchFails = true;
      expect(gatePass().failed).toBe(true);
      world.dispatchFails = false;
      gatePass(later(6));
      expect(dispatches()).toEqual(['inputs[pr]=80', 'inputs[pr]=80']);
      gatePass(later(12));
      expect(dispatches()).toHaveLength(2);
    });

    test('with the queue off it merges by its own rules, refreshing passing checks once', () => {
      delete world.variables;
      mergeable(80);
      world.runs[HEAD]!.push(gateRun(HEAD));
      expect(gatePass()).toMatchObject({ merged: 80 });
      expect(dispatches()).toEqual(['inputs[pr]=80']);
      // No guard read while the queue is off.
      expect(
        world.calls.filter((call) =>
          call.some((arg) => /environments|rulesets/.test(arg)),
        ),
      ).toEqual([]);
    });
  });

  test('a freeze admits nothing and holds what is queued; its end lifts only its own holds', () => {
    const queued = ready(80);
    queuePass();
    labelQueued(queued, later(1));
    queuePass(later(3));
    const leads = ready(81, OLD);
    leads.labels = [{ name: 'queued' }, { name: 'hold' }];
    ready(82, sha('d'));
    world.runs[sha('d')] = [green(sha('d'))];
    world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: flaky main';
    const { lines } = queuePass(later(6));
    expect(posted()).toEqual(['@mergifyio queue']);
    expect(lines.join('\n')).toContain(
      '#82 at dddddddd: not queued, the merge queue is frozen',
    );
    expect(queued.labels!.map(({ name }) => name)).toEqual(['queued', 'hold']);

    // Mergify takes the held ones out.
    queued.labels = [{ name: 'hold' }, { name: 'dequeued' }];
    leads.labels = [{ name: 'hold' }, { name: 'dequeued' }];
    botSays(
      80,
      status('dequeued', 'Queue conditions no longer match', later(8)),
    );
    // Lifted before any pass saw the dequeue.
    delete world.variables!.FACTORY_MERGE_QUEUE_FREEZE;
    queuePass(later(12));
    expect(queued.labels.map(({ name }) => name)).toEqual(['dequeued']);
    expect(leads.labels.map(({ name }) => name)).toEqual(['hold', 'dequeued']);
    // Both approved heads go back in; the lead's hold stays.
    expect(world.posted).toEqual([
      { number: 80, body: '@mergifyio queue' },
      { number: 80, body: '@mergifyio queue' },
      { number: 82, body: '@mergifyio queue' },
    ]);
    // A freeze's own dequeue is nobody's failure.
    expect(desk).toEqual([]);
    expect(
      world.notices.filter(({ message }) =>
        message.includes('left the merge queue'),
      ),
    ).toEqual([]);
  });

  test('a freeze it cannot read admits nothing, does not hold already-queued pull requests, and still audits queued entries', () => {
    const queued = ready(80);
    queued.labels = [{ name: 'queued' }];
    ready(81, OLD);
    const forged = ready(82, sha('d'));
    world.comments[82] = [];
    world.runs[sha('d')] = [green(sha('d'))];
    forged.labels = [{ name: 'queued' }];
    world.failing = (path) =>
      path === 'actions/variables/FACTORY_MERGE_QUEUE_FREEZE';
    const { failed } = queuePass();
    expect(failed).toBe(true);
    expect(world.posted).toEqual([{ number: 82, body: '@mergifyio dequeue' }]);
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT .*pull\/82 at dddddddd was in the merge queue without the factory's admission/,
      ),
    ]);
    expect(merges()).toEqual([]);
    expect(queued.labels.map(({ name }) => name)).toEqual(['queued']);
  });

  test('a verdict withdrawn while ownerless does not suppress a later withdrawal notice after re-admission with a live owner', () => {
    const pull = ready(80);
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    world.notifyResult = 'absent';
    world.comments[80]!.push({
      user: { login: REVIEWER },
      body: `g6-withdrawn ${HEAD}`,
    });
    pull.updated_at = later(10);
    queuePass(later(12));
    expect(desk).toEqual([
      expect.stringMatching(
        /^INCIDENT No live PR owner: .*was taken out of the merge queue/,
      ),
    ]);

    // Owner returns, G6 re-approves, head is re-admitted, then G6 withdraws again.
    world.notifyResult = true;
    world.notices = [];
    pull.labels = [{ name: 'dequeued' }];
    world.comments[80]!.push({ user: { login: REVIEWER }, body: g6(HEAD) });
    pull.updated_at = later(16);
    queuePass(later(18));
    labelQueued(pull, later(19));
    world.comments[80]!.push({
      user: { login: REVIEWER },
      body: `g6-withdrawn ${HEAD}`,
    });
    pull.updated_at = later(22);
    queuePass(later(24));
    expect(world.notices.at(-1)).toEqual({
      owner: OWNER,
      message: expect.stringContaining(
        "was taken out of the merge queue: G6's latest verdict",
      ),
    });
  });

  test('a withdrawn ownerless PR retries recovery after Mergify removes its queued label', () => {
    const pull = ready(80);
    queuePass();
    labelQueued(pull, later(1));
    queuePass(later(6));
    world.notifyResult = 'absent';
    world.comments[80]!.push({
      user: { login: REVIEWER },
      body: `g6-withdrawn ${HEAD}`,
    });
    pull.updated_at = later(10);
    const targets: RecoveryTarget[] = [];
    const recover: RecoverPull = (target) => {
      targets.push(target);
      return !pull.labels?.some(({ name }) => name === 'queued');
    };
    expect(queuePass(later(12), true, recover).failed).toBe(false);
    expect(desk).toEqual([]);
    pull.labels = [{ name: 'dequeued' }];
    expect(queuePass(later(18), true, recover).failed).toBe(false);
    expect(targets).toEqual([
      {
        repo: FACTORY.repo,
        number: 80,
        head: HEAD,
        notice: { kind: 'dequeue' },
        factoryAdmission: true,
      },
      {
        repo: FACTORY.repo,
        number: 80,
        head: HEAD,
        notice: { kind: 'dequeue' },
        factoryAdmission: true,
      },
    ]);
    expect(desk).toEqual([]);
  });

  test('rolling back the queue switch after a freeze lifts the job holds', () => {
    const queued = ready(80);
    queuePass();
    labelQueued(queued, later(1));
    queuePass(later(3));
    world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: incident';
    queuePass(later(6));
    expect(queued.labels!.map(({ name }) => name)).toEqual(['queued', 'hold']);
    queued.labels = [{ name: 'hold' }];
    // Roll back: both variables unset, PR is now up to date with main.
    delete world.variables;
    world.compares[HEAD] = {
      ...(world.compares[HEAD] as Comparison),
      status: 'ahead',
      behind_by: 0,
    };
    expect(queuePass(later(12))).toMatchObject({ merged: 80, failed: false });
    expect(queued.labels).toEqual([]);
  });

  test('rolling back the queue switch while the freeze variable is unreadable keeps the job holds until readable', () => {
    const queued = ready(80);
    queuePass();
    labelQueued(queued, later(1));
    queuePass(later(3));
    world.variables!.FACTORY_MERGE_QUEUE_FREEZE = 'lead: incident';
    queuePass(later(6));
    expect(queued.labels!.map(({ name }) => name)).toEqual(['queued', 'hold']);
    queued.labels = [{ name: 'hold' }];
    delete world.variables;
    world.compares[HEAD] = {
      ...(world.compares[HEAD] as Comparison),
      status: 'ahead',
      behind_by: 0,
    };
    world.failing = (path) =>
      path === 'actions/variables/FACTORY_MERGE_QUEUE_FREEZE';
    const blocked = queuePass(later(12));
    expect(blocked.failed).toBe(true);
    expect(blocked.merged).toBeNull();
    expect(queued.labels).toEqual([{ name: 'hold' }]);

    delete world.failing;
    expect(queuePass(later(18))).toMatchObject({ merged: 80, failed: false });
    expect(queued.labels).toEqual([]);
  });
});

describe('per-path review policy (issue 413)', () => {
  const freezePolicy = compiledReviewPolicy({
    g6Approval: 'g6-approved',
    roles: {
      g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
      g6: {
        label: 'security',
        header: 'g6-{verdict} {head}',
        verdicts: {
          APPROVE: 'approved',
          CHANGES: 'changes',
          WITHDRAWN: 'withdrawn',
        },
      },
    },
    exempt: [],
    scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
    policy: {
      maxRounds: 2,
      default: ['g6'],
      classes: [
        {
          name: 'settings',
          paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
          gates: [],
        },
        {
          name: 'docs',
          paths: [
            { source: '^docs/', flags: '' },
            { source: '\\.md$', flags: '' },
          ],
          gates: [],
        },
        {
          name: 'code',
          paths: [{ source: '^scripts/', flags: '' }],
          gates: ['g6'],
        },
      ],
    },
  });

  const policyProject: Project = {
    ...FACTORY,
    reviewers: [
      {
        ...G5!,
        needed: freezePolicy.gateNeeded('g5'),
        inDefault: freezePolicy.gateInDefault('g5'),
      },
      {
        ...G6!,
        needed: freezePolicy.gateNeeded('g6'),
        inDefault: freezePolicy.gateInDefault('g6'),
      },
    ],
    mergeQueue: {
      bot: 'mergify[bot]',
      branchPrefix: 'mergify/merge-queue/',
      variable: 'FACTORY_MERGE_QUEUE',
      value: 'mergify',
    },
  };

  function setupPolicy(
    files: string[],
    comments: { user: { login: string }; body: string }[] = [],
    queueOn = false,
  ) {
    paths = factoryPaths({ FACTORY_HOME: testTempDir('policy-merge-') });
    mkdirSync(paths.root, { recursive: true });
    switchOn();
    world = {
      pulls: [
        {
          number: 80,
          state: 'open',
          draft: false,
          updated_at: '2026-12-10T11:00:00Z',
          labels: [],
          base: { ref: 'main' },
          head: { sha: HEAD, repo: { full_name: FACTORY_REPO } },
          mergeable: true,
        },
      ],
      comments: { 80: comments },
      runs: { [HEAD]: [green(HEAD)] },
      compares: { [HEAD]: ahead(files.map((name) => file(name))) },
      remaining: 4000,
      calls: [],
      notices: [],
      waits: [],
      issues: {},
      landed: new Set(),
      mergedPulls: {},
      issueNotes: {},
      ...(queueOn ? { variables: { FACTORY_MERGE_QUEUE: 'mergify' } } : {}),
    };
    return { world, runPass: () => pass({ project: policyProject }) };
  }

  test.each([
    ['session limit', ordinary, true],
    [
      'session limit plus review change',
      ordinary.replace('gates: [g6]', 'gates: []'),
      false,
    ],
  ] as const)(
    'the merge job judges %s against both settings blobs',
    (_, edited, lands) => {
      setupPolicy(['.factory/project.yml']);
      world.compares[HEAD] = settingsChange;
      world.settingsObjects = settingsObjects(committedProject, edited);
      const result = pass({ project: controlsProject });
      expect(result.failed).toBe(false);
      expect(result.merged).toBe(lands ? 80 : null);
      if (!lands)
        expect(result.lines.join('\n')).toContain('G6 has not approved');
    },
  );

  test('a fork cannot claim the session limit exemption in the merge job', () => {
    setupPolicy(['.factory/project.yml'], [], true);
    world.pulls[0]!.head!.repo = { full_name: 'somebody/fork' };
    world.pulls[0]!.base = { ref: FACTORY.base, repo: { private: false } };
    world.compares[HEAD] = settingsChange;
    world.settingsObjects = settingsObjects(committedProject, ordinary);
    const result = pass({
      project: {
        ...controlsProject,
        forks: true,
        mergeQueue: policyProject.mergeQueue,
        landingQueue: undefined,
      },
    });
    expect(result.merged).toBeNull();
    expect(result.lines.join('\n')).toContain('G6 has not approved');
    expect(world.posted ?? []).toEqual([]);
  });

  test('docs-only PR lands on green CI alone through direct merge and Mergify admission', () => {
    const direct = setupPolicy(['docs/notes/messaging.md', 'README.md']);
    const merged = direct.runPass();
    expect(merged).toMatchObject({ merged: 80, failed: false });
    expect(merged.lines[0]).toContain(
      `#80 at aaaaaaaa: merged (no review required, ${CI_CHECK} green, contains main)`,
    );

    const queued = setupPolicy(['docs/notes/messaging.md'], [], true);
    const admitted = queued.runPass();
    expect(admitted.failed).toBe(false);
    expect(queued.world.posted).toEqual([
      { number: 80, body: '@mergifyio queue' },
    ]);
    expect(admitted.lines[0]).toContain(
      `#80 at aaaaaaaa: queued (no review required, ${CI_CHECK} green)`,
    );
  });

  test('settings-only PR lands on green CI alone through direct merge and Mergify admission', () => {
    const direct = setupPolicy(['.factory/project.yml']);
    const merged = direct.runPass();
    expect(merged).toMatchObject({ merged: 80, failed: false });
    expect(merged.lines[0]).toContain('no review required');

    const queued = setupPolicy(['.factory/project.yml'], [], true);
    const admitted = queued.runPass();
    expect(admitted.failed).toBe(false);
    expect(queued.world.posted).toEqual([
      { number: 80, body: '@mergifyio queue' },
    ]);
  });

  test('code PR requires G6, refuses without G6 even with G5, and lands on G6 alone without G5', () => {
    const withoutG6 = setupPolicy(
      ['scripts/factory/factory-merge.ts'],
      [{ user: { login: REVIEWER }, body: g5(80, HEAD) }],
    );
    const refused = withoutG6.runPass();
    expect(refused.merged).toBeNull();
    expect(refused.lines[0]).toContain('G6 has not approved aaaaaaaa');
    expect(refused.lines[0]).not.toContain('G5');

    const withG6Only = setupPolicy(
      ['scripts/factory/factory-merge.ts'],
      [{ user: { login: REVIEWER }, body: g6(HEAD) }],
    );
    const merged = withG6Only.runPass();
    expect(merged).toMatchObject({ merged: 80, failed: false });
    expect(merged.lines[0]).toContain(
      `#80 at aaaaaaaa: merged (G6 approved, ${CI_CHECK} green, contains main)`,
    );

    const queuedWithG6 = setupPolicy(
      ['README.md', 'scripts/factory/factory-merge.ts'],
      [{ user: { login: REVIEWER }, body: g6(HEAD) }],
      true,
    );
    const admitted = queuedWithG6.runPass();
    expect(admitted.failed).toBe(false);
    expect(queuedWithG6.world.posted).toEqual([
      { number: 80, body: '@mergifyio queue' },
    ]);
  });

  test('floor paths (AGENTS.md, CLAUDE.md, ..) and incomplete file lists require default (G6) and never G5', () => {
    for (const floorPath of [
      'AGENTS.md',
      'CLAUDE.md',
      'docs/../scripts/factory/update.sh',
    ]) {
      const blocked = setupPolicy([floorPath]);
      const refused = blocked.runPass();
      expect(refused.merged, floorPath).toBeNull();
      expect(refused.lines[0], floorPath).toContain(
        'G6 has not approved aaaaaaaa',
      );
      expect(refused.lines[0], floorPath).not.toContain('G5');

      const approved = setupPolicy(
        [floorPath],
        [{ user: { login: REVIEWER }, body: g6(HEAD) }],
      );
      expect(approved.runPass().merged, floorPath).toBe(80);
    }

    const huge = Array.from({ length: 300 }, (_, i) => `docs/file-${i}.md`);
    const blockedHuge = setupPolicy(huge);
    const refusedHuge = blockedHuge.runPass();
    expect(refusedHuge.merged).toBeNull();
    expect(refusedHuge.lines[0]).toContain(
      'G6 has not approved aaaaaaaa (the list of files may be incomplete)',
    );
    expect(refusedHuge.lines[0]).not.toContain('G5');

    const approvedHuge = setupPolicy(huge, [
      { user: { login: REVIEWER }, body: g6(HEAD) },
    ]);
    expect(approvedHuge.runPass().merged).toBe(80);
  });

  test('reviewHeads refresh respects the active review policy for code and empty-gate PRs', () => {
    // 1. Code PR with reviewHeads[80] === HEAD waits only for fresh G6 and
    // enqueues only G6 (never G5), then merges once G6 approves.
    const code = setupPolicy(['scripts/factory/factory-merge.ts']);
    writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({
        said: {},
        reviews: {},
        followups: {},
        told: {},
        refusals: {},
        pending: {},
        reviewHeads: { [FACTORY_REPO]: { 80: HEAD } },
      }),
    );
    const waiting = code.runPass();
    expect(waiting.merged).toBeNull();
    expect(waiting.lines[0]).toContain('waiting for fresh G6 approval');
    expect(waiting.lines[0]).not.toContain('G5');
    expect(readReviews(paths).map(({ reviewer }) => reviewer)).toEqual(['g6']);

    world.comments[80]!.push({ user: { login: REVIEWER }, body: g6(HEAD) });
    const mergedCode = pass({
      now: '2026-12-10T12:06:00Z',
      project: policyProject,
    });
    expect(mergedCode).toMatchObject({ merged: 80, failed: false });
    expect(mergedCode.lines[0]).toContain('G6 approved');

    // 2. Docs-only PR with reviewHeads[80] === HEAD needs no gate, clears
    // reviewHeads, queues no review, and lands on green CI alone (and is not
    // unadmitted under the merge queue).
    const docs = setupPolicy(['docs/notes/messaging.md'], [], true);
    writeFileSync(join(paths.root, REVIEW_ROLLOUT), '');
    writeFileSync(
      join(paths.root, 'factory-merge.json'),
      JSON.stringify({
        said: {},
        reviews: {},
        followups: {},
        told: {},
        refusals: {},
        pending: {},
        reviewHeads: { [FACTORY_REPO]: { 80: HEAD } },
      }),
    );
    const queuedDocs = docs.runPass();
    expect(queuedDocs.failed).toBe(false);
    expect(docs.world.posted).toEqual([
      { number: 80, body: '@mergifyio queue' },
    ]);
    expect(readReviews(paths)).toEqual([]);
    const saved = JSON.parse(
      readFileSync(join(paths.root, 'factory-merge.json'), 'utf8'),
    ) as { reviewHeads: Record<string, Record<string, string>> };
    expect(saved.reviewHeads[FACTORY_REPO]).toEqual({});
  });
});

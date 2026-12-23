// Issue 342: the builders of an installation's projects share role names, and
// the factory repository holds every project's factory pull requests. A role
// line or a branch names a builder of this project only on a pull request that
// is this project's.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { unownedPulls } from '../factory-merge.ts';
import { revertOwner } from '../main-revert.ts';
import {
  landingOwner,
  sessionOwner,
  tellPullOwner,
} from '../mergify-landed.ts';
import { checkOwner } from '../pr-check-notices.ts';
import type { Roster } from '../product.ts';
import {
  FACTORY,
  namesTeam,
  namesThisProject,
  ownerMarker,
  PRODUCT,
  PROJECT,
  pullOfProject,
  sharedRepository,
  projectMarkerValue,
} from '../project.ts';
import type { Runner } from '../runner.ts';
import { ROLE_NAMES } from '../send.ts';

const theirs = 'b0000000-0000-4000-8000-000000000002';
const ours = 'a0000000-0000-4000-8000-000000000001';
const roster = { [ROLE_NAMES.platform!]: ours } as unknown as Roster;
/** Paseo listing both projects' live `platform` seats; sends are recorded. */
const paseo = () => {
  const sent: string[] = [];
  const run: Runner = (command, args) => {
    if (command === 'paseo' && args[0] === 'ls')
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            id: ours,
            status: 'idle',
            labels: { team: PROJECT.team, role: 'platform' },
          },
          {
            id: theirs,
            status: 'idle',
            labels: { team: 'blog', role: 'platform' },
          },
        ]),
        stderr: '',
      };
    if (command === 'paseo' && args[0] === 'send') {
      sent.push(args[1]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { run, sent };
};
const head = { ref: 'platform/issue-5098-spend' };
const markers = (project?: string) =>
  [
    `<!-- factory-owner: ${theirs} -->`,
    '<!-- factory-owner-role: platform -->',
    ...(project ? [`<!-- factory-owner-project: ${project} -->`] : []),
    '',
    'Refs: issue 5098',
  ].join('\n');

describe('pullOfProject', () => {
  test.each<[string, string | undefined, boolean, boolean]>([
    ['this project, own repository', 'shop', false, true],
    ['this project, factory repository', 'shop', true, true],
    ['another project, own repository', 'blog', false, false],
    ['another project, factory repository', 'blog', true, false],
    ['no project line, own repository', undefined, false, true],
    ['no project line, factory repository', undefined, true, false],
    // The opaque form a stamp now writes, and an open pull request's old
    // form, both name this project through and after the switch.
    ['this project, opaque form', projectMarkerValue('shop'), true, true],
    ['another project, opaque form', projectMarkerValue('blog'), true, false],
  ])('%s', (_name, project, shared, expected) => {
    expect(pullOfProject(markers(project), 'shop', shared)).toBe(expected);
  });
});

describe('the project marker value', () => {
  test('is a stable pseudonym that names no project, written for every stamp', () => {
    const value = projectMarkerValue('shop');
    expect(value).toMatch(/^p-[0-9a-f]{12}$/);
    expect(value).not.toContain('shop');
    expect(projectMarkerValue('shop')).toBe(value);
    expect(projectMarkerValue(value)).toBe(value);
    expect(projectMarkerValue('blog')).not.toBe(value);
    expect(ownerMarker('project', 'shop')).toBe(
      `<!-- factory-owner-project: ${value} -->`,
    );
  });

  test('reads the old form and the opaque one as the same team, and nothing else', () => {
    expect(namesTeam('shop', 'shop')).toBe(true);
    expect(namesTeam(projectMarkerValue('shop'), 'shop')).toBe(true);
    expect(namesTeam('blog', 'shop')).toBe(false);
    expect(namesTeam(projectMarkerValue('blog'), 'shop')).toBe(false);
    expect(namesTeam(undefined, 'shop')).toBe(false);
    expect(namesTeam(null, 'shop')).toBe(false);
  });
});

describe('the owner of a landing in a project repository', () => {
  test('the example project has its own repository', () => {
    expect(PRODUCT.repo).not.toBe(FACTORY.repo);
    expect(sharedRepository()).toBe(false);
  });

  test("another project's landing has no owner here, though both projects have its role", () => {
    const pull = { body: markers('blog'), head };
    expect(namesThisProject(pull.body)).toBe(false);
    expect(landingOwner(pull)).toBeNull();
    // The role the collector recorded for a session of this project still counts.
    expect(landingOwner(pull, 'platform')).toBe('platform');
  });

  test("this project's landing is its role's", () => {
    expect(landingOwner({ body: markers(PROJECT.team), head })).toBe(
      'platform',
    );
    expect(
      landingOwner({
        body: `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
        head,
      }),
    ).toBe('platform');
  });

  test('a body from before the project line names its role in an own repository', () => {
    expect(landingOwner({ body: markers(), head })).toBe('platform');
    expect(landingOwner({ body: '', head })).toBe('platform');
  });
});

describe('the owner session of a landing (sessionOwner)', () => {
  test('a role the collector read from a role line or branch never counts', () => {
    // As recorded for another project's pull request before issue 342.
    const stale = { role: null, fields: { owner_role: 'platform' } };
    expect(sessionOwner(stale, roster, { body: markers('blog') })).toBeNull();
    expect(
      landingOwner(
        { body: markers('blog'), head },
        sessionOwner(stale, roster, { body: markers('blog') }),
      ),
    ).toBeNull();
  });

  test("the collector's session role, else the roster role of the body's session", () => {
    expect(sessionOwner({ role: 'platform' }, null, { body: '' })).toBe(
      'platform',
    );
    const own = `<!-- factory-owner: ${ours} -->`;
    expect(sessionOwner(undefined, roster, { body: own })).toBe('platform');
    expect(sessionOwner(undefined, roster, { body: markers() })).toBeNull();
    expect(sessionOwner(undefined, null, { body: own })).toBeNull();
  });

  test("a fork has no owner session: not the collector's role, not its body's", () => {
    const own = `<!-- factory-owner: ${ours} -->`;
    const fork = {
      body: own,
      head: { ref: 'platform/x', repo: { full_name: 'someone/fork' } },
      base: { repo: { full_name: PRODUCT.repo } },
    };
    expect(sessionOwner({ role: 'platform' }, roster, fork)).toBeNull();
    // A read without its base is still checked against this project's repository.
    expect(
      sessionOwner({ role: 'platform' }, roster, { ...fork, base: undefined }),
    ).toBeNull();
    expect(sessionOwner(undefined, roster, fork)).toBeNull();
    // A fork GitHub no longer has is no branch of the repository either.
    expect(
      sessionOwner({ role: 'platform' }, roster, {
        ...fork,
        head: { ...fork.head, repo: null },
      }),
    ).toBeNull();
    // The same pull request from a branch of the repository is owned.
    expect(
      sessionOwner(undefined, roster, {
        ...fork,
        head: { ...fork.head, repo: { full_name: PRODUCT.repo } },
      }),
    ).toBe('platform');
  });
});

describe('the revert of a red landing (revertOwner)', () => {
  test("another project's landing tells nobody here and its revert names no owner", () => {
    expect(revertOwner({ body: markers('blog'), head }, null)).toEqual({
      tell: null,
      branch: 'platform',
      markers: [],
    });
  });

  test("this project's landing tells its builder, who owns the revert", () => {
    expect(revertOwner({ body: markers(PROJECT.team), head }, null)).toEqual({
      tell: 'platform',
      branch: 'platform',
      markers: [
        '<!-- factory-owner-role: platform -->',
        `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
      ],
    });
  });
});

describe("the revert of a fork's red landing (revertOwner)", () => {
  // As the merge job and main-revert read it (ownerReadable): its forged
  // owner lines and branch name are already gone.
  const fork = (repo: { full_name: string } | null) => ({
    body: 'A change.',
    head: { ref: '', repo },
  });
  const lead = {
    tell: 'lead',
    branch: 'lead',
    markers: [
      '<!-- factory-owner-role: lead -->',
      `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
    ],
  };

  test('the lead is told and owns the revert, whatever the factory recorded', () => {
    expect(revertOwner(fork({ full_name: 'someone/fork' }), null)).toEqual(
      lead,
    );
    expect(
      revertOwner(fork({ full_name: 'someone/fork' }), 'platform'),
    ).toEqual(lead);
    // A fork GitHub no longer has.
    expect(revertOwner(fork(null), null)).toEqual(lead);
  });

  test("the product's own branch is no fork", () => {
    expect(
      revertOwner(
        {
          body: markers(PROJECT.team),
          head: { ...head, repo: { full_name: PRODUCT.repo.toUpperCase() } },
        },
        null,
      ).tell,
    ).toBe('platform');
  });
});

describe('a workflow refresh notice (tellPullOwner)', () => {
  test("another project's pull request reaches no seat here, though both have its role", () => {
    const { run, sent } = paseo();
    expect(
      tellPullOwner(
        run,
        roster,
        { body: markers('blog'), head },
        'refreshed',
        'steer',
      ),
    ).toBe('absent');
    expect(sent).toEqual([]);
  });

  test("this project's pull request reaches its live seat", () => {
    const { run, sent } = paseo();
    const body = markers(PROJECT.team).replace(theirs, ours);
    expect(
      tellPullOwner(run, roster, { body, head }, 'refreshed', 'steer'),
    ).toBe(true);
    expect(sent).toEqual([ours]);
  });
});

test("another project's pull request is not listed as this project's unowned work", () => {
  const pull = (number: number, body: string) => ({
    number,
    body,
    head: { ref: 'platform/issue-5098', repo: { full_name: FACTORY.repo } },
  });
  expect(
    unownedPulls(FACTORY.repo, [
      pull(1, '<!-- factory-owner-project: blog -->'),
      pull(
        2,
        `<!-- factory-owner-project: ${projectMarkerValue(PROJECT.team)} -->`,
      ),
      pull(3, ''),
    ] as Parameters<typeof unownedPulls>[1]),
  ).toEqual({ 2: 'platform/issue-5098', 3: 'platform/issue-5098' });
});

test("a project's own repository still ties an unmarked branch to a sleeping builder", () => {
  const sleepers = new Map([[ours, { role: 'platform', issue: '5098' }]]);
  const branch = 'platform/issue-5098-spend';
  expect(checkOwner({ sleepers }, PRODUCT.repo, branch, { body: '' })).toBe(
    ours,
  );
  expect(
    checkOwner({ sleepers }, PRODUCT.repo, branch, {
      body: '<!-- factory-owner-project: blog -->',
    }),
  ).toBeNull();
});

test('in the factory repository only a body naming this project names its builders', () => {
  const home = testTempDir('owner-project-home-');
  const checkout = exampleProjectCheckout(
    join(testTempDir('owner-project-'), 'product'),
    (settings) => {
      const product = settings.product as { repo: string };
      const factory = settings.factory as { repo: string };
      product.repo = factory.repo;
    },
  );
  const script = `
    import { landingOwner, tellPullOwner } from './scripts/factory/mergify-landed.ts';
    import { revertOwner } from './scripts/factory/main-revert.ts';
    import { checkOwner } from './scripts/factory/pr-check-notices.ts';
    import { namesThisProject, PRODUCT, PROJECT, sharedRepository } from './scripts/factory/project.ts';
    import { ROLE_NAMES } from './scripts/factory/send.ts';
    const head = ${JSON.stringify(head)};
    const ours = ${JSON.stringify(ours)};
    const roster = { [ROLE_NAMES.platform]: ours };
    const sent = [];
    const run = (command, args) =>
      args[0] === 'ls'
        ? { code: 0, stderr: '', stdout: JSON.stringify([{ id: ours, status: 'idle', labels: { team: PROJECT.team, role: 'platform' } }]) }
        : (sent.push(args[1]), { code: 0, stdout: '', stderr: '' });
    const sleepers = new Map([[ours, { role: 'platform', issue: '5098' }]]);
    const bodies = ${JSON.stringify({ old: markers(), blog: markers('blog'), unmarked: '' })};
    bodies.own = bodies.blog.replace('project: blog', 'project: ' + PROJECT.team);
    console.log(JSON.stringify({
      shared: sharedRepository(),
      owners: Object.fromEntries(
        Object.entries(bodies).map(([name, body]) => [name, landingOwner({ body, head })]),
      ),
      recorded: landingOwner({ body: bodies.old, head }, 'platform'),
      names: namesThisProject(bodies.own),
      revert: revertOwner({ body: bodies.old, head }, null).markers,
      told: [
        tellPullOwner(run, roster, { body: bodies.old, head }, 'refreshed', 'steer'),
        tellPullOwner(run, roster, { body: bodies.old.replace(${JSON.stringify(theirs)}, ours), head }, 'refreshed', 'steer'),
      ],
      sent,
      sleeper: Object.fromEntries(
        Object.entries({
          unmarked: '',
          blog: '<!-- factory-owner-project: blog -->',
          own: '<!-- factory-owner-project: ' + PROJECT.team + ' -->',
        }).map(([name, body]) => [
          name,
          checkOwner({ sleepers }, PRODUCT.repo, 'platform/issue-5098-spend', {
            body,
          }),
        ]),
      ),
    }));
  `;
  const out = execFileSync(
    'node',
    ['--experimental-strip-types', '--input-type=module', '-e', script],
    {
      cwd: join(import.meta.dirname, '../../..'),
      env: {
        ...process.env,
        HOME: home,
        FACTORY_HOME: join(home, 'factory'),
        FACTORY_PRODUCT_DIR: checkout,
      },
      encoding: 'utf8',
    },
  );
  expect(JSON.parse(out)).toEqual({
    shared: true,
    owners: { old: null, blog: null, unmarked: null, own: 'platform' },
    // A session this project's roster had is still its owner.
    recorded: 'platform',
    names: true,
    revert: [],
    // An old body reaches only the live roster session it names.
    told: ['absent', true],
    sent: [ours],
    // An unmarked branch names a sleeping builder only on a body naming this project.
    sleeper: { unmarked: null, blog: null, own: ours },
  });
});

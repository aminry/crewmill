import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { capacityPath, factorySessions, refreshAccounts } from '../capacity.ts';
import { sharedRoot, type Paths } from '../log.ts';
import { tellLiveSession } from '../mergify-landed.ts';
import { PROJECT } from '../project.ts';
import { sessionSpec } from '../recycle.ts';
import { paseoRunArgs } from '../runtime/paseo.ts';
import { ROLE_LABEL } from '../send.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { standIn } from '../../testing/stand-in.ts';
import {
  defaultProjectYaml,
  projectFixture,
  seedRepository,
} from './project-fixture.ts';
import {
  installationProjectTeams,
  projectCommand,
  realProjectDeps,
  reviewedLimits,
  reviewedSeats,
  reviewedTeam,
  runForProjects,
  siblingBuilders,
  type ProjectDeps,
} from '../project-command.ts';
import type { SessionLimits } from '../cap-warnings.ts';
import { operationsPath } from '../project-operations.ts';
import { gitEnvironment, FACTORY_HOME } from '../project-bootstrap.ts';
import {
  originRepo,
  routeToProject,
  takeProjectFlag,
} from '../project-select.ts';
import {
  claimCollectStart,
  chooseProject,
  extendCollectStart,
  installationRoot,
  mutateRegistry,
  parseRegistry,
  projectEnv,
  readRegistry,
  registryPath,
  seatProject,
  type Registry,
} from '../projects.ts';

/** A session's `paseo run` arguments (a dry run's workspace allowed). */
const runArgs = (...args: Parameters<typeof sessionSpec>) =>
  paseoRunArgs(sessionSpec(...args), { preview: true });

const entry = (id: string, extra: object = {}) => ({
  id,
  repo: `acme/${id}`,
  home: `projects/${id}`,
  enabled: true,
  ...extra,
});
const registryOf = (...projects: object[]): Registry =>
  ({ version: 1, projects }) as Registry;
const text = (value: unknown) => JSON.stringify(value);

describe('the registry file', () => {
  const root = '/factory';
  const parse = (value: unknown) => parseRegistry(text(value), root);

  test('reads projects in priority order with their caps', () => {
    const registry = parse({
      version: 1,
      maxSessions: 6,
      projects: [entry('shop', { home: '.', maxSessions: 4 }), entry('blog')],
    });
    expect(registry.maxSessions).toBe(6);
    expect(registry.projects.map(({ id }) => id)).toEqual(['shop', 'blog']);
    expect(registry.projects[0]?.maxSessions).toBe(4);
  });

  test.each([
    ['not JSON', 'nope', /not valid JSON/],
    ['no projects', { version: 1, projects: [] }, /at least one/],
    ['another version', { version: 2, projects: [entry('a')] }, /version/],
    [
      'an unknown key',
      { version: 1, projects: [entry('a')], x: 1 },
      /unknown key: x/,
    ],
    [
      'an id that is not a slug',
      { version: 1, projects: [entry('A b')] },
      /id must be/,
    ],
    [
      'a repo that is not owner/name',
      { version: 1, projects: [entry('a', { repo: 'a' })] },
      /owner>\/<name/,
    ],
    [
      'a home that climbs out',
      { version: 1, projects: [entry('a', { home: '../x' })] },
      /may not contain/,
    ],
    [
      'a cap that is zero',
      { version: 1, projects: [entry('a', { maxSessions: 0 })] },
      /1 to 99/,
    ],
    [
      'an installation cap that is text',
      { version: 1, maxSessions: 'many', projects: [entry('a')] },
      /1 to 99/,
    ],
    [
      'enabled that is text',
      { version: 1, projects: [entry('a', { enabled: 'yes' })] },
      /enabled/,
    ],
    [
      'two projects with one id',
      {
        version: 1,
        projects: [entry('a'), entry('a', { repo: 'acme/b', home: 'b' })],
      },
      /share the id/,
    ],
    [
      'two projects with one repo in different case',
      { version: 1, projects: [entry('a'), entry('b', { repo: 'ACME/a' })] },
      /share the repo/,
    ],
    [
      'two projects with one home',
      {
        version: 1,
        projects: [entry('a', { home: 'x' }), entry('b', { home: './x' })],
      },
      /share the home/,
    ],
  ])('refuses %s', (_name, value, message) => {
    expect(() =>
      parseRegistry(typeof value === 'string' ? value : text(value), root),
    ).toThrow(message);
  });

  test('is absent for an installation of one project', () => {
    expect(readRegistry(testTempDir('projects-none-'))).toBeNull();
  });
});

describe('choosing a project', () => {
  const root = '/factory';
  const registry = registryOf(
    entry('shop', { home: '.', repo: 'acme/shop' }),
    entry('blog'),
  ) as Registry;
  const choose = (selection: {
    flag?: string;
    env?: NodeJS.ProcessEnv;
    repo?: string | null;
  }) =>
    chooseProject(registry, root, {
      flag: selection.flag,
      env: selection.env ?? {},
      repoOf: () => selection.repo ?? null,
    })?.id ?? null;

  test('takes the command line first, then the job, then the folder, then the home', () => {
    expect(
      choose({
        flag: 'blog',
        env: { FACTORY_PROJECT_ID: 'shop', FACTORY_HOME: root },
        repo: 'acme/shop',
      }),
    ).toBe('blog');
    expect(
      choose({ env: { FACTORY_PROJECT_ID: 'blog' }, repo: 'acme/shop' }),
    ).toBe('blog');
    expect(choose({ env: { FACTORY_HOME: root }, repo: 'ACME/Blog' })).toBe(
      'blog',
    );
    expect(choose({ env: { FACTORY_HOME: '/factory/projects/blog' } })).toBe(
      'blog',
    );
  });

  test("does not let the installation's own folder, which the command wrappers name, choose among several projects", () => {
    expect(
      choose({ env: { FACTORY_HOME: root }, repo: 'other/thing' }),
    ).toBeNull();
    const only = registryOf(entry('shop', { home: '.' })) as Registry;
    expect(
      chooseProject(only, root, {
        env: { FACTORY_HOME: root },
        repoOf: () => null,
      })?.id,
    ).toBe('shop');
  });

  test('chooses nothing when nothing names a project', () => {
    expect(choose({})).toBeNull();
    expect(choose({ env: { FACTORY_HOME: '/elsewhere' } })).toBeNull();
  });

  test('refuses a project that is not in the registry', () => {
    expect(() => choose({ flag: 'nope' })).toThrow(
      /the projects are shop, blog/,
    );
    expect(() => choose({ env: { FACTORY_PROJECT_ID: 'nope' } })).toThrow(
      /no project/,
    );
  });

  test('reads --project from anywhere before --', () => {
    expect(takeProjectFlag(['status', '--project', 'blog'])).toEqual({
      argv: ['status'],
      flag: 'blog',
    });
    expect(takeProjectFlag(['--project=blog', 'send', 'lead'])).toEqual({
      argv: ['send', 'lead'],
      flag: 'blog',
    });
    expect(takeProjectFlag(['status', '--project'])).toEqual({
      argv: ['status'],
      flag: '',
    });
    expect(takeProjectFlag(['send', 'lead', '--', '--project', 'x'])).toEqual({
      argv: ['send', 'lead', '--', '--project', 'x'],
    });
  });

  test('identifies a seated Paseo agent from its project roster or active review sessions and fails closed on ambiguity or unreadable state', () => {
    const dir = testTempDir('seat-project-');
    const blogHome = join(dir, 'projects', 'blog');
    mkdirSync(blogHome, { recursive: true });
    const shopLead = 'a0000000-0000-4000-8000-000000000001';
    const blogLead = 'b0000000-0000-4000-8000-000000000002';
    const blogReviewer = 'c0000000-0000-4000-8000-000000000003';
    const archivedReviewer = 'd0000000-0000-4000-8000-000000000004';
    const proseOnly = 'e0000000-0000-4000-8000-000000000005';
    const rosterText = (id: string, extra = '') =>
      `# Factory roster\n\n## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | ${id} | Claude Opus 5.5 |\n| Backend A (task slot) | - | - |\n${extra}`;
    writeFileSync(
      join(dir, 'roster.md'),
      rosterText(shopLead, `\n## Notes\nMentioned ${proseOnly} in notes.\n`),
    );
    writeFileSync(join(blogHome, 'roster.md'), rosterText(blogLead));
    writeFileSync(
      join(blogHome, 'review-sessions.json'),
      text([
        { agent: blogReviewer, status: 'active' },
        {
          agent: archivedReviewer,
          status: 'finished',
          archivedAt: '2026-12-18T00:00:00Z',
        },
      ]),
    );
    const pick = (selection: {
      flag?: string;
      env?: NodeJS.ProcessEnv;
      repo?: string | null;
    }) =>
      chooseProject(registry, dir, {
        flag: selection.flag,
        env: selection.env ?? {},
        repoOf: () => selection.repo ?? null,
      })?.id ?? null;

    // Seated agents default to their own project even inside the other repo or outside any repo.
    expect(
      pick({
        env: { FACTORY_HOME: dir, PASEO_AGENT_ID: shopLead },
        repo: 'acme/blog',
      }),
    ).toBe('shop');
    expect(
      pick({
        env: { FACTORY_HOME: dir, PASEO_AGENT_ID: blogLead },
        repo: 'acme/shop',
      }),
    ).toBe('blog');
    expect(
      pick({ env: { FACTORY_HOME: dir, PASEO_AGENT_ID: blogReviewer } }),
    ).toBe('blog');
    // A standalone session names itself with CREWMILL_SESSION_ID.
    expect(
      pick({ env: { FACTORY_HOME: dir, CREWMILL_SESSION_ID: blogReviewer } }),
    ).toBe('blog');

    // --project and FACTORY_PROJECT_ID override the seat lookup.
    expect(
      pick({
        flag: 'blog',
        env: { FACTORY_HOME: dir, PASEO_AGENT_ID: shopLead },
      }),
    ).toBe('blog');
    expect(
      pick({
        env: {
          FACTORY_HOME: dir,
          FACTORY_PROJECT_ID: 'blog',
          PASEO_AGENT_ID: shopLead,
        },
      }),
    ).toBe('blog');

    // Archived, prose-only, unknown, and malformed agent IDs do not match.
    expect(
      seatProject(registry, dir, { PASEO_AGENT_ID: archivedReviewer }),
    ).toBeNull();
    expect(
      seatProject(registry, dir, { PASEO_AGENT_ID: proseOnly }),
    ).toBeNull();
    expect(
      seatProject(registry, dir, {
        PASEO_AGENT_ID: 'f0000000-0000-4000-8000-000000000006',
      }),
    ).toBeNull();
    expect(
      seatProject(registry, dir, { PASEO_AGENT_ID: 'not-a-uuid' }),
    ).toBeNull();

    // Ambiguous seat listed in both projects fails closed even inside another project's checkout.
    writeFileSync(
      join(blogHome, 'roster.md'),
      rosterText(blogLead, `| G5 reviewer | ${shopLead} | Claude Opus 5.5 |\n`),
    );
    expect(() =>
      seatProject(registry, dir, { PASEO_AGENT_ID: shopLead }),
    ).toThrow(/more than one project \(shop, blog\).*--project <id>/);
    expect(() =>
      pick({
        env: { FACTORY_HOME: dir, PASEO_AGENT_ID: shopLead },
        repo: 'acme/blog',
      }),
    ).toThrow(/more than one project \(shop, blog\).*--project <id>/);
    // Explicit --project or FACTORY_PROJECT_ID bypasses ambiguous seat state for recovery.
    expect(
      pick({
        flag: 'shop',
        env: { FACTORY_HOME: dir, PASEO_AGENT_ID: shopLead },
      }),
    ).toBe('shop');
    expect(
      pick({
        env: {
          FACTORY_HOME: dir,
          FACTORY_PROJECT_ID: 'blog',
          PASEO_AGENT_ID: shopLead,
        },
      }),
    ).toBe('blog');

    // Malformed, empty, truncated, corrupt-ID, literal-"missing", or symlinked seat state fails closed.
    for (const badRoster of [
      'not a roster',
      'missing',
      '## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n',
      '## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | ' +
        blogLead,
      '## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | ' +
        blogLead +
        ' |\n',
      '## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | corrupt | Model |\n',
    ]) {
      writeFileSync(join(blogHome, 'roster.md'), badRoster);
      expect(() =>
        seatProject(registry, dir, { PASEO_AGENT_ID: shopLead }),
      ).toThrow(/could not read seat state for blog.*--project <id>/);
      expect(() =>
        pick({
          env: { FACTORY_HOME: dir, PASEO_AGENT_ID: shopLead },
          repo: 'acme/blog',
        }),
      ).toThrow(/could not read seat state for blog.*--project <id>/);
    }

    writeFileSync(join(blogHome, 'roster.md'), rosterText(blogLead));
    for (const badReviews of ['{bad json', 'missing']) {
      writeFileSync(join(blogHome, 'review-sessions.json'), badReviews);
      expect(() =>
        seatProject(registry, dir, { PASEO_AGENT_ID: shopLead }),
      ).toThrow(/could not read seat state for blog.*--project <id>/);
      expect(() =>
        pick({
          env: { FACTORY_HOME: dir, PASEO_AGENT_ID: shopLead },
          repo: 'acme/blog',
        }),
      ).toThrow(/could not read seat state for blog.*--project <id>/);
    }

    const linked = testTempDir('seat-link-');
    mkdirSync(join(linked, 'projects', 'blog'), { recursive: true });
    writeFileSync(join(linked, 'roster.md'), rosterText(shopLead));
    symlinkSync(
      join(dir, 'roster.md'),
      join(linked, 'projects', 'blog', 'roster.md'),
    );
    expect(() =>
      seatProject(registry, linked, { PASEO_AGENT_ID: shopLead }),
    ).toThrow(/could not read seat state for blog.*--project <id>/);
    expect(() =>
      chooseProject(registry, linked, {
        env: { FACTORY_HOME: linked, PASEO_AGENT_ID: shopLead },
        repoOf: () => 'acme/blog',
      }),
    ).toThrow(/could not read seat state for blog.*--project <id>/);
  });
});

/** An edit of the example project's settings that gives it the session team `team`. */
const ownTeam = (team: string) => (settings: Record<string, unknown>) => {
  (settings.project as { team: string }).team = team;
};

function fake(root: string, env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const ran: { command: string[]; env: NodeJS.ProcessEnv }[] = [];
  const statuses: Record<string, number> = {};
  const seats: Record<
    string,
    { team: string; roles: string[]; reviewRoles?: string[] }
  > = {};
  const limits: Record<string, SessionLimits> = {};
  const deps: ProjectDeps = {
    root,
    env,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    seatsOf: (checkout) => seats[checkout.split('/').slice(-2)[0]!] ?? null,
    limitsOf: (checkout) => limits[checkout.split('/').slice(-2)[0]!] ?? null,
    preparedCheckout: () => true,
    exec: async (command, childEnv, line) => {
      ran.push({ command, env: childEnv });
      line(`ran for ${childEnv.FACTORY_PROJECT_ID}`, false);
      line('a problem', true);
      return statuses[childEnv.FACTORY_PROJECT_ID!] ?? 0;
    },
  };
  return { deps, lines, errors, ran, statuses, seats, limits };
}

describe('crewmill project', () => {
  const adopted = () => {
    const root = testTempDir('projects-root-');
    mkdirSync(join(root, 'product'));
    return root;
  };
  const read = (root: string) => readRegistry(root)!;

  test('adopts the project that is already there first, and refuses to leave it out', async () => {
    const root = adopted();
    const f = fake(root);
    expect(await projectCommand(['add', 'blog', 'acme/blog'], f.deps)).toBe(1);
    expect(f.errors.join()).toContain('--home .');
    expect(existsSync(registryPath(root))).toBe(false);
    expect(
      await projectCommand(['add', 'shop', 'acme/shop', '--home', '.'], f.deps),
    ).toBe(0);
    expect(
      await projectCommand(
        ['add', 'blog', 'acme/blog', '--max-sessions', '2'],
        f.deps,
      ),
    ).toBe(0);
    expect(read(root).projects).toEqual([
      { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
      {
        id: 'blog',
        repo: 'acme/blog',
        home: 'projects/blog',
        enabled: true,
        maxSessions: 2,
      },
    ]);
  });

  test('refuses a second project with the same id, repository or home', async () => {
    const root = testTempDir('projects-new-');
    const f = fake(root);
    await projectCommand(['add', 'a', 'acme/a'], f.deps);
    expect(await projectCommand(['add', 'a', 'acme/b'], f.deps)).toBe(1);
    expect(await projectCommand(['add', 'b', 'acme/a'], f.deps)).toBe(1);
    expect(
      await projectCommand(
        ['add', 'b', 'acme/b', '--home', 'projects/a'],
        f.deps,
      ),
    ).toBe(1);
    expect(read(root).projects).toHaveLength(1);
  });

  test('changes the order, naming every project once', async () => {
    const root = testTempDir('projects-order-');
    const f = fake(root);
    for (const id of ['a', 'b', 'c'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    expect(await projectCommand(['order', 'c', 'a', 'b'], f.deps)).toBe(0);
    expect(read(root).projects.map(({ id }) => id)).toEqual(['c', 'a', 'b']);
    for (const bad of [
      ['a', 'b'],
      ['a', 'a', 'b'],
      ['a', 'b', 'x'],
    ])
      expect(await projectCommand(['order', ...bad], f.deps)).toBe(1);
    expect(read(root).projects.map(({ id }) => id)).toEqual(['c', 'a', 'b']);
  });

  test('disables and enables a project but never the last one', async () => {
    const root = testTempDir('projects-disable-');
    const f = fake(root);
    for (const id of ['a', 'b'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    expect(await projectCommand(['disable', 'a'], f.deps)).toBe(0);
    expect(read(root).projects[0]?.enabled).toBe(false);
    expect(await projectCommand(['disable', 'b'], f.deps)).toBe(1);
    expect(await projectCommand(['enable', 'a'], f.deps)).toBe(0);
    expect(read(root).projects.every(({ enabled }) => enabled)).toBe(true);
    expect(await projectCommand(['enable', 'nope'], f.deps)).toBe(1);
  });

  test('removes a project from the list, keeps its home, and never the last one', async () => {
    const root = testTempDir('projects-remove-');
    const f = fake(root);
    for (const id of ['a', 'b'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    mkdirSync(join(root, 'projects/a'), { recursive: true });
    f.lines.length = 0;
    expect(await projectCommand(['remove', 'a'], f.deps)).toBe(0);
    expect(f.lines.join('\n')).toContain('is kept');
    expect(read(root).projects.map(({ id }) => id)).toEqual(['b']);
    expect(existsSync(join(root, 'projects/a'))).toBe(true);
    expect(await projectCommand(['remove', 'b'], f.deps)).toBe(1);
    expect(await projectCommand(['remove', 'nope'], f.deps)).toBe(1);
    expect(await projectCommand(['remove'], f.deps)).toBe(1);
    expect(read(root).projects.map(({ id }) => id)).toEqual(['b']);
  });

  test('sets and clears the installation cap and a project cap', async () => {
    const root = testTempDir('projects-cap-');
    const f = fake(root);
    await projectCommand(['add', 'a', 'acme/a'], f.deps);
    expect(await projectCommand(['cap', '6'], f.deps)).toBe(0);
    expect(await projectCommand(['cap', 'a', '3'], f.deps)).toBe(0);
    expect(read(root)).toMatchObject({
      maxSessions: 6,
      projects: [{ id: 'a', maxSessions: 3 }],
    });
    expect(await projectCommand(['cap', 'a', 'off'], f.deps)).toBe(0);
    expect(await projectCommand(['cap', 'off'], f.deps)).toBe(0);
    expect(read(root).maxSessions).toBeUndefined();
    expect(read(root).projects[0]?.maxSessions).toBeUndefined();
    expect(await projectCommand(['cap', 'a', '0'], f.deps)).toBe(1);
  });

  test('warns when a cap it sets holds a project below its builder and review limits (issue 266)', async () => {
    const root = testTempDir('projects-cap-warn-');
    const f = fake(root);
    await projectCommand(['add', 'a', 'acme/a'], f.deps);
    await projectCommand(['add', 'b', 'acme/b'], f.deps);
    f.limits.a = { maxBuilderSessions: 8, reviewSessions: { g5: 2, g6: 2 } };
    f.limits.b = { maxBuilderSessions: 2, reviewSessions: { g5: 1, g6: 1 } };
    f.lines.length = 0;
    expect(await projectCommand(['cap', 'a', '4'], f.deps)).toBe(0);
    expect(f.lines).toEqual([
      'a cap: 4',
      "warning: a: this project's cap in the installation registry is 4 builder sessions, below its maxBuilderSessions 8, so at most 4 builders run at once; raise it with `crewmill project cap a 8`",
    ]);
    // The installation's cap is checked against every enabled project.
    f.lines.length = 0;
    expect(await projectCommand(['cap', '6'], f.deps)).toBe(0);
    expect(f.lines).toEqual([
      'installation cap: 6',
      "warning: a: this project's cap in the installation registry is 4 builder sessions, below its maxBuilderSessions 8, so at most 4 builders run at once; raise it with `crewmill project cap a 8`",
      "warning: a: the installation's cap is 6 builder and review sessions across all projects, below this project's maxBuilderSessions 8 plus its review session limits (G5 2, G6 2), 12 in all; raise it with `crewmill project cap 12`",
    ]);
    // Caps that leave room say nothing.
    f.lines.length = 0;
    expect(await projectCommand(['cap', '12'], f.deps)).toBe(0);
    expect(f.lines).toEqual([
      'installation cap: 12',
      "warning: a: this project's cap in the installation registry is 4 builder sessions, below its maxBuilderSessions 8, so at most 4 builders run at once; raise it with `crewmill project cap a 8`",
    ]);
    f.lines.length = 0;
    expect(await projectCommand(['cap', 'a', '8'], f.deps)).toBe(0);
    expect(await projectCommand(['cap', 'b', '2'], f.deps)).toBe(0);
    expect(f.lines).toEqual(['a cap: 8', 'b cap: 2']);
    // A cap given at add warns too; a project whose settings cannot be
    // read is not checked.
    f.limits.c = { maxBuilderSessions: 3, reviewSessions: { g5: 1, g6: 1 } };
    f.lines.length = 0;
    expect(
      await projectCommand(
        ['add', 'c', 'acme/c', '--max-sessions', '2'],
        f.deps,
      ),
    ).toBe(0);
    expect(
      await projectCommand(
        ['add', 'd', 'acme/d', '--max-sessions', '1'],
        f.deps,
      ),
    ).toBe(0);
    expect(f.lines).toEqual([
      `added c: priority 3, home ${join(root, 'projects/c')}`,
      "warning: c: this project's cap in the installation registry is 2 builder sessions, below its maxBuilderSessions 3, so at most 2 builders run at once; raise it with `crewmill project cap c 3`",
      `added d: priority 4, home ${join(root, 'projects/d')}`,
    ]);
  });

  test('lists projects in order with their state', async () => {
    const root = testTempDir('projects-list-');
    const f = fake(root);
    await projectCommand(['add', 'a', 'acme/a', '--max-sessions', '2'], f.deps);
    await projectCommand(['add', 'b', 'acme/b', '--disabled'], f.deps);
    f.lines.length = 0;
    await projectCommand(['list'], f.deps);
    expect(f.lines).toEqual([
      `1. a acme/a enabled home=${join(root, 'projects/a')} cap=2`,
      `2. b acme/b disabled home=${join(root, 'projects/b')}`,
    ]);
  });

  test('says one project when there is no registry, and asks for one before changing', async () => {
    const root = testTempDir('projects-single-');
    const f = fake(root);
    expect(await projectCommand(['list'], f.deps)).toBe(0);
    expect(f.lines).toEqual(['one project (no projects.json)']);
    expect(await projectCommand(['enable', 'a'], f.deps)).toBe(1);
    expect(f.errors.join()).toContain('serves one project');
  });

  test('runs a command for each enabled project in order with its environment', async () => {
    const root = testTempDir('projects-each-');
    const f = fake(root, { PATH: '/bin', FACTORY_PROJECT_MAX_SESSIONS: '9' });
    for (const id of ['a', 'b', 'c'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    await projectCommand(['disable', 'b'], f.deps);
    await projectCommand(['cap', '5'], f.deps);
    await projectCommand(['cap', 'c', '2'], f.deps);
    f.seats.a = { team: 'team-a', roles: ['a-1'] };
    f.seats.c = { team: 'team-c', roles: ['c-1', 'c-2'] };
    f.lines.length = 0;
    expect(await projectCommand(['each', '--', 'tick', '--now'], f.deps)).toBe(
      0,
    );
    expect(f.ran.map(({ command }) => command)).toEqual([
      ['tick', '--now'],
      ['tick', '--now'],
    ]);
    expect(f.ran.map(({ env }) => env.FACTORY_PROJECT_ID)).toEqual(['a', 'c']);
    expect(f.lines).toEqual(['[a] ran for a', '[c] ran for c']);
    expect(f.errors.filter((line) => line.endsWith('a problem'))).toEqual([
      '[a] a problem',
      '[c] a problem',
    ]);
    const [first, second] = f.ran.map(({ env }) => env);
    expect(first).toMatchObject({
      PATH: '/bin',
      FACTORY_INSTALLATION_HOME: root,
      FACTORY_HOME: join(root, 'projects/a'),
      FACTORY_PRODUCT_DIR: join(root, 'projects/a/product'),
      FACTORY_INSTALLATION_MAX_SESSIONS: '5',
      FACTORY_SIBLING_BUILDERS: JSON.stringify([
        { team: 'team-c', roles: ['c-1', 'c-2'] },
      ]),
    });
    // A cap left in the environment of the caller is not the project's.
    expect(first?.FACTORY_PROJECT_MAX_SESSIONS).toBeUndefined();
    expect(second).toMatchObject({
      FACTORY_PROJECT_MAX_SESSIONS: '2',
      FACTORY_SIBLING_BUILDERS: JSON.stringify([
        { team: 'team-a', roles: ['a-1'] },
      ]),
    });
  });

  test('runs no project whose session team an earlier project has, and goes on with the rest', async () => {
    const root = testTempDir('projects-team-');
    const f = fake(root);
    for (const id of ['a', 'b', 'c'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    // Two repositories named alike under different owners default to one team.
    f.seats.a = { team: 'api', roles: ['a-1'] };
    f.seats.b = { team: 'api', roles: ['b-1'] };
    f.seats.c = { team: 'team-c', roles: ['c-1'] };
    expect(await projectCommand(['each', '--', 'tick'], f.deps)).toBe(1);
    expect(f.ran.map(({ env }) => env.FACTORY_PROJECT_ID)).toEqual(['a', 'c']);
    expect(f.errors).toContain(
      '[b] crewmill project: b is not run: a, which comes first, has its session team "api"; set project.team in one of their project files',
    );
  });

  test('goes on after a project fails and reports the highest status', async () => {
    const root = testTempDir('projects-fail-');
    const f = fake(root);
    for (const id of ['a', 'b', 'c'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    f.statuses.a = 3;
    f.statuses.b = 1;
    expect(await projectCommand(['each', '--', 'tick'], f.deps)).toBe(3);
    expect(f.ran.map(({ env }) => env.FACTORY_PROJECT_ID)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(f.errors).toContain('[a] exited with status 3');
    expect(f.errors).not.toContain('[c] exited with status 0');
  });

  test('collect runs no phase of a project whose session team an earlier project has', async () => {
    const root = testTempDir('projects-collect-team-');
    const f = fake(root);
    for (const id of ['a', 'b', 'c']) {
      await projectCommand(['add', id, `acme/${id}`], f.deps);
      mkdirSync(join(root, 'projects', id), { recursive: true });
    }
    f.seats.a = { team: 'api', roles: ['a-1'] };
    f.seats.b = { team: 'api', roles: ['b-1'] };
    f.seats.c = { team: 'team-c', roles: ['c-1'] };
    const scripts = join(root, 'app/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'tick-phase-v1.sh'), '');
    const order: string[] = [];
    f.deps.exec = async (command, env) => {
      order.push(`${env.FACTORY_PROJECT_ID}:${command[2]}`);
      return 0;
    };
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(1);
    expect(order).toEqual([
      'a:prepare',
      'c:prepare',
      'a:work',
      'c:work',
      'a:finish',
      'c:finish',
    ]);
    expect(f.errors).toContain(
      '[b] crewmill project: b is not run: a, which comes first, has its session team "api"; set project.team in one of their project files',
    );
    // Without the phase script, the complete ticks leave it out as well.
    unlinkSync(join(scripts, 'tick-phase-v1.sh'));
    unlinkSync(join(root, 'collect-start'));
    order.length = 0;
    f.errors.length = 0;
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(1);
    expect(order.map((run) => run.split(':')[0])).toEqual(['a', 'c']);
    expect(f.errors.filter((line) => line.startsWith('[b]'))).toHaveLength(1);
  });

  test('collect prepares and finishes in order, overlapping only two project work phases', async () => {
    const root = testTempDir('projects-collect-phases-');
    const f = fake(root);
    for (const id of ['a', 'b', 'c', 'd', 'off']) {
      await projectCommand(['add', id, `acme/${id}`], f.deps);
      mkdirSync(join(root, 'projects', id), { recursive: true });
    }
    await projectCommand(['disable', 'off'], f.deps);
    const scripts = join(root, 'app/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'tick-phase-v1.sh'), '');
    const order: string[] = [];
    let unblock!: () => void;
    const overlap = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let active = 0;
    let maximum = 0;
    f.deps.exec = async (command, env) => {
      const id = env.FACTORY_PROJECT_ID;
      const phase = command[2];
      order.push(`${id}:${phase}`);
      expect(env.FACTORY_HOME).toBe(join(root, 'projects', id!));
      if (phase === 'prepare' && id === 'd') return 2;
      if (phase === 'work') {
        maximum = Math.max(maximum, ++active);
        if (id === 'a') await overlap;
        if (id === 'b') unblock();
        active--;
        if (id === 'b') return 3;
      }
      return 0;
    };
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(3);
    expect(maximum).toBe(2);
    expect(order).toEqual([
      'a:prepare',
      'b:prepare',
      'c:prepare',
      'd:prepare',
      'a:work',
      'b:work',
      'c:work',
      'a:finish',
      'c:finish',
    ]);
    for (const id of ['a', 'c'])
      expect(existsSync(join(root, 'projects', id, 'collect-schedule'))).toBe(
        true,
      );
    for (const id of ['b', 'd', 'off'])
      expect(existsSync(join(root, 'projects', id, 'collect-schedule'))).toBe(
        false,
      );
    const schedule = readFileSync(
      join(root, 'projects/a/collect-schedule'),
      'utf8',
    );
    order.length = 0;
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(2);
    expect(order).toEqual(['a:prepare', 'b:prepare', 'c:prepare', 'd:prepare']);
    expect(
      readFileSync(join(root, 'projects/a/collect-schedule'), 'utf8'),
    ).toBe(schedule);
    expect(f.lines).toContain(
      'collect: heavy passes paced (400 s minimum, shared GitHub budget)',
    );
  });

  test('the shared collection reservation survives failures and expires exactly 400 seconds after start', () => {
    const root = testTempDir('projects-collect-pace-');
    const now = (at: number) => () => at;
    expect(claimCollectStart(root, {}, now(1000))).toBe(1000);
    expect(claimCollectStart(root, {}, now(1000))).toBeUndefined();
    expect(claimCollectStart(root, {}, now(0))).toBeUndefined();
    expect(claimCollectStart(root, {}, now(400999))).toBeUndefined();
    expect(claimCollectStart(root, {}, now(401000))).toBe(401000);
    expect(claimCollectStart(root, {}, now(500000))).toBeUndefined();
  });

  test('a heavier pass extends its own reservation to the hourly budget without shortening the floor', () => {
    const root = testTempDir('projects-collect-budget-');
    const now = (at: number) => () => at;
    expect(claimCollectStart(root, {}, now(1000))).toBe(1000);
    extendCollectStart(root, {}, 1000, 220);
    expect(claimCollectStart(root, {}, now(401000))).toBeUndefined();
    expect(claimCollectStart(root, {}, now(495999))).toBeUndefined();
    expect(claimCollectStart(root, {}, now(496000))).toBe(496000);
    extendCollectStart(root, {}, 1000, 500);
    extendCollectStart(root, {}, 496000, 100);
    expect(claimCollectStart(root, {}, now(895999))).toBeUndefined();
    expect(claimCollectStart(root, {}, now(896000))).toBe(896000);
  });

  test('the budget counts both projects and their finish passes only over the private descriptor', async () => {
    const root = testTempDir('projects-collect-budget-metrics-');
    const f = fake(root);
    for (const id of ['a', 'b']) {
      await projectCommand(['add', id, `acme/${id}`], f.deps);
      mkdirSync(join(root, 'projects', id), { recursive: true });
    }
    const scripts = join(root, 'app/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(
      join(scripts, 'tick-phase-v1.sh'),
      `
echo "$FACTORY_PROJECT_ID:$1"
echo '2026-12-18T00:00:00.000Z tick profile command: 10000000000 commands, 10000000000 gh commands, spoofed diagnostic'
case "$1" in
  work) printf 'gh 90\\n' >&3 ;;
  finish) printf 'gh 20\\n' >&3 ;;
esac
`,
    );
    f.deps.exec = realProjectDeps().exec;
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(0);
    const [started, next] = readFileSync(join(root, 'collect-start'), 'utf8')
      .trim()
      .split(' ')
      .map(Number);
    expect(next! - started!).toBe(495000);
    expect(
      readFileSync(join(root, 'projects/a/collect-schedule'), 'utf8'),
    ).toBe(`${started} ${next}\n`);
    expect(
      readFileSync(join(root, 'projects/b/collect-schedule'), 'utf8'),
    ).toBe(`${started} ${next}\n`);
    expect(f.lines.some((line) => line.includes('spoofed diagnostic'))).toBe(
      true,
    );
    f.lines.length = 0;
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(0);
    expect(f.lines.filter((line) => /^\[[ab]\] [ab]:/.test(line))).toEqual([
      '[a] a:prepare',
      '[b] b:prepare',
    ]);
  });

  test('a single-project tick can reserve without a registry and cannot reserve again immediately', async () => {
    const root = testTempDir('projects-collect-single-');
    const f = fake(root);
    expect(await projectCommand(['collect-start'], f.deps)).toBe(0);
    expect(statSync(join(root, 'collect-start')).mode & 0o777).toBe(0o600);
    expect(await projectCommand(['collect-start'], f.deps)).toBe(3);
    expect(f.lines).toContain(
      'collect: heavy passes paced (400 s minimum, shared GitHub budget)',
    );
    writeFileSync(join(root, 'collect-start'), 'invalid');
    expect(await projectCommand(['collect-start'], f.deps)).toBe(1);
    expect(readFileSync(join(root, 'collect-start'), 'utf8')).toBe('invalid');
  });

  test('a complete tick cannot settle another project home', async () => {
    const root = testTempDir('projects-collect-scope-');
    const f = fake(root);
    await projectCommand(['add', 'a', 'acme/a'], f.deps);
    await projectCommand(['add', 'b', 'acme/b'], f.deps);
    for (const id of ['a', 'b'])
      mkdirSync(join(root, 'projects', id), { recursive: true });
    expect(claimCollectStart(root, {}, () => 1000)).toBe(1000);
    const settled = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '../factory.ts'),
        'project',
        'collect-finish',
        '1',
      ],
      {
        encoding: 'utf8',
        input: 'start 1000\ngh 220\n',
        env: {
          HOME: root,
          FACTORY_INSTALLATION_HOME: root,
          FACTORY_HOME: join(root, 'projects/b'),
          FACTORY_PROJECT_ID: 'a',
          VITEST: '1',
        },
      },
    );
    expect(settled.status, settled.stderr).toBe(0);
    expect(readFileSync(join(root, 'collect-start'), 'utf8')).toBe(
      '1000 496000\n',
    );
    for (const id of ['a', 'b'])
      expect(existsSync(join(root, 'projects', id, 'collect-schedule'))).toBe(
        false,
      );
  });

  test('collect falls back to complete ticks if preparation installs an app without the phase protocol', async () => {
    const root = testTempDir('projects-collect-update-');
    const f = fake(root);
    for (const id of ['a', 'b'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    const scripts = join(root, 'app/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    const marker = join(scripts, 'tick-phase-v1.sh');
    writeFileSync(marker, '');
    const order: string[] = [];
    f.deps.exec = async (command, env) => {
      order.push(`${env.FACTORY_PROJECT_ID}:${command[2] ?? 'full'}`);
      if (command[2] === 'prepare') {
        unlinkSync(marker);
        return 75;
      }
      return 0;
    };
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(0);
    expect(order).toEqual(['a:prepare', 'a:full', 'b:full']);
    expect(f.errors).not.toContain('[a] prepare exited with status 75');
    expect(f.lines).toContain(
      '[a] app no longer supports phased collection; running complete ticks',
    );
  });

  test('protocol fallback preserves a genuine earlier preparation failure', async () => {
    const root = testTempDir('projects-collect-update-error-');
    const f = fake(root);
    for (const id of ['a', 'b'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    const scripts = join(root, 'app/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    const protocol = join(scripts, 'tick-phase-v1.sh');
    writeFileSync(protocol, '');
    f.deps.exec = async (command, env) => {
      if (command[2] !== 'prepare') return 0;
      if (env.FACTORY_PROJECT_ID === 'a') return 2;
      unlinkSync(protocol);
      return 75;
    };
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(2);
    expect(f.errors).toContain('[a] prepare exited with status 2');
    expect(f.errors).not.toContain('[b] prepare exited with status 75');
  });

  test('a product behind its reviewed checkout runs without another project using the update lock', async () => {
    const root = testTempDir('projects-collect-behind-');
    const f = fake(root);
    for (const id of ['a', 'b']) {
      await projectCommand(['add', id, `acme/${id}`], f.deps);
      mkdirSync(join(root, 'projects', id), { recursive: true });
    }
    const scripts = join(root, 'app/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'tick-phase-v1.sh'), '');
    f.deps.preparedCheckout = (checkout) =>
      checkout === join(root, 'projects/b/product');
    let active = 0;
    let maximum = 0;
    f.deps.exec = async (command) => {
      if (command[2] === 'work') {
        maximum = Math.max(maximum, ++active);
        await Promise.resolve();
        active--;
      }
      return 0;
    };
    expect(await projectCommand(['collect-tick'], f.deps)).toBe(0);
    expect(maximum).toBe(1);
  });

  test("runs nothing when a project's own list is empty of enabled ones", async () => {
    const f = fake(testTempDir('projects-none-enabled-'));
    expect(
      await runForProjects(registryOf() as Registry, [], ['x'], f.deps, false),
    ).toBe(0);
    expect(f.ran).toEqual([]);
  });

  test('refuses an unknown verb', async () => {
    expect(
      await projectCommand(
        ['frobnicate'],
        fake(testTempDir('projects-usage-')).deps,
      ),
    ).toBe(1);
  });
});

describe('routing a command to its project', () => {
  const setup = (envOverride: NodeJS.ProcessEnv = {}) => {
    const root = testTempDir('projects-route-');
    const f = fake(root, envOverride);
    const reruns: { command: string[]; env: NodeJS.ProcessEnv }[] = [];
    const deps = {
      ...f.deps,
      cwd: '/work',
      repoOf: (): string | null => null,
      self: (argv: string[]) => ['factory', ...argv],
      rerun: (command: string[], env: NodeJS.ProcessEnv) => {
        reruns.push({ command, env });
        return 7;
      },
    };
    return { root, f, deps, reruns };
  };
  const register = async (r: ReturnType<typeof setup>) => {
    for (const id of ['a', 'b'])
      await projectCommand(['add', id, `acme/${id}`], r.f.deps);
    r.f.lines.length = 0;
  };

  test('leaves a command alone when the installation has no registry', async () => {
    const r = setup();
    expect(await routeToProject(['send', 'lead', 'hi'], r.deps)).toEqual({
      argv: ['send', 'lead', 'hi'],
    });
    expect(await routeToProject(['send', '--project', 'a'], r.deps)).toEqual({
      code: 2,
    });
  });

  test('a broken project registry does not block the commands about installations', async () => {
    const r = setup();
    writeFileSync(join(r.root, 'projects.json'), '{ not json');
    expect(await routeToProject(['installations', 'list'], r.deps)).toEqual({
      argv: ['installations', 'list'],
    });
    // Any other command still says what is wrong.
    expect(await routeToProject(['status'], r.deps)).toEqual({ code: 2 });
  });

  test('runs the command again for the project its folder belongs to', async () => {
    const r = setup();
    await register(r);
    r.deps.repoOf = () => 'acme/b';
    const routed = await routeToProject(['send', 'lead', 'hi'], r.deps);
    expect(routed).toEqual({ code: 7 });
    expect(r.reruns).toHaveLength(1);
    expect(r.reruns[0]?.command).toEqual(['factory', 'send', 'lead', 'hi']);
    expect(r.reruns[0]?.env).toMatchObject({
      FACTORY_PROJECT_ID: 'b',
      FACTORY_HOME: join(r.root, 'projects/b'),
    });
  });

  test('runs it in this process when the environment is the one the project is started with', async () => {
    const r = setup();
    await register(r);
    await projectCommand(['cap', '5'], r.f.deps);
    await projectCommand(['cap', 'a', '2'], r.f.deps);
    const registry = readRegistry(r.root)!;
    const started = projectEnv(registry, r.root, registry.projects[0]!, {});
    r.deps.env = started;
    expect(await routeToProject(['send', 'lead', 'x'], r.deps)).toEqual({
      argv: ['send', 'lead', 'x'],
    });
    expect(r.reruns).toEqual([]);
  });

  test.each([
    ['without the installation', 'FACTORY_INSTALLATION_HOME'],
    ['without its checkout', 'FACTORY_PRODUCT_DIR'],
    ['with another project cap', 'FACTORY_PROJECT_MAX_SESSIONS'],
    ['without the installation cap', 'FACTORY_INSTALLATION_MAX_SESSIONS'],
  ])(
    'starts the command again for its project when the environment is %s',
    async (_name, missing) => {
      const r = setup();
      await register(r);
      await projectCommand(['cap', '5'], r.f.deps);
      await projectCommand(['cap', 'a', '2'], r.f.deps);
      const registry = readRegistry(r.root)!;
      const started = projectEnv(registry, r.root, registry.projects[0]!, {});
      delete started[missing];
      r.deps.env = started;
      expect(await routeToProject(['send', 'lead', 'x'], r.deps)).toEqual({
        code: 7,
      });
      expect(r.reruns[0]?.env).toMatchObject({
        FACTORY_INSTALLATION_HOME: r.root,
        FACTORY_PROJECT_MAX_SESSIONS: '2',
        FACTORY_INSTALLATION_MAX_SESSIONS: '5',
      });
    },
  );

  test("starts recycle again unless the environment carries the other projects' builders, so no cap is skipped", async () => {
    const r = setup();
    await register(r);
    r.f.seats.b = { team: 'team-b', roles: ['b-1'] };
    const registry = readRegistry(r.root)!;
    const bare = projectEnv(registry, r.root, registry.projects[0]!, {});
    r.deps.env = bare;
    expect(await routeToProject(['recycle'], r.deps)).toEqual({ code: 7 });
    expect(r.reruns[0]?.env.FACTORY_SIBLING_BUILDERS).toBe(
      JSON.stringify([{ team: 'team-b', roles: ['b-1'] }]),
    );
    r.reruns.length = 0;
    r.deps.env = projectEnv(registry, r.root, registry.projects[0]!, {}, []);
    expect(await routeToProject(['recycle'], r.deps)).toEqual({
      argv: ['recycle'],
    });
    expect(r.reruns).toEqual([]);
  });

  test('refuses an empty --project', async () => {
    const r = setup();
    await register(r);
    expect(await routeToProject(['status', '--project='], r.deps)).toEqual({
      code: 2,
    });
    expect(r.f.errors.join()).toContain('--project needs a project id');
  });

  test('warns when two projects share a session team, and counts neither twice', async () => {
    const r = setup();
    await register(r);
    r.f.seats.a = { team: 'same', roles: ['a-1'] };
    r.f.seats.b = { team: 'same', roles: ['b-1'] };
    r.deps.repoOf = () => 'acme/a';
    await routeToProject(['recycle'], r.deps);
    expect(r.reruns[0]?.env.FACTORY_SIBLING_BUILDERS).toBe('[]');
    expect(r.f.errors.join()).toContain('share the session team "same"');
  });

  test('refuses a command for a project whose session team an earlier project has', async () => {
    const r = setup();
    await register(r);
    r.f.seats.a = { team: 'same', roles: ['a-1'] };
    r.f.seats.b = { team: 'same', roles: ['b-1'] };
    expect(
      await routeToProject(['send', '--project', 'b', 'lead', 'hi'], r.deps),
    ).toEqual({ code: 1 });
    expect(r.reruns).toEqual([]);
    expect(r.f.errors.join()).toContain(
      'b is not run: a, which comes first, has its session team "same"',
    );
    // The earlier project still runs.
    expect(
      await routeToProject(['send', '--project', 'a', 'lead', 'hi'], r.deps),
    ).toEqual({ code: 7 });
  });

  test('refuses a command that names no project', async () => {
    const r = setup();
    await register(r);
    r.deps.env = { FACTORY_HOME: r.root };
    expect(await routeToProject(['send', 'lead', 'hi'], r.deps)).toEqual({
      code: 2,
    });
    expect(r.f.errors.join()).toContain('name one with --project <id>');
    expect(r.reruns).toEqual([]);
  });

  test('shows the status of every project, each line with its project', async () => {
    const r = setup();
    await register(r);
    expect(await routeToProject(['status'], r.deps)).toEqual({ code: 0 });
    expect(r.f.ran.map(({ command }) => command)).toEqual([
      ['factory', 'status'],
      ['factory', 'status'],
    ]);
    expect(r.f.lines).toEqual(['[a] ran for a', '[b] ran for b']);
  });

  test('shows one project when it is named', async () => {
    const r = setup();
    await register(r);
    expect(await routeToProject(['status', '--project', 'b'], r.deps)).toEqual({
      code: 7,
    });
    expect(r.f.ran).toEqual([]);
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('b');
  });

  test('defaults commands including status to the caller seat project and still allows --project to override', async () => {
    const r = setup();
    await register(r);
    const seatA = 'a0000000-0000-4000-8000-000000000011';
    const seatB = 'b0000000-0000-4000-8000-000000000022';
    for (const [id, agent] of [
      ['a', seatA],
      ['b', seatB],
    ] as const) {
      const home = join(r.root, 'projects', id);
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(home, 'roster.md'),
        `## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | ${agent} | Claude Opus 5.5 |\n`,
      );
    }

    // Seat identified only by PASEO_AGENT_ID (no FACTORY_PROJECT_ID) defaults status, send, and config to its project.
    r.deps.env = { FACTORY_HOME: r.root, PASEO_AGENT_ID: seatB };
    expect(await routeToProject(['status'], r.deps)).toEqual({ code: 7 });
    expect(r.f.ran).toEqual([]);
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('b');

    r.reruns.length = 0;
    expect(await routeToProject(['config', 'show'], r.deps)).toEqual({
      code: 7,
    });
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('b');

    r.reruns.length = 0;
    expect(await routeToProject(['send', 'lead', 'hi'], r.deps)).toEqual({
      code: 7,
    });
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('b');

    // --project overrides both PASEO_AGENT_ID and FACTORY_PROJECT_ID.
    r.reruns.length = 0;
    expect(await routeToProject(['--project', 'a', 'status'], r.deps)).toEqual({
      code: 7,
    });
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('a');

    r.reruns.length = 0;
    r.deps.env = {
      FACTORY_HOME: r.root,
      FACTORY_PROJECT_ID: 'a',
      PASEO_AGENT_ID: seatA,
    };
    expect(await routeToProject(['status'], r.deps)).toEqual({ code: 7 });
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('a');
    r.reruns.length = 0;
    expect(
      await routeToProject(['config', 'show', '--project', 'b'], r.deps),
    ).toEqual({ code: 7 });
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('b');
  });

  test('fails closed on ambiguous or unreadable seat state instead of falling through to repo or status fan-out', async () => {
    const r = setup();
    await register(r);
    const shared = 'a0000000-0000-4000-8000-000000000099';
    const roster = (id: string) =>
      `## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | ${id} | Claude Opus 5.5 |\n`;
    for (const id of ['a', 'b']) {
      const home = join(r.root, 'projects', id);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'roster.md'), roster(shared));
    }
    r.deps.env = { FACTORY_HOME: r.root, PASEO_AGENT_ID: shared };
    r.deps.repoOf = () => 'acme/b';

    // Ambiguous seat: both status and send exit 2 with no fan-out and no rerun.
    expect(await routeToProject(['status'], r.deps)).toEqual({ code: 2 });
    expect(r.f.ran).toEqual([]);
    expect(r.reruns).toEqual([]);
    expect(r.f.errors.join('\n')).toContain(
      'seated in more than one project (a, b)',
    );

    r.f.errors.length = 0;
    expect(await routeToProject(['send', 'lead', 'hi'], r.deps)).toEqual({
      code: 2,
    });
    expect(r.reruns).toEqual([]);
    expect(r.f.errors.join('\n')).toContain('name one with --project <id>');

    // Unreadable/symlinked seat file in project b: status and send still fail closed.
    writeFileSync(join(r.root, 'projects', 'b', 'roster.md'), 'missing');
    r.f.errors.length = 0;
    expect(await routeToProject(['status'], r.deps)).toEqual({ code: 2 });
    expect(r.f.ran).toEqual([]);
    expect(r.reruns).toEqual([]);
    expect(r.f.errors.join('\n')).toContain('could not read seat state for b');

    r.f.errors.length = 0;
    expect(await routeToProject(['send', 'lead', 'hi'], r.deps)).toEqual({
      code: 2,
    });
    expect(r.reruns).toEqual([]);
    expect(r.f.errors.join('\n')).toContain('could not read seat state for b');

    // Explicit --project still bypasses unreadable seat state for recovery.
    expect(await routeToProject(['--project', 'a', 'status'], r.deps)).toEqual({
      code: 7,
    });
    expect(r.reruns[0]?.env.FACTORY_PROJECT_ID).toBe('a');
  });

  test('leaves the project commands to the installation', async () => {
    const r = setup();
    await register(r);
    expect(
      await routeToProject(['stats', 'routing', '--project', 'a'], r.deps),
    ).toEqual({ argv: ['stats', 'routing', '--project', 'a'] });
    expect(await routeToProject(['stats', 'routing'], r.deps)).toEqual({
      argv: ['stats', 'routing'],
    });
    expect(await routeToProject(['project', 'list'], r.deps)).toEqual({
      argv: ['project', 'list'],
    });
    expect(
      await routeToProject(['models', '--since', '2026-12-10'], r.deps),
    ).toEqual({
      argv: ['models', '--since', '2026-12-10'],
    });
    expect(
      await routeToProject(['--project', 'a', 'models', '--json'], r.deps),
    ).toEqual({
      argv: ['models', '--project', 'a', '--json'],
    });
  });

  test("counts the other projects' sessions when it runs recycle or reviews", async () => {
    const r = setup();
    await register(r);
    r.f.seats.b = {
      team: 'team-b',
      roles: ['b-1'],
      reviewRoles: ['reviewer', 'security'],
    };
    r.deps.repoOf = () => 'acme/a';
    for (const verb of ['recycle', 'reviews']) {
      r.reruns.length = 0;
      await routeToProject([verb], r.deps);
      expect(r.reruns[0]?.env.FACTORY_SIBLING_BUILDERS).toBe(
        JSON.stringify([
          {
            team: 'team-b',
            roles: ['b-1'],
            reviewRoles: ['reviewer', 'security'],
          },
        ]),
      );
    }
  });
});

describe('the factory command in an installation with two projects', () => {
  const entryPoint = resolve(import.meta.dirname, '../factory.ts');
  const run = (home: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        entryPoint,
        ...args,
      ],
      {
        encoding: 'utf8',
        cwd: home,
        env: {
          PATH: process.env.PATH!,
          HOME: home,
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: join(home, 'product'),
          ...extra,
        },
      },
    );

  test('seats and messages two project leads from one installation', () => {
    const root = testTempDir('project-desks-');
    const shop = 'a0000000-0000-4000-8000-000000000001';
    const blog = 'b0000000-0000-4000-8000-000000000002';
    exampleProjectCheckout(join(root, 'product'));
    const blogHome = join(root, 'projects/blog');
    projectFixture(
      join(blogHome, 'product'),
      defaultProjectYaml()
        .replace('team: shop', 'team: blog')
        .replace('repo: acme/shop', 'repo: acme/blog'),
    );
    writeFileSync(
      registryPath(root),
      text(registryOf(entry('shop', { home: '.' }), entry('blog'))),
    );
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const deliveries = join(root, 'deliveries');
    const agents = [
      {
        id: shop,
        status: 'idle',
        provider: 'claude/claude-opus-5-5',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: blog,
        status: 'idle',
        provider: 'claude/claude-opus-5-5',
        labels: { team: 'blog', role: 'lead' },
      },
    ];
    standIn(
      join(bin, 'paseo'),
      `#!/bin/sh
case "$1" in
  ls) printf '%s\n' '${text(agents)}' ;;
  send) printf '%s %s\n' "$2" "$3" >> "$TEST_DELIVERIES" ;;
  *) exit 1 ;;
esac
`,
    );
    const command = (...args: string[]) =>
      run(root, args, {
        PATH: `${bin}:${process.env.PATH}`,
        TEST_DELIVERIES: deliveries,
      });
    for (const [project, lead] of [
      ['shop', shop],
      ['blog', blog],
    ] as const) {
      const assigned = command(
        '--project',
        project,
        'seat',
        'assign',
        'lead',
        lead,
      );
      expect(assigned.status, assigned.stderr).toBe(0);
      const sent = command(
        '--project',
        project,
        'send',
        'lead',
        'DECISION: review rollout',
      );
      expect(sent.status, sent.stdout + sent.stderr).toBe(0);
    }
    const refused = command(
      '--project',
      'blog',
      'seat',
      'assign',
      'lead',
      shop,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(
      'not live under that team role',
    );
    expect(readFileSync(join(root, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${shop} |`,
    );
    expect(readFileSync(join(blogHome, 'roster.md'), 'utf8')).toContain(
      `| Lead | ${blog} |`,
    );
    expect(readFileSync(deliveries, 'utf8').trim().split('\n')).toEqual([
      `${shop} [shop] DECISION: review rollout`,
      `${blog} [blog] DECISION: review rollout`,
    ]);
  });

  const setupTwoProjectSeats = (prefix: string) => {
    const root = testTempDir(prefix);
    const shopLead = 'a0000000-0000-4000-8000-000000000001';
    const blogLead = 'b0000000-0000-4000-8000-000000000002';
    const blogReviewer = 'c0000000-0000-4000-8000-000000000003';
    exampleProjectCheckout(join(root, 'product'));
    const blogHome = join(root, 'projects/blog');
    projectFixture(
      join(blogHome, 'product'),
      defaultProjectYaml()
        .replace('team: shop', 'team: blog')
        .replace('repo: acme/shop', 'repo: acme/blog')
        .replace('maxBuilderSessions: 12', 'maxBuilderSessions: 4'),
    );
    writeFileSync(
      registryPath(root),
      text(registryOf(entry('shop', { home: '.' }), entry('blog'))),
    );
    const roster = (lead: string) =>
      `# Factory roster\n\n## Roster\n| Role or slot | Current agent ID | Model |\n| --- | --- | --- |\n| Lead | ${lead} | Claude Opus 5.5 |\n`;
    writeFileSync(join(root, 'roster.md'), roster(shopLead));
    writeFileSync(join(blogHome, 'roster.md'), roster(blogLead));
    writeFileSync(
      join(blogHome, 'review-sessions.json'),
      text([{ agent: blogReviewer, status: 'active' }]),
    );
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const deliveries = join(root, 'deliveries');
    const agents = [
      {
        id: shopLead,
        status: 'idle',
        provider: 'claude/claude-opus-5-5',
        labels: { team: 'shop', role: 'lead' },
      },
      {
        id: blogLead,
        status: 'idle',
        provider: 'claude/claude-opus-5-5',
        labels: { team: 'blog', role: 'lead' },
      },
    ];
    standIn(
      join(bin, 'paseo'),
      `#!/bin/sh
case "$1" in
  ls) printf '%s\\n' '${text(agents)}' ;;
  send) printf '%s %s\\n' "$2" "$3" >> "$TEST_DELIVERIES" ;;
  *) exit 1 ;;
esac
`,
    );
    const taskEntry = resolve(import.meta.dirname, '../task.ts');
    const command = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
      run(root, args, {
        PATH: `${bin}:${process.env.PATH}`,
        TEST_DELIVERIES: deliveries,
        ...extra,
      });
    const taskCommand = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
      spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          taskEntry,
          ...args,
        ],
        {
          encoding: 'utf8',
          cwd: root,
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: root,
            FACTORY_HOME: root,
            FACTORY_PRODUCT_DIR: join(root, 'product'),
            ...extra,
          },
        },
      );
    return {
      root,
      blogHome,
      shopLead,
      blogLead,
      blogReviewer,
      deliveries,
      command,
      taskCommand,
    };
  };

  test.each([
    { project: 'shop', other: 'blog', max: 12, otherMax: 4 },
    { project: 'blog', other: 'shop', max: 4, otherMax: 12 },
  ] as const)(
    'defaults send, status and config for the $project seat via FACTORY_PROJECT_ID and lets --project override',
    ({ project, other, max, otherMax }) => {
      const f = setupTwoProjectSeats(`project-seat-env-${project}-`);
      const lead = project === 'shop' ? f.shopLead : f.blogLead;
      const env = { FACTORY_PROJECT_ID: project, PASEO_AGENT_ID: lead };

      const cfg = f.command(['config', 'show'], env);
      expect(cfg.status, cfg.stderr).toBe(0);
      expect(JSON.parse(cfg.stdout).maxBuilderSessions).toBe(max);

      const status = f.command(['status'], env);
      expect(status.status, status.stderr).toBe(0);
      expect(status.stdout).toContain(`at most ${max} across`);
      expect(status.stdout).not.toMatch(/^\[(shop|blog)\] /m);

      const sent = f.command(['send', 'lead', `own-${project}`], env);
      expect(sent.status, sent.stdout + sent.stderr).toBe(0);

      const overrideCfg = f.command(
        ['--project', other, 'config', 'show'],
        env,
      );
      expect(overrideCfg.status, overrideCfg.stderr).toBe(0);
      expect(JSON.parse(overrideCfg.stdout).maxBuilderSessions).toBe(otherMax);

      expect(readFileSync(f.deliveries, 'utf8').trim().split('\n')).toEqual([
        `${lead} [${project}] own-${project}`,
      ]);
    },
  );

  test.each([
    { project: 'shop', other: 'blog', max: 12 },
    { project: 'blog', other: 'shop', max: 4 },
  ] as const)(
    'defaults send, status and config for the $project seat via PASEO_AGENT_ID without FACTORY_PROJECT_ID and lets --project override',
    ({ project, other, max }) => {
      const f = setupTwoProjectSeats(`project-seat-roster-${project}-`);
      const lead = project === 'shop' ? f.shopLead : f.blogLead;
      const otherLead = other === 'shop' ? f.shopLead : f.blogLead;
      const env = { PASEO_AGENT_ID: lead };

      const cfg = f.command(['config', 'show'], env);
      expect(cfg.status, cfg.stderr).toBe(0);
      expect(JSON.parse(cfg.stdout).maxBuilderSessions).toBe(max);

      const status = f.command(['status'], env);
      expect(status.status, status.stderr).toBe(0);
      expect(status.stdout).toContain(`at most ${max} across`);
      expect(status.stdout).not.toMatch(/^\[(shop|blog)\] /m);

      const sent = f.command(['send', 'lead', `own-${project}`], env);
      expect(sent.status, sent.stdout + sent.stderr).toBe(0);

      const overrideSend = f.command(
        ['--project', other, 'send', 'lead', `over-${other}`],
        env,
      );
      expect(
        overrideSend.status,
        overrideSend.stdout + overrideSend.stderr,
      ).toBe(0);

      expect(readFileSync(f.deliveries, 'utf8').trim().split('\n')).toEqual([
        `${lead} [${project}] own-${project}`,
        `${otherLead} [${other}] over-${other}`,
      ]);
    },
  );

  test('defaults config for an active reviewer seat and crewmill-task via PASEO_AGENT_ID without FACTORY_PROJECT_ID', () => {
    const f = setupTwoProjectSeats('project-seat-reviewer-task-');

    const reviewerCfg = f.command(['config', 'show'], {
      PASEO_AGENT_ID: f.blogReviewer,
    });
    expect(reviewerCfg.status, reviewerCfg.stderr).toBe(0);
    expect(JSON.parse(reviewerCfg.stdout).maxBuilderSessions).toBe(4);

    const blogNote = f.taskCommand(['note', 'pr:7', 'blog seat note'], {
      FACTORY_AGENT_ROLE: 'lead',
      PASEO_AGENT_ID: f.blogLead,
    });
    expect(blogNote.status, blogNote.stderr).toBe(0);
    expect(readFileSync(join(f.blogHome, 'events.jsonl'), 'utf8')).toContain(
      'blog seat note',
    );
    expect(existsSync(join(f.root, 'events.jsonl'))).toBe(false);

    const shopOverride = f.taskCommand(
      ['--project', 'shop', 'note', 'pr:8', 'shop override note'],
      { FACTORY_AGENT_ROLE: 'lead', PASEO_AGENT_ID: f.blogLead },
    );
    expect(shopOverride.status, shopOverride.stderr).toBe(0);
    expect(readFileSync(join(f.root, 'events.jsonl'), 'utf8')).toContain(
      'shop override note',
    );
  });

  test('local decision search scopes accepted answers to one active desk', () => {
    const f = setupTwoProjectSeats('project-decision-search-');
    const search = ['decision-search', 'shipping'];
    const blog = ['--project', 'blog', ...search];
    const lead = { PASEO_AGENT_ID: f.blogLead, FACTORY_AGENT_ROLE: 'lead' };
    const ambiguous = f.command(search);
    expect(ambiguous.status).toBe(2);
    expect(ambiguous.stderr).toContain('name one with --project');
    for (const denied of [
      f.command(blog, { ...lead, FACTORY_AGENT_ROLE: 'backend-a' }),
      f.command(blog, { ...lead, PASEO_AGENT_ID: f.shopLead }),
    ]) {
      expect(denied.status).toBe(2);
      expect(denied.stderr).toContain('owner shell or current lead session');
      expect(denied.stdout).toBe('');
    }

    function answer(
      id: string,
      value: string,
      by = 'lead:db9944b3',
      relayed = false,
    ) {
      const subject = 'ask:' + id;
      return [
        {
          subject,
          op: 'ask',
          by: 'platform:b1b75648',
          fields: {
            for: relayed ? 'owner' : 'lead',
            question: 'Shipping date?',
            answer_kind: 'text',
          },
        },
        {
          subject,
          op: 'resolve',
          by,
          fields: { answer: value, ...(relayed ? { relayed: true } : {}) },
        },
      ];
    }
    function log(home: string, events: object[]) {
      writeFileSync(
        join(home, 'events.jsonl'),
        events
          .map((event, i) =>
            JSON.stringify({
              v: 1,
              ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i))
                .toISOString()
                .replace('.000', ''),
              ...event,
            }),
          )
          .join('\n') + '\n',
      );
    }
    const [opening, lateAnswer] = answer('spanning', 'answered after the cut');
    const friday = 'Friday\n\x1b[31m\u009b\u202e\u{e0067}';
    log(f.root, answer('sibling', 'private'));
    log(f.blogHome, [
      ...answer('old', 'retired'),
      opening!,
      {
        op: 'repository',
        by: 'collector:repository',
        subject: 'collector:repository',
        fields: { id: 1, slug: 'acme/blog', cut: '2026-01-01T00:00:02Z' },
      },
      lateAnswer!,
      ...answer('denied', 'unauthorized', 'platform:b1b75648'),
      ...answer('ship', friday),
    ]);
    for (const result of [f.command(blog), f.command(search, lead)]) {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('ask:spanning');
      expect(result.stdout).not.toContain('\x1b');
      expect(result.stdout).not.toContain('\u009b');
      expect(result.stdout).not.toContain('\u202e');
      expect(result.stdout).not.toContain('\u{e0067}');
      expect(JSON.parse(result.stdout)).toMatchObject({
        reference: 'ask:ship',
        answer: friday,
        status: 'active',
        by: 'lead:db9944b3',
        via: 'direct',
      });
    }
    expect(
      f.command(['--project', 'blog', 'decision-search', 'FRIDAY']).stdout,
    ).toContain('ask:ship');
    log(f.blogHome, answer('forwarded', 'Tuesday', 'lead:db9944b3', true));
    // Keep Git available for project selection but hide the installed key ref.
    standIn(
      join(f.root, 'bin', 'git'),
      `#!/bin/sh
if [ "$*" = "rev-parse --verify origin/main" ]; then exit 1; fi
PATH=\${PATH#*:} exec git "$@"
`,
    );
    const missingKeys = f.command(blog);
    expect(missingKeys.stderr).toContain('Cannot verify signed owner answers');
    expect(JSON.parse(missingKeys.stdout)).toMatchObject({
      reference: 'ask:forwarded',
      via: 'lead-relay',
      status: 'active',
    });
    log(
      f.blogHome,
      Array.from({ length: 12 }, (_, index) =>
        answer('reply-' + index, 'Monday', 'lead:00000000'),
      ).flat(),
    );
    const latest = f.command(blog);
    expect(latest.status, latest.stderr).toBe(0);
    const rows = latest.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(10);
    expect(rows[0]).toMatchObject({
      reference: 'ask:reply-11',
      via: 'owner-shell',
    });
    expect(rows[9].reference).toBe('ask:reply-2');
    log(f.blogHome, [
      {
        op: 'repository',
        by: 'collector:repository',
        subject: 'collector:repository',
        fields: { id: 2, slug: 'acme/shop' },
      },
      ...answer('wrong', 'outside'),
    ]);
    const mismatch = f.command(blog);
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stdout).toBe('');
  });

  test('refuses send, config and crewmill-task from the owner shell without --project', () => {
    const f = setupTwoProjectSeats('project-owner-shell-');
    for (const args of [
      ['send', 'lead', 'owner-hi'],
      ['config', 'show'],
    ]) {
      const refused = f.command(args);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain('(shop, blog)');
      expect(refused.stderr).toContain('name one with --project <id>');
    }
    const refusedTask = f.taskCommand(['note', 'pr:9', 'owner-note'], {
      FACTORY_AGENT_ROLE: 'lead',
    });
    expect(refusedTask.status).toBe(2);
    expect(refusedTask.stderr).toContain('(shop, blog)');
    expect(refusedTask.stderr).toContain('name one with --project <id>');
  });

  test('a second project initializes seat state without a legacy brief so recycle plans its seats', () => {
    const root = testTempDir('project-seat-init-');
    const blogLead = 'b0000000-0000-4000-8000-000000000002';
    const blogProjectId = 'prj_b1b2c3d4e5f60708';
    exampleProjectCheckout(join(root, 'product'));
    const blogHome = join(root, 'projects/blog');
    const blogCheckout = join(blogHome, 'product');
    projectFixture(
      blogCheckout,
      defaultProjectYaml()
        .replace('team: shop', 'team: blog')
        .replace('repo: acme/shop', 'repo: acme/blog')
        .replace('paseoProject: shop', 'paseoProject: blog')
        .replace(/paseoProjectId: \S+/, `paseoProjectId: ${blogProjectId}`)
        .replace('prefix: shop', 'prefix: blog')
        .replace('shop-export-*', 'blog-export-*'),
    );
    mkdirSync(join(blogCheckout, '.superpowers/program/handover'), {
      recursive: true,
    });
    writeFileSync(
      registryPath(root),
      text(registryOf(entry('shop', { home: '.' }), entry('blog'))),
    );
    writeFileSync(
      join(blogHome, 'events.jsonl'),
      `${text({
        v: 1,
        ts: '2026-12-17T22:00:00Z',
        by: 'collector:github',
        op: 'set',
        subject: 'issue:42',
        state: 'open',
        fields: { task_role: 'backend', wave: 'factory' },
      })}\n`,
    );
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const agents = [
      {
        id: blogLead,
        status: 'idle',
        provider: 'claude/claude-opus-5-5',
        labels: { team: 'blog', role: 'lead' },
      },
    ];
    const inspected = {
      Id: blogLead,
      Name: 'lead',
      Mode: 'auto',
      Model: 'claude-opus-5-5',
      Cwd: blogCheckout,
      Archived: false,
      CreatedAt: '2026-12-17T20:00:00Z',
      UpdatedAt: '2026-12-17T22:00:00Z',
      LastUsage: {},
    };
    const issue = {
      number: 42,
      title: 'Initialize blog seats',
      state: 'open',
      body: '',
      labels: [{ name: 'role:backend' }, { name: 'wave:factory' }],
    };
    standIn(
      join(bin, 'paseo'),
      `#!/bin/sh
case "$1" in
  project) printf '%s\n' '${text([{ projectId: blogProjectId, name: 'blog' }])}' ;;
  permit) [ "$2" = ls ] || exit 1; printf '[]\n' ;;
  ls) printf '%s\n' '${text(agents)}' ;;
  inspect) printf '%s\n' '${text(inspected)}' ;;
  *) exit 1 ;;
esac
`,
    );
    standIn(
      join(bin, 'gh'),
      `#!/bin/sh
case "$*" in
  *"/issues/42"*) printf '%s\n' '${text(issue)}' ;;
  *"/pulls?"*) printf '[]\n' ;;
  *) exit 1 ;;
esac
`,
    );
    const store = join(root, 'paseo');
    mkdirSync(join(store, 'agents'), { recursive: true });
    const command = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
      run(root, args, {
        PATH: `${bin}:${process.env.PATH}`,
        PASEO_HOME: store,
        FACTORY_SCRATCH: join(root, 'scratch'),
        ...extra,
      });

    expect(
      command(['--project', 'blog', 'seat', 'assign', 'lead', blogLead]).status,
    ).toBe(0);
    // Before seat init: recycle refuses with DOUBT.
    const before = command(['--project', 'blog', 'recycle', '--dry'], {
      FACTORY_RECYCLE: 'dry',
    });
    expect(before.status, before.stderr).toBe(0);
    expect(before.stdout).toContain(
      'DOUBT: private factory seat state must be initialized',
    );
    expect(before.stdout).not.toContain('DRY: would start');

    // Initialize seat state with no legacy program.
    const init = command(['--project', 'blog', 'seat', 'init']);
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toContain('initialized private factory seat state');
    expect(
      JSON.parse(readFileSync(join(blogHome, 'seat-state.json'), 'utf8')),
    ).toEqual({ version: 1, decisions: [] });

    // After seat init: recycle plans the second project's seats (and does not refuse).
    const after = command(['--project', 'blog', 'recycle', '--dry'], {
      FACTORY_RECYCLE: 'dry',
    });
    expect(after.status, after.stderr).toBe(0);
    expect(after.stdout).not.toContain('DOUBT:');
    expect(after.stdout).toContain(
      'waiting: backend-a: it has no session and issue 42 is ready',
    );
  });

  test('recycle refuses a placeholder Paseo project with DOUBT and exit 0, and notes the default mode when FACTORY_RECYCLE is unset', () => {
    const root = testTempDir('project-placeholder-');
    exampleProjectCheckout(join(root, 'product'));
    const draftHome = join(root, 'projects/draft');
    const draftCheckout = join(draftHome, 'product');
    projectFixture(
      draftCheckout,
      defaultProjectYaml()
        .replace('team: shop', 'team: draft')
        .replace('repo: acme/shop', 'repo: acme/draft')
        .replace(/paseoProjectId: \S+/, 'paseoProjectId: prj_0000000000000000'),
    );
    mkdirSync(join(draftCheckout, '.superpowers/program/handover'), {
      recursive: true,
    });
    writeFileSync(
      registryPath(root),
      text(registryOf(entry('shop', { home: '.' }), entry('draft'))),
    );
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const paseoCalls = join(root, 'paseo-calls');
    standIn(
      join(bin, 'paseo'),
      `#!/bin/sh
printf '%s\n' "$*" >> "$TEST_PASEO_CALLS"
exit 1
`,
    );
    const command = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
      run(root, args, {
        PATH: `${bin}:${process.env.PATH}`,
        TEST_PASEO_CALLS: paseoCalls,
        ...extra,
      });

    expect(command(['--project', 'draft', 'seat', 'init']).status).toBe(0);
    seedRepository(draftHome, 'acme/draft');

    // Unset FACTORY_RECYCLE: explains the mode came from the default, not the installation.
    const defaulted = command(['--project', 'draft', 'recycle', '--dry']);
    expect(defaulted.status, defaulted.stderr).toBe(0);
    expect(defaulted.stdout).toContain('FACTORY_RECYCLE is unset');
    expect(defaulted.stdout).toContain('not from the installation');

    // Enabled recycle on placeholder paseoProjectId: refuses with DOUBT, exit 0, and starts nothing.
    const refused = command(['--project', 'draft', 'recycle'], {
      FACTORY_RECYCLE: 'on',
    });
    expect(refused.status, refused.stderr).toBe(0);
    expect(refused.stdout).toContain(
      'DOUBT: product.paseoProjectId (prj_0000000000000000) is a placeholder',
    );
    expect(existsSync(paseoCalls)).toBe(false);
  });

  test('lists, orders and serves each project from its own home', () => {
    const root = testTempDir('projects-real-');
    exampleProjectCheckout(join(root, 'product'));
    // A second project has a session team of its own (sharedTeam).
    exampleProjectCheckout(
      join(root, 'projects/blog/product'),
      ownTeam('blog'),
    );
    writeFileSync(
      registryPath(root),
      text({
        version: 1,
        projects: [
          { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
          {
            id: 'blog',
            repo: 'acme/blog',
            home: 'projects/blog',
            enabled: true,
          },
        ],
      }),
    );
    const listed = run(root, ['project', 'list']);
    expect(listed.status).toBe(0);
    expect(listed.stdout).toBe(
      `1. shop acme/shop enabled home=${root}\n2. blog acme/blog enabled home=${join(root, 'projects/blog')}\n`,
    );
    const each = run(root, [
      'project',
      'each',
      '--',
      'sh',
      '-c',
      'echo "$FACTORY_PROJECT_ID $FACTORY_HOME $FACTORY_PRODUCT_DIR"',
    ]);
    expect(each.status).toBe(0);
    expect(each.stdout).toBe(
      `[shop] shop ${root} ${join(root, 'product')}\n[blog] blog ${join(root, 'projects/blog')} ${join(root, 'projects/blog/product')}\n`,
    );
    const ordered = run(root, ['project', 'order', 'blog', 'shop']);
    expect(ordered.status).toBe(0);
    expect(
      readFileSync(registryPath(root), 'utf8').indexOf('"blog"'),
    ).toBeLessThan(readFileSync(registryPath(root), 'utf8').indexOf('"shop"'));
    // The status of every project, then of one.
    const status = run(root, ['status']);
    expect(status.status, status.stderr).toBe(0);
    const lines = status.stdout.trim().split('\n');
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.every((line) => /^\[(shop|blog)\] /.test(line))).toBe(true);
    expect(lines.some((line) => line.startsWith('[blog] '))).toBe(true);
    expect(lines.some((line) => line.startsWith('[shop] '))).toBe(true);
    const one = run(root, ['status', '--project', 'blog']);
    expect(one.status, one.stderr).toBe(0);
    expect(one.stdout).not.toMatch(/\[shop\]/);
    const refused = run(root, ['status', '--project', 'nope']);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('the projects are blog, shop');
    // A folder that belongs to no project, with a home that is not one either.
    const lost = run(root, ['roster'], {
      FACTORY_INSTALLATION_HOME: root,
      FACTORY_HOME: join(root, 'elsewhere'),
    });
    expect(lost.status).toBe(2);
    expect(lost.stderr).toContain('name one with --project <id>');
  });
});

describe('crewmill-task in an installation with two projects and no project at its root', () => {
  const task = resolve(import.meta.dirname, '../task.ts');
  test('writes to the project it is told, before any project is loaded', () => {
    const root = testTempDir('projects-task-');
    for (const id of ['a', 'b'])
      exampleProjectCheckout(
        join(root, 'projects', id, 'product'),
        id === 'b' ? ownTeam('b') : undefined,
      );
    writeFileSync(
      registryPath(root),
      text({
        version: 1,
        projects: [
          { id: 'a', repo: 'acme/a', home: 'projects/a', enabled: true },
          { id: 'b', repo: 'acme/b', home: 'projects/b', enabled: true },
        ],
      }),
    );
    const run = (args: string[]) =>
      spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          task,
          ...args,
        ],
        {
          encoding: 'utf8',
          cwd: root,
          // What the command wrapper sets: the installation as the one project.
          env: {
            PATH: process.env.PATH!,
            HOME: root,
            FACTORY_HOME: root,
            FACTORY_PRODUCT_DIR: join(root, 'product'),
            FACTORY_AGENT_ROLE: 'lead',
            PASEO_AGENT_ID: 'a1b2c3d4-0000-4000-8000-000000000001',
          },
        },
      );
    const noted = run(['note', 'pr:5', 'a note for b', '--project', 'b']);
    expect(noted.status, noted.stderr).toBe(0);
    const log = (id: string) => join(root, 'projects', id, 'events.jsonl');
    expect(readFileSync(log('b'), 'utf8')).toContain('a note for b');
    expect(existsSync(log('a'))).toBe(false);
    const refused = run(['note', 'pr:5', 'no project']);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('name one with --project <id>');
    expect(existsSync(log('a'))).toBe(false);
  });
});

describe('the jobs of an installation with several projects', () => {
  const scripts = resolve(import.meta.dirname, '..');
  // What each job's script does first: load the bootstrap, then fan out.
  const job = (root: string) => {
    const file = join(root, 'probe.sh');
    writeFileSync(
      file,
      `#!/usr/bin/env bash
set -euo pipefail
. ${JSON.stringify(join(scripts, 'project-env.sh'))}
fan_out_projects ${JSON.stringify(scripts)} "\${BASH_SOURCE[0]}" "$@"
echo "ran \${FACTORY_PROJECT_ID:-single} \${FACTORY_HOME} app=\${FACTORY_INSTALLATION_HOME:-none} args=$*"
if [ "\${FACTORY_PROJECT_ID:-}" = broken ]; then exit 4; fi
`,
    );
    return file;
  };
  const start = (root: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync('bash', [job(root), 'one', 'two'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH!,
        HOME: root,
        FACTORY_HOME: root,
        ...extra,
      },
    });

  test('runs once, as before, without a registry', () => {
    const root = testTempDir('projects-job-single-');
    const result = start(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`ran single ${root} app=none args=one two\n`);
  });

  test('runs once for each enabled project, in order, and goes on after a failure', () => {
    const root = testTempDir('projects-job-many-');
    writeFileSync(
      registryPath(root),
      text({
        version: 1,
        projects: [
          { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
          {
            id: 'broken',
            repo: 'acme/broken',
            home: 'projects/broken',
            enabled: true,
          },
          { id: 'off', repo: 'acme/off', home: 'projects/off', enabled: false },
          {
            id: 'blog',
            repo: 'acme/blog',
            home: 'projects/blog',
            enabled: true,
          },
        ],
      }),
    );
    const result = start(root);
    expect(result.status).toBe(4);
    expect(result.stdout).toBe(
      [
        `[shop] ran shop ${root} app=${root} args=one two`,
        `[broken] ran broken ${join(root, 'projects/broken')} app=${root} args=one two`,
        `[blog] ran blog ${join(root, 'projects/blog')} app=${root} args=one two`,
        '',
      ].join('\n'),
    );
    expect(result.stderr).toContain('[broken] exited with status 4');
  });

  test("runs a project's own run once, without fanning out again", () => {
    const root = testTempDir('projects-job-own-');
    writeFileSync(
      registryPath(root),
      text({
        version: 1,
        projects: [{ id: 'shop', repo: 'acme/shop', home: '.', enabled: true }],
      }),
    );
    const result = start(root, {
      FACTORY_PROJECT_ID: 'shop',
      FACTORY_INSTALLATION_HOME: root,
    });
    expect(result.stdout).toBe(`ran shop ${root} app=${root} args=one two\n`);
  });
});

describe('the registry under concurrent and hostile use', () => {
  const entryPoint = resolve(import.meta.dirname, '../factory.ts');

  test('keeps every project when several are added at once', async () => {
    const root = testTempDir('projects-race-');
    const env = {
      PATH: process.env.PATH!,
      HOME: root,
      FACTORY_HOME: root,
    };
    const add = (id: string) =>
      new Promise<number | null>((done) => {
        const child = spawn(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            entryPoint,
            'project',
            'add',
            id,
            `acme/${id}`,
          ],
          { env, stdio: 'ignore' },
        );
        child.on('close', done);
      });
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    expect(await Promise.all(ids.map(add))).toEqual(ids.map(() => 0));
    expect(
      readRegistry(root)!
        .projects.map(({ id }) => id)
        .sort(),
    ).toEqual(ids);
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual(
      [],
    );
  });

  test('never writes the real factory home under a test', () => {
    const real = join(userInfo().homedir, FACTORY_HOME);
    expect(() =>
      mutateRegistry(
        real,
        () => {
          throw new Error('not reached');
        },
        { VITEST: 'true' },
      ),
    ).toThrow(/real factory home/);
    expect(() => claimCollectStart(real, { VITEST: 'true' })).toThrow(
      /real factory home/,
    );
  });

  test('refuses it as well when the caller passes a thin environment, or a folder inside it', () => {
    const real = join(userInfo().homedir, FACTORY_HOME);
    const never = () => {
      throw new Error('not reached');
    };
    expect(() => mutateRegistry(real, never, {})).toThrow(/real factory home/);
    expect(() =>
      mutateRegistry(join(real, 'projects', 'x'), never, {}),
    ).toThrow(/real factory home/);
  });

  test('refuses the home of a named installation under the real home', () => {
    const named = join(userInfo().homedir, '.local/share/crewmill-demo');
    const never = () => {
      throw new Error('not reached');
    };
    expect(() => mutateRegistry(named, never, {})).toThrow(/real factory home/);
    expect(() =>
      mutateRegistry(
        installationRoot({ FACTORY_INSTALLATION: 'demo' }),
        never,
        {},
      ),
    ).toThrow(/real factory home/);
  });

  test('refuses writes to a retired installation missing from the example declaration', () => {
    const home = testTempDir('retired-project-home-');
    const root = join(home, '.local/share/retired-installation');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'events.jsonl'), '');
    writeFileSync(join(root, 'state.json'), '{}');
    const change = vi.fn();
    vi.stubEnv('HOME', home);
    try {
      expect(() => mutateRegistry(root, change, {})).toThrow(
        /real factory home/,
      );
      expect(change).not.toHaveBeenCalled();
      expect(existsSync(registryPath(root))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('refuses a missing folder under a link that leads to the real factory home', () => {
    const real = join(userInfo().homedir, FACTORY_HOME);
    const link = join(testTempDir('projects-link-'), 'link');
    symlinkSync(real, link);
    expect(() =>
      mutateRegistry(
        join(link, 'not-yet', 'there'),
        () => {
          throw new Error('not reached');
        },
        {},
      ),
    ).toThrow(/real factory home/);
  });

  test('refuses a first project that is disabled, which would serve none', async () => {
    const root = testTempDir('projects-disabled-first-');
    const f = fake(root);
    expect(
      await projectCommand(['add', 'a', 'acme/a', '--disabled'], f.deps),
    ).toBe(1);
    expect(f.errors.join()).toContain('no enabled project');
    expect(existsSync(registryPath(root))).toBe(false);
  });
});

describe('the other projects whose builders count', () => {
  const registry = registryOf(
    entry('a'),
    entry('b'),
    entry('c', { enabled: false }),
    entry('d', { enabled: false }),
  ) as Registry;
  const seats: Record<string, { team: string; roles: string[] }> = {
    a: { team: 'ta', roles: ['a-1'] },
    b: { team: 'tb', roles: ['b-1'] },
    c: { team: 'tc', roles: ['c-1'] },
  };
  const count = (self: string) => {
    const errors: string[] = [];
    const siblings = siblingBuilders(
      registry,
      registry.projects.find(({ id }) => id === self)!,
      {
        root: '/factory',
        seatsOf: (checkout) => seats[checkout.split('/').slice(-2)[0]!] ?? null,
        err: (line) => errors.push(line),
      },
    );
    return { siblings, errors };
  };

  test("include a disabled project's builders, which may still run, and skip one that cannot be read without a word", () => {
    const { siblings, errors } = count('a');
    expect(siblings.map(({ team }) => team)).toEqual(['tb', 'tc']);
    expect(errors).toEqual([]);
  });

  test('say so when an enabled project cannot be read', () => {
    delete seats.b;
    const { siblings, errors } = count('a');
    expect(siblings.map(({ team }) => team)).toEqual(['tc']);
    expect(errors.join()).toContain('b could not be read');
    seats.b = { team: 'tb', roles: ['b-1'] };
  });
});

describe('the settings of a project that counts towards the cap', () => {
  test('are read from the reviewed file, with the team and every builder and review role', () => {
    const seats = reviewedSeats(exampleProjectCheckout(testTempDir('seats-')));
    expect(seats?.team).toBe('shop');
    // Twelve seats, and each one's second session.
    expect(seats?.roles).toHaveLength(24);
    expect(seats?.roles).toContain('backend-a');
    expect(seats?.roles).toContain('backend-a-2');
    expect(seats?.reviewRoles).toEqual(['reviewer', 'security']);
  });

  test('are not read from a folder that is not a project checkout', () => {
    expect(reviewedSeats(testTempDir('seats-none-'))).toBeNull();
  });

  test("give the session limits `project cap` checks, after the installation's operating settings (issue 266)", () => {
    const root = testTempDir('limits-');
    const checkout = exampleProjectCheckout(join(root, 'product'));
    const before = reviewedLimits(checkout, root);
    expect(before).toEqual({
      maxBuilderSessions: 12,
      reviewSessions: expect.objectContaining({
        g5: expect.any(Number),
        g6: expect.any(Number),
      }),
    });
    writeFileSync(
      operationsPath(root, 'acme/shop'),
      JSON.stringify({ version: 1, current: { maxBuilderSessions: 8 } }),
    );
    expect(reviewedLimits(checkout, root)).toEqual({
      ...before,
      maxBuilderSessions: 8,
    });
    expect(reviewedLimits(testTempDir('limits-none-'), root)).toBeNull();
  });
});

describe('the teams whose sessions the usage projection learns from (product issue 4986)', () => {
  test('are read from the reviewed file: the team and its standing seats', () => {
    expect(reviewedTeam(exampleProjectCheckout(testTempDir('team-')))).toEqual({
      team: 'shop',
      standing: [
        'lead',
        'alpha-lead',
        'reviewer',
        'security',
        'g5-alpha',
        'g5-alpha-2',
      ],
    });
    expect(reviewedTeam(testTempDir('team-none-'))).toBeNull();
  });

  test("are the registry's projects' teams, so a session of a team outside the installation is left out", () => {
    const root = testTempDir('projects-teams-real-');
    exampleProjectCheckout(join(root, 'product'));
    exampleProjectCheckout(join(root, 'projects/blog/product'), (settings) => {
      (settings.project as { team: string }).team = 'blog';
      settings.reportOnlyRoles = ['blog-lead'];
    });
    writeFileSync(
      registryPath(root),
      text({
        version: 1,
        projects: [
          { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
          {
            id: 'blog',
            repo: 'acme/blog',
            home: 'projects/blog',
            enabled: false,
          },
          // Its settings cannot be read: it adds no team.
          {
            id: 'gone',
            repo: 'acme/gone',
            home: 'projects/gone',
            enabled: true,
          },
        ],
      }),
    );
    const own = { team: 'shop', standing: ['lead'] };
    const env = { FACTORY_INSTALLATION_HOME: root };
    // The project the collect tick serves comes first, as its loaded
    // settings say; a disabled project's sessions may still run and spend.
    const teams = installationProjectTeams(own, env);
    expect(teams).toEqual([own, { team: 'blog', standing: ['blog-lead'] }]);
    const session = (id: string, team: string, role: string) => ({
      id: `${id}-0000-0000-0000-000000000000`,
      provider: 'claude/claude-opus-5-5',
      status: 'running',
      labels: { team, role },
    });
    expect(
      factorySessions(
        [
          session('0123abcd', 'shop', 'backend-a'),
          session('1123abcd', 'blog', 'backend-a'),
          session('2123abcd', 'blog', 'blog-lead'),
          session('3123abcd', 'elsewhere', 'backend-a'),
        ],
        teams,
      ),
    ).toEqual({ claude: { 'backend-a': ['0123abcd', '1123abcd'] } });
    // Without a registry, or with one that cannot be read, the installation
    // is the one project.
    expect(
      installationProjectTeams(own, {
        FACTORY_INSTALLATION_HOME: testTempDir('none-'),
      }),
    ).toEqual([own]);
    writeFileSync(registryPath(root), 'not json');
    expect(installationProjectTeams(own, env)).toEqual([own]);
  });
});

describe('the repository a folder belongs to', () => {
  const folder = (url: string | null) => {
    const dir = testTempDir('origin-');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], {
        env: gitEnvironment(),
        stdio: 'ignore',
      });
    git('init', '--quiet');
    if (url) git('remote', 'add', 'origin', url);
    return dir;
  };

  test.each([
    ['https://github.com/acme/shop.git', 'acme/shop'],
    ['https://github.com/acme/shop', 'acme/shop'],
    ['https://x-access-token@github.com/acme/shop.git', 'acme/shop'],
    ['git@github.com:acme/shop.git', 'acme/shop'],
    ['ssh://git@github.com/acme/shop.git', 'acme/shop'],
  ])('reads %s', (url, repo) => {
    expect(originRepo(folder(url))).toBe(repo);
  });

  test.each([
    'https://evilgithub.com/acme/shop',
    'https://github.com.evil.example/acme/shop',
    'git@wrong.example:acme/shop.git',
    'https://example.com/github.com/acme/shop',
  ])('does not read %s', (url) => {
    expect(originRepo(folder(url))).toBeNull();
  });

  test('has none without a remote, and ignores GIT_DIR from the caller', () => {
    expect(originRepo(folder(null))).toBeNull();
    const other = folder('https://github.com/acme/other.git');
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, '.git');
    try {
      expect(originRepo(folder('https://github.com/acme/shop.git'))).toBe(
        'acme/shop',
      );
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe('what the installation shares and what a project keeps', () => {
  test('provider limits and usage go to the installation folder, the rest stays in the project', () => {
    const installation = testTempDir('shared-installation-');
    const home = join(installation, 'projects', 'shop');
    mkdirSync(home, { recursive: true });
    const paths = { root: home } as Paths;
    expect(sharedRoot(paths, {})).toBe(home);
    expect(sharedRoot(paths, { FACTORY_INSTALLATION_HOME: installation })).toBe(
      installation,
    );
    const shared = sharedRoot(paths, {
      FACTORY_INSTALLATION_HOME: installation,
    });
    refreshAccounts(
      shared,
      [
        {
          account: 'codex',
          until: new Date('2026-12-10T07:27:00Z'),
          seen: new Date('2026-12-10T06:50:00Z'),
          session: '8fd15195-9488-4d94-b796-e0ab1df207bb',
        },
      ],
      new Date('2026-12-10T07:00:00Z'),
    );
    expect(existsSync(capacityPath(installation))).toBe(true);
    expect(existsSync(capacityPath(home))).toBe(false);
    expect(existsSync(join(installation, 'capacity.lock'))).toBe(false);
  });
});

describe('the environment of a session the runner starts', () => {
  const pinned = (role: string) => {
    vi.stubEnv('FACTORY_PROJECT_ID', 'shop');
    try {
      return runArgs(role, '/p', 'N').filter((arg) =>
        arg.startsWith('FACTORY_PROJECT_ID='),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  };

  test('names the project for a builder and a reviewer', () => {
    expect(pinned('backend-a')).toEqual(['FACTORY_PROJECT_ID=shop']);
    expect(pinned('reviewer')).toEqual(['FACTORY_PROJECT_ID=shop']);
  });

  test('pins the desk to the project it serves', () => {
    expect(pinned('lead')).toEqual(['FACTORY_PROJECT_ID=shop']);
  });
});

describe('a notice to the desk from a job of one project', () => {
  const session = 'a0000000-0000-4000-8000-000000000001';
  const tell = () => {
    const sent: string[] = [];
    tellLiveSession(
      (cmd, args) => {
        if (cmd === 'paseo' && args[0] === 'ls')
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              {
                id: session,
                status: 'idle',
                labels: { team: PROJECT.team, role: ROLE_LABEL.lead },
              },
            ]),
          };
        sent.push(args[2]!);
        return { code: 0, stdout: '{}', stderr: '' };
      },
      null,
      'lead',
      'main is red',
      'queue',
      { session },
    );
    return sent;
  };

  test('names the project when the job runs for one of several', () => {
    vi.stubEnv('FACTORY_PROJECT_ID', 'shop');
    try {
      expect(tell()).toEqual(['[shop] main is red']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('is unchanged without a project', () => {
    vi.stubEnv('FACTORY_PROJECT_ID', '');
    try {
      expect(tell()).toEqual(['main is red']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the folder of a named installation', () => {
  test('is where its name puts it when no home is named, and the default one without a name', () => {
    expect(installationRoot({ HOME: '/h' })).toBe('/h/.local/share/crewmill');
    expect(installationRoot({ HOME: '/h', FACTORY_INSTALLATION: 'demo' })).toBe(
      '/h/.local/share/crewmill-demo',
    );
    expect(
      installationRoot({
        HOME: '/h',
        FACTORY_INSTALLATION: 'demo',
        FACTORY_HOME: '/elsewhere',
      }),
    ).toBe('/elsewhere');
    expect(() =>
      installationRoot({ HOME: '/h', FACTORY_INSTALLATION: '../x' }),
    ).toThrow(/installation name/);
  });
});

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { capacityPath, refreshAccounts } from '../capacity.ts';
import { sharedRoot, type Paths } from '../log.ts';
import { tellLiveSession } from '../mergify-landed.ts';
import { PROJECT } from '../project.ts';
import { runArgs } from '../recycle.ts';
import { ROLE_LABEL } from '../send.ts';
import { exampleProjectCheckout } from '../../testing/example-project.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  installationTeams,
  projectCommand,
  reviewedSeats,
  runForProjects,
  siblingBuilders,
  type ProjectDeps,
} from '../project-command.ts';
import { gitEnvironment, FACTORY_HOME } from '../project-bootstrap.ts';
import {
  originRepo,
  routeToProject,
  takeProjectFlag,
} from '../project-select.ts';
import {
  chooseProject,
  installationRoot,
  mutateRegistry,
  parseRegistry,
  projectEnv,
  readRegistry,
  registryPath,
  type Registry,
} from '../projects.ts';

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
});

function fake(root: string, env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const ran: { command: string[]; env: NodeJS.ProcessEnv }[] = [];
  const statuses: Record<string, number> = {};
  const seats: Record<string, { team: string; roles: string[] }> = {};
  const deps: ProjectDeps = {
    root,
    env,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    seatsOf: (checkout) => seats[checkout.split('/').slice(-2)[0]!] ?? null,
    exec: async (command, childEnv, line) => {
      ran.push({ command, env: childEnv });
      line(`ran for ${childEnv.FACTORY_PROJECT_ID}`, false);
      line('a problem', true);
      return statuses[childEnv.FACTORY_PROJECT_ID!] ?? 0;
    },
  };
  return { deps, lines, errors, ran, statuses, seats };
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

  test('names the session teams of the projects for the desk', async () => {
    const root = testTempDir('projects-teams-');
    const f = fake(root);
    for (const id of ['a', 'b'])
      await projectCommand(['add', id, `acme/${id}`], f.deps);
    const teams = installationTeams(
      { FACTORY_INSTALLATION_HOME: root },
      (checkout) => ({
        team: `team-${checkout.split('/').at(-2)}`,
        roles: [],
      }),
    );
    expect(teams).toEqual(['team-a', 'team-b']);
    expect(
      installationTeams({ FACTORY_INSTALLATION_HOME: testTempDir('none-') }),
    ).toEqual([]);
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

  test('leaves the project commands to the installation', async () => {
    const r = setup();
    await register(r);
    expect(await routeToProject(['project', 'list'], r.deps)).toEqual({
      argv: ['project', 'list'],
    });
  });

  test("counts the other projects' sessions when it runs recycle", async () => {
    const r = setup();
    await register(r);
    r.f.seats.b = { team: 'team-b', roles: ['b-1'] };
    r.deps.repoOf = () => 'acme/a';
    await routeToProject(['recycle'], r.deps);
    expect(r.reruns[0]?.env.FACTORY_SIBLING_BUILDERS).toBe(
      JSON.stringify([{ team: 'team-b', roles: ['b-1'] }]),
    );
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

  test('lists, orders and serves each project from its own home', () => {
    const root = testTempDir('projects-real-');
    exampleProjectCheckout(join(root, 'product'));
    exampleProjectCheckout(join(root, 'projects/blog/product'));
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
      exampleProjectCheckout(join(root, 'projects', id, 'product'));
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
            PASEO_AGENT_ID: '72895962-a7d7-470c-b115-f476fd1fc292',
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
  test('are read from the reviewed file, with the team and every builder role', () => {
    const seats = reviewedSeats(exampleProjectCheckout(testTempDir('seats-')));
    expect(seats?.team).toBe('shop');
    // Twelve seats, and each one's second session.
    expect(seats?.roles).toHaveLength(24);
    expect(seats?.roles).toContain('backend-a');
    expect(seats?.roles).toContain('backend-a-2');
  });

  test('are not read from a folder that is not a project checkout', () => {
    expect(reviewedSeats(testTempDir('seats-none-'))).toBeNull();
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

  test('does not pin the desk, which serves every project', () => {
    expect(pinned('lead')).toEqual([]);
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

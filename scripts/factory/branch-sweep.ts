// The hourly workspace job's opt-in branch pass (issue 598).
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { isEntryPoint } from './entry-point.ts';
import { gitEnvironment } from './project-bootstrap.ts';
import { RATE_FLOOR } from './github-reads.ts';
import { realRunner, type Runner } from './runner.ts';

type Sweep = {
  repo: string;
  slug: string;
  home: string;
  run: Runner;
  now: number;
  armed: boolean;
  remote: boolean;
  keep: string[];
  log: (line: string) => void;
};
type State = { cursor: string; listed: [string, string][] };
// At most 12 names, five REST reads each plus repository metadata, per hourly tick.
const batch = 12;
const headPrefix = 'refs/heads/';

function read(command: string, args: string[], run: Runner) {
  const result = run(command, args, { timeoutMs: 15000 });
  if (result.code !== 0) throw new Error(command + ' ' + args[0] + ' failed');
  return result.stdout.replace(/\n+$/, '');
}

// A disposable sender has no origin, tracking refs, hooks or repository URL
// rewrites. The receiver still reads its own config, so override it there too.
const guards = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
];
function deleteBranch(
  run: Runner,
  sender: string,
  target: string,
  name: string,
  sha: string,
  local: boolean,
) {
  const ref = headPrefix + name;
  const receive =
    'git -c receive.denyDeleteCurrent=refuse -c receive.denyCurrentBranch=refuse -c core.hooksPath=/dev/null -c gc.auto=0 receive-pack';
  const args = [
    ...guards,
    '-C',
    sender,
    ...(local
      ? ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always']
      : [
          '-c',
          'credential.helper=',
          '-c',
          'credential.helper=!gh auth git-credential',
        ]),
    'push',
    '--no-verify',
    '--porcelain',
    ...(local ? ['--receive-pack=' + receive] : []),
    '--force-with-lease=' + ref + ':' + sha,
    '--',
    target,
    ':' + ref,
  ];
  const result = run('git', args, { timeoutMs: 20000 });
  return (
    result.code === 0 &&
    result.stdout
      .split('\n')
      .some((line) => line.startsWith('-\t:' + ref + '\t'))
  );
}

function optional(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function busy(git: (...args: string[]) => string) {
  const names = new Set<string>();
  const entries = git('worktree', 'list', '--porcelain', '-z').split('\0\0');
  if (!entries[0]) throw new Error('empty worktree listing');
  for (const entry of entries) {
    if (!entry) continue;
    const fields = entry.split('\0');
    if (!fields[0].startsWith('worktree '))
      throw new Error('unreadable worktree');
    for (const field of fields)
      if (field.startsWith('branch refs/heads/'))
        names.add(field.slice(7 + headPrefix.length));

    if (
      !fields.includes('detached') &&
      !fields.some((field) => field.startsWith('branch refs/heads/'))
    )
      throw new Error('unknown worktree state');
    const dir = git(
      '-C',
      fields[0].slice(9),
      'rev-parse',
      '--absolute-git-dir',
    );
    const updates = optional(join(dir, 'rebase-merge/update-refs'));
    for (const line of updates?.split('\n') ?? [])
      if (line.startsWith(headPrefix)) names.add(line.slice(headPrefix.length));
    for (const file of [
      'rebase-merge/head-name',
      'rebase-apply/head-name',
      'BISECT_START',
    ]) {
      const branch = optional(join(dir, file))?.trimEnd();
      if (branch)
        names.add(
          branch.startsWith(headPrefix)
            ? branch.slice(headPrefix.length)
            : branch,
        );
    }
  }
  return names;
}

type Pull = {
  number: number;
  state: string;
  closed_at: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};

export function sweepBranches(d: Sweep) {
  const { repo, slug, home, run, log } = d;
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Error('invalid repository');
  const path = join(home, 'branch-sweep.json');
  const state: State = JSON.parse(
    optional(path) ?? '{"cursor":"","listed":[]}',
  );
  const previous = new Map(state.listed);
  const localRun: Runner = (cmd, args, opts) =>
    run(cmd, args, { ...opts, env: gitEnvironment() });
  const git = (...args: string[]) =>
    read('git', [...guards, '-C', repo, ...args], localRun);
  const api = (route: string) =>
    JSON.parse(read('gh', ['api', 'repos/' + slug + route], run));
  if (process.env.GH_HOST && process.env.GH_HOST !== 'github.com')
    throw new Error('unknown GitHub host');
  const { limit, remaining } = JSON.parse(
    read('gh', ['api', 'rate_limit'], run),
  ).resources.core;
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    !Number.isSafeInteger(remaining) ||
    (remaining - 5 * batch - 1) / limit < RATE_FLOOR
  ) {
    log('kept all branches: insufficient or unknown REST quota left');
    return;
  }
  const meta = api('');
  if (meta.full_name !== slug || !meta.default_branch)
    throw new Error('unknown default branch');
  const url = 'https://github.com/' + slug + '.git';
  const origin = git('remote', 'get-url', '--all', 'origin');
  if (
    ![
      url,
      url.slice(0, -4),
      'git@github.com:' + slug + '.git',
      'git@github.com:' + slug,
    ].includes(origin)
  )
    throw new Error('origin mismatch');
  const sender = mkdtempSync(join(home, 'branch-sender-'));
  try {
    const env: NodeJS.ProcessEnv = {
      ...gitEnvironment(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    delete env.GIT_CONFIG;
    delete env.GIT_TEMPLATE_DIR;
    const isolated: Runner = (command, args, opts) =>
      run(command, args, { ...opts, env });
    read('git', ['init', '--bare', '--template=', sender], isolated);
    const remoteGit = (...args: string[]) =>
      read(
        'git',
        [
          ...guards,
          '-C',
          sender,
          '-c',
          'credential.helper=!gh auth git-credential',
          'ls-remote',
          '--refs',
          url,
          ...args,
        ],
        isolated,
      );
    const refs = new Map<string, { local?: string; remote?: string }>();
    function add(lines: string, side: 'local' | 'remote') {
      for (const line of lines.split('\n').filter(Boolean)) {
        const [sha, ref, symref] = line.split('\t');
        if (
          symref ||
          !/^[a-f0-9]{40}$/.test(sha) ||
          !ref.startsWith(headPrefix) ||
          ref.includes('\ufffd')
        )
          throw new Error('invalid branch listing');
        const name = ref.slice(headPrefix.length);
        refs.set(name, { ...refs.get(name), [side]: sha });
      }
    }
    add(
      git(
        'for-each-ref',
        '--format=%(objectname)%09%(refname)%09%(symref)',
        'refs/heads/',
      ),
      'local',
    );
    add(remoteGit('refs/heads/*'), 'remote');
    // Seek by name so deleting earlier entries never skips the next page.
    const names = [...refs.keys()]
      .filter((name) => d.remote || refs.get(name)?.local)
      .sort();
    const start = names.findIndex((name) => name > state.cursor);
    const offset = Math.max(0, start);
    const page = names.slice(offset, offset + batch);
    const listed = new Map(state.listed.filter(([name]) => refs.has(name)));
    const inUse = busy(git);
    const deadline = Date.now() + 120000;
    let cursor = state.cursor;
    for (const name of page) {
      if (Date.now() > deadline) break;
      cursor = name;
      const { local, remote } = refs.get(name)!;
      const sha = local ?? remote!;
      const what = name + ' ' + sha;
      const keep = (why: string) => log('kept ' + what + ': ' + why);

      listed.delete(name);
      try {
        if (
          name === meta.default_branch ||
          /^(release|releases)([./_-]|$)/i.test(name) ||
          d.keep.includes(name)
        ) {
          keep('default, release or keep list');
          continue;
        }
        if (local && remote && local !== remote) {
          keep('local and remote differ: ' + remote);
          continue;
        }
        if (inUse.has(name)) {
          keep('worktree');
          continue;
        }
        const encoded = encodeURIComponent(name);
        if (remote) {
          const branch = api('/branches/' + encoded);
          if (
            branch.name !== name ||
            branch.protected !== false ||
            branch.commit.sha !== sha
          ) {
            keep('protected or moved');
            continue;
          }
        }
        // A newer closed pull can hide an older open one on this head.
        const head = slug.split('/')[0] + ':' + encoded;
        const open = api('/pulls?state=open&head=' + head + '&per_page=1');
        if (!Array.isArray(open) || open.length) {
          keep('open pull head or unknown');
          continue;
        }
        const pulls: Pull[] = api(
          '/pulls?state=all&head=' +
            head +
            '&sort=created&direction=desc&per_page=1',
        );
        const pull = pulls[0];
        if (
          !Array.isArray(pulls) ||
          !pull ||
          pull.state !== 'closed' ||
          pull.head.repo?.full_name !== slug ||
          pull.head.ref !== name ||
          pull.head.sha !== sha ||
          !Number.isSafeInteger(pull.number) ||
          pull.number < 1 ||
          !pull.closed_at ||
          !(Date.parse(pull.closed_at) <= d.now - 7 * 86400000)
        ) {
          keep('no matching week-old closed pull');
          continue;
        }
        // A local-only head is common after the hosting service removes
        // merged branches. Require the retained pull ref on both passes.
        const proof = JSON.stringify([
          slug,
          repo,
          name,
          local,
          remote,
          d.remote,
          pull.number,
          pull.closed_at,
        ]);
        const base = api('/pulls?state=open&base=' + encoded + '&per_page=1');
        if (!Array.isArray(base) || base.length) {
          keep('open pull base or unknown');
          continue;
        }
        const ref = 'refs/pull/' + pull.number + '/head';
        if (
          remoteGit(ref, headPrefix + name)
            .split('\n')
            .sort()
            .join('\n') !==
          [
            sha + '\t' + ref,
            ...(remote ? [sha + '\t' + headPrefix + name] : []),
          ]
            .sort()
            .join('\n')
        ) {
          keep('pull or branch head unconfirmed');
          continue;
        }
        if (!d.armed || previous.get(name) !== proof) {
          log('listed ' + what + ' #' + pull.number);
          listed.set(name, proof);
          continue;
        }
        // Stop on a remote refusal so the local copy survives a lost lease.
        for (const side of ['remote', 'local'] as const) {
          if (side === 'remote' ? !remote || !d.remote : !local) continue;
          if (busy(git).has(name)) {
            keep('worktree in use');
            break;
          }
          if (side === 'remote') {
            const current = git(
              'for-each-ref',
              '--format=%(objectname)%09%(refname)',
              headPrefix + name,
            )
              .split('\n')
              .find((line) => line.endsWith('\t' + headPrefix + name));
            if (
              current !== (local ? local + '\t' + headPrefix + name : undefined)
            ) {
              keep('local head changed');
              break;
            }
          }
          log('deleting ' + side + ' ' + what + ' #' + pull.number);
          if (
            !deleteBranch(
              isolated,
              sender,
              side === 'local' ? repo : url,
              name,
              sha,
              side === 'local',
            )
          ) {
            keep('lease or push refused');
            break;
          }
          log('deleted ' + side + ' ' + what);
          if (
            side === 'local' &&
            localRun('git', [
              ...guards,
              '-C',
              repo,
              'config',
              '--local',
              '--remove-section',
              'branch.' + name,
            ]).code !== 0
          )
            log('branch config absent or retained ' + what);
        }
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === 'EIO' ||
          (error as NodeJS.ErrnoException).code === 'ENOSPC'
        )
          throw error;
        keep('could not verify branch or pull');
      }
    }
    const next = { cursor, listed: [...listed] };
    writeFileSync(path + '.new', JSON.stringify(next));
    renameSync(path + '.new', path);
  } finally {
    rmSync(sender, { recursive: true, force: true });
  }
}

if (isEntryPoint(import.meta.url)) {
  const mode = process.env.FACTORY_BRANCH_SWEEP ?? 'off';
  const remote = process.env.FACTORY_BRANCH_REMOTE ?? 'off';
  if (
    !['off', 'dry', 'on'].includes(mode) ||
    !['off', 'owner-approved'].includes(remote)
  )
    throw new Error('invalid branch sweep settings');
  if (mode !== 'off') {
    const { factoryPaths } = await import('./log.ts');
    const { productWorktreeRepository } = await import('./product.ts');
    const { PRODUCT_REPO } = await import('./project.ts');
    const { withLock } = await import('./lock.ts');
    const { callerSessionId } = await import('./runtime/runtime.ts');
    const home = factoryPaths().root;
    if (
      mode === 'on' &&
      (callerSessionId(process.env) || process.env.FACTORY_AGENT_ROLE)
    )
      throw new Error('branch sweep requires the job or owner shell');
    withLock(join(home, 'branch-sweep.lock'), () => {
      sweepBranches({
        home,
        repo: productWorktreeRepository(),
        slug: PRODUCT_REPO,
        now: Date.now(),
        armed: mode === 'on',
        remote: remote === 'owner-approved',
        keep: (process.env.FACTORY_BRANCH_KEEP ?? '')
          .split(',')
          .map((name) => name.trim()),
        run: realRunner,
        log: (line) => {
          writeSync(
            1,
            new Date().toISOString() + ' branch-sweep ' + line + '\n',
          );
        },
      });
    });
  }
}

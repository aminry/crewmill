// Mounted alone in a disposable offline image. Only this helper sees guest bytes.
import { execFileSync } from 'node:child_process';
import {
  constants,
  openSync,
  closeSync,
  lstatSync,
  fstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { isEntryPoint } from './entry-point.ts';

function refuse(): never {
  throw Error('unsafe container export');
}

function mount(fd: number) {
  if (process.platform !== 'linux') return '';
  return (
    readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(
      /^mnt_id:\s*(\d+)$/m,
    )?.[1] ?? refuse()
  );
}

export function recover(
  checkout: string,
  scratch: string,
  out: string,
  turns?: string,
) {
  const temp = mkdtempSync(
    join(out === '/save' ? '/tmp' : dirname(out), 'save-'),
  );
  const repo = join(temp, 'source');
  const verified = join(temp, 'verified');
  const invoke = (cwd: string, words: string[], input?: string) =>
    execFileSync(
      '/usr/bin/git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'fetch.fsckObjects=true',
        ...words,
      ],
      {
        cwd,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: temp,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ALLOW_PROTOCOL: 'file',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
        input,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 30000,
      },
    );
  const git = (cwd: string, ...args: string[]) => invoke(cwd, args).toString();
  git(temp, 'init', '-q', '--bare', '--template=', repo);
  let sawHead = false;
  let visited = 0;
  let count = 0;
  let bytes = 0;
  const manifest: { path: string; mode: number; blob: string }[] = [];
  const blobs = join(out, 'blobs');
  mkdirSync(blobs, { mode: 0o700 });
  function save(path: string, data: Buffer, mode: number) {
    const blob = String(manifest.length);
    writeFileSync(join(blobs, blob), data, { flag: 'wx', mode: 0o600 });
    manifest.push({ path, mode: mode & 0o777, blob });
  }
  function accept(path: string, data: Buffer, mode: number) {
    // Never copy prompts, launch environment, declared inputs or provider home.
    if (
      path.startsWith('turns/') &&
      !/^turns\/[0-9]+\/(?:output\.jsonl|stderr\.log)$/.test(path)
    )
      return;
    if (path.startsWith('checkout/.git/')) {
      const key = path.slice('checkout/.git/'.length);
      if (key === 'config') {
        for (const line of data.toString().split(/\r?\n/)) {
          if (
            !/^[ \t]*(?:\[(?:core|user|branch "[\w./-]+"|remote "origin")\]|(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|name|email|url|fetch|remote|merge)[ \t]*=[ \t]*[^\r\n]*)?$/i.test(
              line,
            )
          )
            refuse();
        }
        return;
      }
      if (key === 'packed-refs') {
        for (const line of data.toString().split('\n')) {
          if (!line || line.startsWith('# pack-refs with: ')) continue;
          if (
            !/^(?:\^[0-9a-f]{40}|[0-9a-f]{40} refs\/(?:heads|tags|remotes)\/[a-zA-Z0-9_./-]+)$/.test(
              line,
            )
          )
            refuse();
        }
      }
      if (key === 'HEAD' || key.startsWith('refs/') || key === 'packed-refs') {
        if (
          !/^(?:HEAD|packed-refs|refs\/(?:heads|tags|remotes)\/[a-zA-Z0-9_./-]+|refs\/stash)$/.test(
            key,
          )
        )
          refuse();
        if (
          key !== 'packed-refs' &&
          !/^(?:[a-f0-9]{40}|ref: refs\/(?:heads|remotes\/origin)\/[a-zA-Z0-9_./-]+)\n?$/.test(
            data.toString(),
          )
        )
          refuse();
      } else if (
        !/^objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:idx|pack))$/.test(
          key,
        )
      ) {
        if (
          /^(?:objects\/pack\/pack-[0-9a-f]{40}\.rev|objects\/info\/(?:packs|commit-graph|commit-graphs\/(?:commit-graph-chain|graph-[0-9a-f]{40}\.graph))|objects\/pack\/multi-pack-index|info\/refs|index|description|FETCH_HEAD|ORIG_HEAD|COMMIT_EDITMSG|info\/exclude|hooks\/[^/]+\.sample|logs\/.*)$/.test(
            key,
          )
        )
          return;
        refuse();
      }
      if (key === 'HEAD') sawHead = true;
      // These files are never interpreted as config or as a guest index.
      // Validate names before any write to the fresh repository.
      if (key.split('/').some((part) => part === '.' || part === '..'))
        refuse();
      const dest = join(repo, key);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data, {
        flag: key === 'HEAD' ? 'w' : 'wx',
        mode: 0o600,
      });
      return;
    }
    if (
      /(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.git-credentials|credentials(?:\.json)?|secrets?|.*\.(?:pem|key|p12))($|\/)/i.test(
        path,
      )
    )
      refuse();
    const content = data.toString();
    if (
      /^-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/im.test(
        content,
      )
    )
      refuse();
    if (!data.includes(0)) {
      const redacted = content.replace(
        /((?:authorization|token|password|secret|api[_-]?key)["']?\s*[:=]\s*)[^\r\n]+/gi,
        '$1[redacted]',
      );
      if (redacted !== content) data = Buffer.from(redacted);
    }
    save(path, data, mode);
  }
  function walk(
    fd: number,
    path: string,
    depth: number,
    device: number,
    mountId: string,
  ) {
    if (depth > 48) refuse();
    // Node lacks openat. On Linux resolve one component against a pinned
    // directory descriptor. The fixture fallback runs on a private Mac tree.
    const parent =
      process.platform === 'linux'
        ? '/proc/self/fd/' + fd
        : join(
            path.startsWith('checkout')
              ? checkout
              : path.startsWith('turns')
                ? turns!
                : scratch,
            ...path.split('/').slice(1),
          );
    for (const raw of readdirSync(parent, { encoding: 'buffer' })) {
      const name = raw.toString();
      if (
        ++visited > 500000 ||
        !Buffer.from(name).equals(raw) ||
        /[\\\p{Cc}]/u.test(name) ||
        name === '.' ||
        name === '..' ||
        name.includes('/')
      )
        refuse();
      // A clean tracked file lives in the bundle. Only selected paths
      // enter the byte budget, credential checks and inert file store.
      const key = path + '/' + name;
      if (name === '.git') {
        if (path !== 'checkout') refuse();
        continue;
      }
      const child = join(parent, name);
      const before = lstatSync(child);
      if (!before.isFile() && !before.isDirectory()) refuse();
      const handle = openSync(
        child,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = fstatSync(handle);
        if (
          info.dev !== device ||
          info.ino !== before.ino ||
          mount(handle) !== mountId
        )
          refuse();
        if (info.isDirectory()) walk(handle, key, depth + 1, device, mountId);
        else {
          if (!info.isFile() || info.nlink !== 1) refuse();
          if (
            key.startsWith('checkout/') &&
            !key.startsWith('checkout/.git/') &&
            !changes.has(key.slice('checkout/'.length))
          )
            continue;
          if (
            ++count > 50000 ||
            info.size > 64 * 1024 * 1024 ||
            (bytes += info.size) > 512 * 1024 * 1024
          )
            refuse();
          const data = readFileSync(handle);
          if (data.length !== info.size) refuse();
          accept(key, data, info.mode);
        }
      } finally {
        closeSync(handle);
      }
    }
  }
  const changes = new Set<string>();
  function readRoot(path: string, root: string) {
    const fd = openSync(
      root,
      constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
    );
    try {
      walk(fd, path, 0, fstatSync(fd).dev, mount(fd));
    } finally {
      closeSync(fd);
    }
  }
  readRoot('checkout/.git', join(checkout, '.git'));
  if (!sawHead) refuse();
  git(repo, 'fsck', '--strict', '--full', '--no-dangling');
  const head = git(repo, 'rev-parse', '--verify', 'HEAD^{commit}').trim();
  const branch = readFileSync(join(repo, 'HEAD'), 'utf8').trim();
  // Check every tree in one batch, including nested trees and commits
  // reachable only from other local branches. SHA-1 entries end in 20 bytes.
  const trees = git(
    repo,
    'cat-file',
    '--batch-all-objects',
    '--batch-check=%(objecttype) %(objectname)',
  )
    .split('\n')
    .filter((row) => row.startsWith('tree '))
    .map((row) => row.slice(5));
  const raw = invoke(repo, ['cat-file', '--batch'], trees.join('\n') + '\n');
  let offset = 0;
  for (const tree of trees) {
    const end = raw.indexOf(10, offset);
    if (end < 0) refuse();
    const [oid, type, size] = raw.toString('ascii', offset, end).split(' ');
    const limit = end + 1 + Number(size);
    if (
      oid !== tree ||
      type !== 'tree' ||
      !Number.isSafeInteger(limit) ||
      raw[limit] !== 10
    )
      refuse();
    offset = end + 1;
    while (offset < limit) {
      const nul = raw.indexOf(0, offset);
      if (
        nul < 0 ||
        nul + 21 > limit ||
        raw.toString('ascii', offset, offset + 7) === '160000 '
      )
        refuse();
      offset = nul + 21;
    }
    offset = limit + 1;
  }
  // Build a disposable index from the checked tree. Keep deletions in
  // the manifest so restoring a bundle never silently revives a removed file.
  const inspect = (...args: string[]) =>
    git(temp, '--git-dir=' + repo, '--work-tree=' + checkout, ...args);
  inspect('read-tree', 'HEAD');
  for (const list of [
    inspect('diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'),
    inspect('ls-files', '--others', '-z'),
  ]) {
    for (const path of list.split('\0')) {
      // Git can collapse an embedded repository to a single directory.
      // Its contents would evade file checks and appear as a deletion.
      if (path.endsWith('/')) refuse();
      if (path) changes.add(path);
    }
  }
  const dirty = changes.size > 0;
  readRoot('checkout', checkout);
  readRoot('scratch', scratch);
  if (turns) readRoot('turns', turns);
  for (const file of manifest)
    if (file.path.startsWith('checkout/'))
      changes.delete(file.path.slice('checkout/'.length));
  const deleted = [...changes];
  const bundle = join(out, 'history.bundle');
  git(repo, 'bundle', 'create', bundle, '--all', 'HEAD');
  git(temp, 'init', '-q', '--bare', '--template=', verified);
  git(verified, 'bundle', 'verify', bundle);
  git(
    verified,
    '-c',
    'transfer.fsckObjects=true',
    'bundle',
    'unbundle',
    bundle,
  );
  git(verified, 'update-ref', 'HEAD', head);
  git(verified, 'fsck', '--strict', '--full');
  writeFileSync(
    join(out, 'manifest.json'),
    JSON.stringify({ head, branch, dirty, deleted, files: manifest }),
    { flag: 'wx', mode: 0o600 },
  );
}

if (isEntryPoint(import.meta.url)) {
  try {
    recover('/checkout', '/scratch', '/save', process.argv[2]);
    console.log('verified');
  } catch {
    process.exitCode = 1;
  }
}

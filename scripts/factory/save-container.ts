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
import { fileURLToPath } from 'node:url';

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
  const git = (cwd: string, ...words: string[]) =>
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
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      },
    ).toString();
  git(temp, 'init', '-q', '--bare', '--template=', repo);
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
        const config = data.toString();
        if (
          !/^([ \t]*(?:\[(?:core|user|branch "[\w./-]+"|remote "origin")\]|(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|name|email|url|fetch|remote|merge)\s*=\s*[^\r\n]*)?\r?\n)*$/i.test(
            config,
          )
        )
          refuse();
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
          !/^(?:HEAD|packed-refs|refs\/(?:heads|tags|remotes)\/[a-zA-Z0-9_./-]+)$/.test(
            key,
          )
        )
          refuse();
        if (
          key !== 'packed-refs' &&
          !/^(?:[a-f0-9]{40}|ref: refs\/heads\/[a-zA-Z0-9_./-]+)\n?$/.test(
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
          /^(?:index|description|FETCH_HEAD|ORIG_HEAD|COMMIT_EDITMSG|info\/exclude|hooks\/[^/]+\.sample|logs\/.*)$/.test(
            key,
          )
        )
          return;
        refuse();
      }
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
      /-----BEGIN .*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/i.test(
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
        ++count > 50000 ||
        !Buffer.from(name).equals(raw) ||
        /[\\\p{Cc}]/u.test(name) ||
        name === '.' ||
        name === '..' ||
        name.includes('/')
      )
        refuse();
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
        const key = path + '/' + name;
        if (info.isDirectory()) walk(handle, key, depth + 1, device, mountId);
        else {
          if (
            !info.isFile() ||
            info.nlink !== 1 ||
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
  const roots = [
    ['checkout', checkout],
    ['scratch', scratch],
  ];
  if (turns) roots.push(['turns', turns]);
  for (const [path, root] of roots) {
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
  git(repo, 'fsck', '--strict', '--full', '--no-dangling');
  const head = git(repo, 'rev-parse', '--verify', 'HEAD^{commit}').trim();
  const branch = readFileSync(join(repo, 'HEAD'), 'utf8').trim();
  // Use a new index built from the verified tree. Never ask Git to
  // discover the guest repository, even for a cleanliness check.
  const inspect = (...args: string[]) =>
    git(temp, '--git-dir=' + repo, '--work-tree=' + checkout, ...args);
  inspect('read-tree', 'HEAD');
  const dirty =
    inspect('status', '--porcelain=v1', '--untracked-files=all', '--ignored')
      .length > 0;
  if (
    git(repo, 'ls-tree', '-r', 'HEAD')
      .split('\n')
      .some((line) => line.startsWith('160000 '))
  )
    refuse();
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
    JSON.stringify({ head, branch, dirty, files: manifest }),
    { flag: 'wx', mode: 0o600 },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    recover('/checkout', '/scratch', '/save', process.argv[2]);
    console.log('verified');
  } catch {
    process.exitCode = 1;
  }
}

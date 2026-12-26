#!/usr/bin/env node
// @ts-check
// The `crewmill` command of the factory's npm package (docs/guides/package.md).
//
// The package installs the factory without a clone: `npx crewmill setup
// <owner/repo>` runs the same setup as scripts/setup.sh does from a checkout.
// It is never an installation's app. The installation step clones the
// factory's repository into <home>/app (install.sh) and update.sh moves that
// clone, exactly as for an installation made from a checkout, so once this user
// has an installation, this command hands every command to the installation's
// own `crewmill`, which runs its app.
//
// Before there is one, it runs the factory's TypeScript from the package. Node
// strips types only outside node_modules, so the package's files are copied
// once into a folder of their own, named after the package's version and
// content, beside links to the package's dependencies (stage, below).
//
// Plain JavaScript, since Node runs no TypeScript from under node_modules.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  closeSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** The package's own folder: the one holding its package.json. */
export const PACKAGE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
);

/** The second line of every command install-commands.sh writes. */
export const WRAPPER_MARKER = '# Crewmill command wrapper';

/** The folder the staged copies go in, apart from the factory scratch root (~/.cache/crewmill), whose sweep deletes folders. */
export const STAGE_FOLDER = 'crewmill-package';

const STRIP_TYPES = [
  '--disable-warning=ExperimentalWarning',
  '--experimental-strip-types',
];

/**
 * The installation's own command for this user: `~/.local/bin/crewmill`, or
 * `crewmill-<name>` with FACTORY_INSTALLATION. Only a wrapper install-commands.sh
 * wrote counts, so a link to this package at that name (an npm prefix of
 * ~/.local) is not handed the command back.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} userHome
 * @returns {string | null}
 */
export function installationCommand(env, userHome) {
  const name = env.FACTORY_INSTALLATION
    ? `crewmill-${env.FACTORY_INSTALLATION}`
    : 'crewmill';
  const path = join(userHome, '.local', 'bin', name);
  let fd;
  try {
    if (!lstatSync(path).isFile()) return null;
    fd = openSync(path, 'r');
    const head = Buffer.alloc(256);
    const read = readSync(fd, head, 0, head.length, 0);
    const lines = head.subarray(0, read).toString('utf8').split('\n');
    return lines[1] === WRAPPER_MARKER ? path : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Why this Node cannot run the factory, or null: the version in `.nvmrc` or
 * newer, as scripts/setup.sh and the prerequisites step require.
 * @param {string} current `process.versions.node`
 * @param {string} required the `.nvmrc` text
 * @returns {string | null}
 */
export function nodeRefusal(current, required) {
  const want = required.trim().replace(/^v/, '');
  const parse = (/** @type {string} */ text) =>
    text.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [haveMajor = 0, haveMinor = 0, havePatch = 0] = parse(current);
  const [wantMajor = 0, wantMinor = 0, wantPatch = 0] = parse(want);
  const older =
    haveMajor !== wantMajor
      ? haveMajor < wantMajor
      : haveMinor !== wantMinor
        ? haveMinor < wantMinor
        : havePatch < wantPatch;
  return older
    ? `Node ${current} is older than ${want} from the package's .nvmrc: install Node ${want} or newer with your Node version manager, then run it again`
    : null;
}

/**
 * The package's files, relative to its folder and sorted: everything npm
 * unpacked, without the dependencies some layouts put inside it.
 * @param {string} root
 * @returns {string[]}
 */
export function packageFiles(root) {
  /** @type {string[]} */
  const files = [];
  const walk = (/** @type {string} */ dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (dir === root && entry.name === 'node_modules') continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(relative(root, path));
      else
        throw new Error(
          `crewmill: ${path} in the package is neither a file nor a folder`,
        );
    }
  };
  walk(root);
  return files.sort();
}

/**
 * A digest of the files' names, executable bits and contents.
 * @param {string} root
 * @param {readonly string[]} files
 */
export function filesDigest(root, files) {
  const hash = createHash('sha256');
  for (const file of files) {
    const path = join(root, file);
    const executable = (statSync(path).mode & 0o111) !== 0;
    hash.update(`${file.split(sep).join('/')}\0${executable ? 'x' : '-'}\0`);
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Each dependency's folder as this package resolves it: beside the package
 * (npm's flat layout, pnpm's virtual store) or inside it.
 * @param {string} root
 * @returns {Map<string, string>}
 */
export function dependencyFolders(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const resolver = createRequire(join(root, 'package.json'));
  /** @type {Map<string, string>} */
  const folders = new Map();
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const found = (resolver.resolve.paths(name) ?? [])
      .map((folder) => join(folder, name))
      .find((folder) => existsSync(join(folder, 'package.json')));
    if (!found)
      throw new Error(
        `crewmill: the package's dependency ${name} is not installed beside it`,
      );
    folders.set(name, found);
  }
  return folders;
}

/**
 * Points `link` at `target`, replacing what is there in one rename.
 * @param {string} target
 * @param {string} link
 */
function linkTo(target, link) {
  try {
    if (readlinkSync(link) === target) return;
  } catch {
    // Missing, or not a link: replaced below.
  }
  mkdirSync(dirname(link), { recursive: true });
  const pending = `${link}.${process.pid}.${randomBytes(4).toString('hex')}`;
  symlinkSync(target, pending, 'dir');
  try {
    renameSync(pending, link);
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
}

/**
 * The staged copy of the package: `<cache>/crewmill-package/<version>-<digest>`,
 * made on first use and made again when its files no longer match, with
 * `node_modules/<dependency>` linking to each of the package's dependencies.
 * The same package always stages at the same path, so a setup preview's
 * commands and their approval digest stay the same from run to run.
 * @param {string} root the package's folder
 * @param {string} cacheRoot the folder holding the stages
 * @returns {string}
 */
export function stage(root, cacheRoot) {
  const { version } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );
  const files = packageFiles(root);
  const digest = filesDigest(root, files);
  const folder = join(cacheRoot, `${version}-${digest}`);
  const intact = () => {
    try {
      const staged = packageFiles(folder);
      return (
        staged.length === files.length &&
        staged.every((file, index) => file === files[index]) &&
        filesDigest(folder, staged) === digest
      );
    } catch {
      return false;
    }
  };
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  // The copy is code this command runs: only its user may write where it is.
  const holder = lstatSync(cacheRoot);
  if (
    !holder.isDirectory() ||
    (process.getuid !== undefined && holder.uid !== process.getuid()) ||
    (holder.mode & 0o022) !== 0
  )
    throw new Error(
      `${cacheRoot} must be a folder of this user's that nobody else can write to`,
    );
  if (!intact()) {
    const pending = `${folder}.partial-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      for (const file of files) {
        const to = join(pending, file);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(join(root, file), to);
        chmodSync(to, statSync(join(root, file)).mode & 0o777);
      }
      // A copy that still does not match, and not one another run has just
      // made: set aside in one rename, then removed.
      if (existsSync(folder) && !intact()) {
        const stale = `${folder}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
        renameSync(folder, stale);
        rmSync(stale, { recursive: true, force: true });
      }
      try {
        renameSync(pending, folder);
      } catch (error) {
        // Another run staged the same files first.
        if (!intact()) throw error;
      }
    } finally {
      rmSync(pending, { recursive: true, force: true });
    }
  }
  for (const [name, target] of dependencyFolders(root))
    linkTo(target, join(folder, 'node_modules', name));
  return folder;
}

/**
 * Runs a command with this terminal, and ends this process as it ended.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
function handOver(command, args, env) {
  const child = spawn(command, args, { stdio: 'inherit', env });
  // The terminal sends its signals to the child as well; others are passed on.
  const signals = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);
  /** @type {Partial<Record<NodeJS.Signals, () => void>>} */
  const handlers = {};
  for (const signal of signals) {
    handlers[signal] = () => {
      if (signal !== 'SIGINT') child.kill(signal);
    };
    process.on(signal, handlers[signal]);
  }
  child.on('error', (error) => {
    process.stderr.write(`crewmill: cannot run ${command}: ${error.message}\n`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    for (const one of signals) process.off(one, handlers[one] ?? (() => {}));
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

export function main() {
  const args = process.argv.slice(2);
  const env = process.env;
  const userHome = env.HOME || homedir();
  const installed = installationCommand(env, userHome);
  if (installed) return handOver(installed, args, env);
  const refusal = nodeRefusal(
    process.versions.node,
    readFileSync(join(PACKAGE_ROOT, '.nvmrc'), 'utf8'),
  );
  if (refusal) {
    process.stderr.write(`crewmill: ${refusal}\n`);
    process.exit(1);
  }
  const cacheRoot = join(
    env.XDG_CACHE_HOME || join(userHome, '.cache'),
    STAGE_FOLDER,
  );
  let folder;
  try {
    folder = stage(PACKAGE_ROOT, cacheRoot);
  } catch (error) {
    process.stderr.write(
      `crewmill: cannot stage the package in ${cacheRoot}: ${/** @type {Error} */ (error).message}\n`,
    );
    process.exit(1);
  }
  const staged = stagedCommand(folder, cacheRoot, args, env);
  handOver(staged.command, staged.args, staged.env);
}

/**
 * The run of the staged copy's factory.ts with this Node.
 * @param {string} folder the staged copy
 * @param {string} cacheRoot the folder holding it
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
export function stagedCommand(folder, cacheRoot, args, env) {
  // The staged copy has no Git folder: Git must not find a repository of a
  // folder above it (a home folder kept in Git) and take its origin for the
  // factory's (project-bootstrap.ts, originRepo).
  const ceiling = [env.GIT_CEILING_DIRECTORIES, cacheRoot]
    .filter(Boolean)
    .join(':');
  return {
    command: process.execPath,
    args: [
      ...STRIP_TYPES,
      join(folder, 'scripts', 'factory', 'factory.ts'),
      ...args,
    ],
    env: { ...env, GIT_CEILING_DIRECTORIES: ceiling },
  };
}

/** Whether this module is the script node started, through any link (npm's bin links). */
function isCommand() {
  const started = process.argv[1];
  try {
    return (
      started !== undefined &&
      realpathSync(started) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

// Run as the command, not when a test imports it.
if (isCommand()) main();

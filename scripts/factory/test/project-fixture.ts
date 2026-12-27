import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileTempDir } from '../../testing/temp-dir.ts';
import { checkoutGit, PRODUCT_DIR } from '../project-bootstrap.ts';

const cachedDefaultYaml = new Map<string, string>();

export const defaultProjectYaml = () => {
  let yaml = cachedDefaultYaml.get(PRODUCT_DIR);
  if (yaml === undefined) {
    yaml = checkoutGit(
      PRODUCT_DIR,
      'show',
      'refs/remotes/origin/HEAD:.factory/project.yml',
    );
    cachedDefaultYaml.set(PRODUCT_DIR, yaml);
  }
  return yaml;
};

export function fixtureGit(directory: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-C',
      directory,
      '-c',
      'user.name=Factory Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim();
}

export function writeProjectYaml(
  directory: string,
  contents = defaultProjectYaml(),
) {
  mkdirSync(join(directory, '.factory'), { recursive: true });
  writeFileSync(join(directory, '.factory/project.yml'), contents);
}

function initProjectFixture(
  directory: string,
  contents: string,
  branch: string,
) {
  mkdirSync(directory, { recursive: true });
  fixtureGit(directory, 'init', '--quiet', '--initial-branch=' + branch);
  writeProjectYaml(directory, contents);
  const legacy = join('.factory', 'legacy-installation.json');
  const source = join(PRODUCT_DIR, legacy);
  if (existsSync(source)) copyFileSync(source, join(directory, legacy));
  fixtureGit(directory, 'add', '.factory');
  fixtureGit(directory, 'commit', '--quiet', '-m', 'Project settings');
  fixtureGit(directory, 'update-ref', 'refs/remotes/origin/' + branch, 'HEAD');
  fixtureGit(
    directory,
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/' + branch,
  );
  return directory;
}

let defaultTemplate:
  { productDir: string; yaml: string; directory: string } | undefined;

function ensureDefaultTemplate(yaml: string) {
  if (
    defaultTemplate &&
    defaultTemplate.productDir === PRODUCT_DIR &&
    defaultTemplate.yaml === yaml &&
    existsSync(join(defaultTemplate.directory, '.git'))
  )
    return defaultTemplate.directory;
  const directory = initProjectFixture(
    fileTempDir('project-fixture-template-'),
    yaml,
    'main',
  );
  defaultTemplate = { productDir: PRODUCT_DIR, yaml, directory };
  return directory;
}

export function projectFixture(
  directory: string,
  contents = defaultProjectYaml(),
  branch = 'main',
) {
  if (branch !== 'main') return initProjectFixture(directory, contents, branch);
  const defaultYaml = defaultProjectYaml();
  const template = ensureDefaultTemplate(defaultYaml);
  mkdirSync(directory, { recursive: true });
  cpSync(template, directory, { recursive: true });
  if (contents !== defaultYaml) {
    writeProjectYaml(directory, contents);
    fixtureGit(directory, 'commit', '--quiet', '--amend', '--no-edit', '-a');
    fixtureGit(directory, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  return directory;
}

let gitExecutable: string | undefined;

/** Shell-entry tests keep network and messaging tools out of PATH. */
export function exposeGit(bin: string) {
  gitExecutable ??= execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  symlinkSync(gitExecutable, join(bin, 'git'));
  return bin;
}

/** A scratch home after its first successful collection. */
export function seedRepository(home: string, slug: string) {
  appendFileSync(
    join(home, 'events.jsonl'),
    JSON.stringify({
      v: 1,
      ts: '2025-01-01T00:00:00Z',
      by: 'collector:repository',
      op: 'repository',
      subject: 'collector:repository',
      fields: { id: 105, slug },
    }) + '\n',
  );
}

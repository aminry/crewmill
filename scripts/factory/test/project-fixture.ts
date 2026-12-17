import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { checkoutGit, PRODUCT_DIR } from '../project-bootstrap.ts';

export const defaultProjectYaml = () =>
  checkoutGit(
    PRODUCT_DIR,
    'show',
    'refs/remotes/origin/HEAD:.factory/project.yml',
  );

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

export function projectFixture(
  directory: string,
  contents = defaultProjectYaml(),
  branch = 'main',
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

/** Shell-entry tests keep network and messaging tools out of PATH. */
export function exposeGit(bin: string) {
  const executable = execFileSync('which', ['git'], {
    encoding: 'utf8',
  }).trim();
  symlinkSync(executable, join(bin, 'git'));
  return bin;
}

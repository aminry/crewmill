import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { validRepo } from './onboard.ts';
import {
  checkoutGit,
  defaultBranch,
  refRecovery,
} from './project-bootstrap.ts';
import { originRepo } from './project-select.ts';
import { realRunner } from './runner.ts';

/** Run before importing project.ts, which may fail on a damaged ref. */
export function checkProductCheckout(checkout: string) {
  const lines: string[] = [];
  let ownGitDir = false;
  try {
    const common = checkoutGit(
      checkout,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ).trim();
    if (realpathSync(common) !== join(realpathSync(checkout), '.git')) {
      lines.push(
        `product checkout: ERROR ${checkout} uses Git directory ${common}. See the product clone migration in scripts/factory/README.md.`,
      );
    } else {
      const worktrees = checkoutGit(
        checkout,
        'worktree',
        'list',
        '--porcelain',
      );
      ownGitDir =
        worktrees.split('\n').filter((line) => line.startsWith('worktree '))
          .length === 1;
      lines.push(
        ownGitDir
          ? `product checkout: owns its Git directory (${common})`
          : `product checkout: ERROR other worktrees share the Git directory ${common}`,
      );
    }
  } catch {
    lines.push(
      `product checkout: ERROR cannot resolve Git directory in ${checkout}`,
    );
  }

  try {
    const { branch, ref, commit } = defaultBranch(checkout);
    const repo = originRepo(checkout);
    const subject = `${ref} at ${commit} in ${checkout}`;
    if (!repo || !validRepo(repo)) {
      lines.push(
        `product ref: ERROR cannot verify ${subject}: origin is not a valid GitHub repository`,
      );
      return { ok: false, lines };
    }
    const github = realRunner(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        `repos/${repo}`,
        '--jq',
        '.default_branch',
      ],
      { timeoutMs: 15_000 },
    );
    const remoteBranch = github.stdout.trim();
    if (github.code !== 0 || !remoteBranch) {
      lines.push(
        `product ref: ERROR cannot verify ${subject}: could not resolve GitHub's default branch for ${repo}`,
      );
      return { ok: false, lines };
    }
    if (branch !== remoteBranch) {
      lines.push(
        `product ref: ERROR origin/HEAD in ${checkout} points to ${ref}, but GitHub's default branch for ${repo} is ${remoteBranch}. Run git fetch origin and git remote set-head origin --auto in that checkout.`,
      );
      return { ok: false, lines };
    }
    const comparison = realRunner(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        `repos/${repo}/compare/${commit}...${encodeURIComponent(branch)}?per_page=1`,
        '--jq',
        '.status',
      ],
      { timeoutMs: 15_000 },
    );
    const status = comparison.stdout.trim();
    const onBranch =
      comparison.code === 0 && (status === 'ahead' || status === 'identical');
    if (onBranch) {
      lines.push(`product ref: ${subject} is on GitHub's ${repo}:${branch}`);
    } else {
      // Repository metadata resolved above. An unpushed scratch commit can be
      // absent from GitHub entirely, so compare returns a 404 instead of "diverged".
      const notOnBranch =
        comparison.code === 0
          ? status === 'behind' || status === 'diverged'
          : comparison.stderr.includes('(HTTP 404)');
      const problem = notOnBranch
        ? `is not on GitHub's ${repo}:${branch}`
        : `could not be verified against GitHub's ${repo}:${branch}`;
      lines.push(`product ref: ERROR ${subject} ${problem}. ${refRecovery}`);
    }
    return { ok: ownGitDir && onBranch, lines };
  } catch (error) {
    lines.push(`product ref: ERROR ${(error as Error).message}`);
    return { ok: false, lines };
  }
}

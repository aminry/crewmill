import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  FACTORY_ROOT,
  OWNER_KEYS_BASE,
  OWNER_KEYS_REL,
  isFingerprint,
} from '../../passkey.ts';
import { FACTORY } from '../../project.ts';

export interface OwnerKeyPr {
  registry: { raw: string; commit: string; tree: string };
  content: string;
  fingerprint: string;
  removal: boolean;
}

type GitHubApi = <T>(route: string, body?: object) => Promise<T>;

const githubApi: GitHubApi = (route, body) =>
  new Promise((resolve, reject) => {
    const args = ['api', '--hostname', 'github.com', route];
    if (body) args.push('--method', 'POST', '--input', '-');
    const gh = execFile(
      'gh',
      args,
      {
        cwd: FACTORY_ROOT,
        timeout: 15_000,
        maxBuffer: 512 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      },
      (error, stdout) => {
        if (error) return reject(new Error('Factory GitHub request failed.'));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('Factory GitHub response was invalid.'));
        }
      },
    );
    gh.stdin?.on('error', reject);
    gh.stdin?.end(body ? JSON.stringify(body) : undefined);
  });

function gitOid(value: string): string {
  if (!/^[0-9a-f]{40}$/.test(value))
    throw new Error('Invalid factory Git object ID.');
  return value;
}

/** Publish just the registry change. GitHub review and factory merge gates apply. */
export async function publishOwnerKeyPr(
  input: OwnerKeyPr,
  api: GitHubApi = githubApi,
): Promise<string> {
  if (!isFingerprint(input.fingerprint))
    throw new Error('Invalid passkey fingerprint.');
  const { raw, commit, tree } = input.registry;
  const { repo } = FACTORY;
  const base = OWNER_KEYS_BASE;
  const prefix = input.fingerprint.slice(0, 16);
  const changeSuffix = createHash('sha256')
    .update(input.content)
    .digest('hex')
    .slice(0, 12);
  const branch = input.removal
    ? `owner-key/${prefix}-remove-${changeSuffix}`
    : `owner-key/${prefix}`;
  const title = `${input.removal ? 'Remove' : 'Add'} owner passkey ${input.fingerprint}`;
  const route = `repos/${repo}`;
  const assertRegistryCurrent = async () => {
    const current = await api<{ encoding: string; content: string }>(
      `${route}/contents/${OWNER_KEYS_REL}?ref=${base}`,
    );
    if (
      current.encoding !== 'base64' ||
      typeof current.content !== 'string' ||
      Buffer.from(current.content, 'base64').toString('utf8') !== raw
    )
      throw new Error('The owner key registry changed on factory main.');
  };
  await assertRegistryCurrent();
  const newTree = gitOid(
    (
      await api<{ sha: string }>(`${route}/git/trees`, {
        base_tree: gitOid(tree),
        tree: [
          {
            path: OWNER_KEYS_REL,
            mode: '100644',
            type: 'blob',
            content: input.content,
          },
        ],
      })
    ).sha,
  );

  const head = gitOid(
    (
      await api<{ sha: string }>(`${route}/git/commits`, {
        message: title,
        tree: newTree,
        parents: [gitOid(commit)],
      })
    ).sha,
  );
  try {
    await api(`${route}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
  } catch {
    // A prior request may have created this ref before losing its response.
    // Never overwrite an existing branch. Only reuse the exact intended tree and parent.
    const existing = await api<{ object: { sha: string } }>(
      `${route}/git/ref/heads/${branch}`,
    );
    const previous = await api<{
      tree: { sha: string };
      parents: { sha: string }[];
    }>(`${route}/git/commits/${gitOid(existing.object.sha)}`);
    if (
      previous.tree.sha !== newTree ||
      previous.parents.length !== 1 ||
      previous.parents[0]?.sha !== commit
    )
      throw new Error('The passkey branch already has a different change.');
  }
  // GitHub creates the PR against a moving ref. Recheck as close to that
  // write as possible; the signed preceding registry and CI guard the merge.
  await assertRegistryCurrent();
  let number: number;
  try {
    const pr = await api<{ number: number }>(`${route}/pulls`, {
      title,
      head: branch,
      base,
      body: 'The owner confirmed this device change with a registered passkey from factory main. Verify the signed append to the owner key registry at this head before approving.',
    });
    number = pr.number;
  } catch {
    // The API may have accepted the PR even if its response was lost.
    const owner = repo.split('/')[0];
    const query = new URLSearchParams({
      head: `${owner}:${branch}`,
      base,
      state: 'open',
    });
    const open = await api<{ number: number }[]>(`${route}/pulls?${query}`);
    if (open.length !== 1)
      throw new Error('Could not open the owner key pull request.');
    number = open[0]!.number;
  }
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error('Invalid factory pull request number.');
  return `https://github.com/${repo}/pull/${number}`;
}

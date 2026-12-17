import { describe, expect, test, vi } from 'vitest';
import { OWNER_KEYS_REL } from '../../passkey.ts';
import { FACTORY } from '../../project.ts';
import { publishOwnerKeyPr } from '../src/owner-key-pr.ts';

const input = {
  registry: { raw: '[]\n', commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
  content: '[{"signed":true}]\n',
  fingerprint: 'de'.repeat(32),
  removal: false,
};
const tree = 'c'.repeat(40);
const commit = 'd'.repeat(40);
const repo = `repos/${FACTORY.repo}`;
const branch = `owner-key/${input.fingerprint.slice(0, 16)}`;
const registryRoute = `${repo}/contents/${OWNER_KEYS_REL}?ref=${FACTORY.base}`;
const current = {
  encoding: 'base64',
  content: Buffer.from(input.registry.raw).toString('base64'),
};

describe('publishing a verified owner key change', () => {
  test('creates a single-file commit from the verified base and opens a factory PR', async () => {
    const calls = vi
      .fn<(route: string, body?: object) => Promise<unknown>>()
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ sha: tree })
      .mockResolvedValueOnce({ sha: commit })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ number: 123 });
    const api = async <T>(route: string, body?: object) =>
      (await calls(route, body)) as T;
    expect(await publishOwnerKeyPr(input, api)).toBe(
      `https://github.com/${FACTORY.repo}/pull/123`,
    );
    const title = `Add owner passkey ${input.fingerprint}`;
    expect(calls.mock.calls).toEqual([
      [registryRoute, undefined],
      [
        `${repo}/git/trees`,
        {
          base_tree: input.registry.tree,
          tree: [
            {
              path: OWNER_KEYS_REL,
              mode: '100644',
              type: 'blob',
              content: input.content,
            },
          ],
        },
      ],
      [
        `${repo}/git/commits`,
        { message: title, tree, parents: [input.registry.commit] },
      ],
      [`${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit }],
      [registryRoute, undefined],
      [
        `${repo}/pulls`,
        { title, head: branch, base: FACTORY.base, body: expect.any(String) },
      ],
    ]);
  });

  test('refuses an occupied branch unless its parent and entire tree match', async () => {
    const calls = vi
      .fn<(route: string, body?: object) => Promise<unknown>>()
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ sha: tree })
      .mockResolvedValueOnce({ sha: commit })
      .mockRejectedValueOnce(new Error('ref exists'))
      .mockResolvedValueOnce({ object: { sha: 'f'.repeat(40) } })
      .mockResolvedValueOnce({
        tree: { sha: 'e'.repeat(40) },
        parents: [{ sha: input.registry.commit }],
      });
    const api = async <T>(route: string, body?: object) =>
      (await calls(route, body)) as T;
    await expect(
      publishOwnerKeyPr({ ...input, removal: true }, api),
    ).rejects.toThrow(/different change/);
    expect(calls).toHaveBeenCalledWith(`${repo}/git/refs`, {
      ref: expect.stringMatching(
        new RegExp(`^refs/heads/${branch}-remove-[a-f0-9]{12}$`),
      ),
      sha: commit,
    });
    expect(calls.mock.calls.map(([route]) => route)).not.toContain(
      `${repo}/pulls`,
    );
  });

  test('refuses to open a PR if the registry moves during branch publication', async () => {
    const calls = vi
      .fn<(route: string, body?: object) => Promise<unknown>>()
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ sha: tree })
      .mockResolvedValueOnce({ sha: commit })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        encoding: 'base64',
        content: Buffer.from('[{}]').toString('base64'),
      });
    const api = async <T>(route: string, body?: object) =>
      (await calls(route, body)) as T;
    await expect(publishOwnerKeyPr(input, api)).rejects.toThrow(
      /registry changed/,
    );
    expect(calls.mock.calls.at(-1)?.[0]).toBe(registryRoute);
    expect(calls.mock.calls.map(([route]) => route)).not.toContain(
      `${repo}/pulls`,
    );
  });

  test('recovers the pull request on an interrupted response without overwriting its branch', async () => {
    const calls = vi
      .fn<(route: string, body?: object) => Promise<unknown>>()
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ sha: tree })
      .mockResolvedValueOnce({ sha: commit })
      .mockRejectedValueOnce(new Error('ref exists'))
      .mockResolvedValueOnce({ object: { sha: commit } })
      .mockResolvedValueOnce({
        tree: { sha: tree },
        parents: [{ sha: input.registry.commit }],
      })
      .mockResolvedValueOnce(current)
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce([{ number: 123 }]);
    const api = async <T>(route: string, body?: object) =>
      (await calls(route, body)) as T;
    expect(await publishOwnerKeyPr(input, api)).toBe(
      `https://github.com/${FACTORY.repo}/pull/123`,
    );
    expect(calls.mock.calls.at(-1)?.[0]).toContain(`${repo}/pulls?head=`);
  });
});

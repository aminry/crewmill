import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PullSize, SizeSettings } from './pull-size.ts';
import type { CompiledReviewPolicy } from './review-policy.ts';
import type { TierResult } from './review-tier.ts';

/** Bump when the tier rules in review-tier.ts change: every head is read again once. */
export const REVIEW_TIER_RULE = 1;

export interface CachedTier {
  head: string;
  at: number;
  /** Missing when the read failed or the head moved under it. */
  result?: TierResult;
  size?: PullSize;
  /** The head moved under the read: not a failure, and read again at once. */
  moved?: true;
}

interface TierCache {
  v: 1;
  rule: number;
  policy?: string;
  prs: Record<string, CachedTier>;
}

const cachePath = (root: string) => join(root, 'review-tier-cache.json');

function cacheKey(policy: CompiledReviewPolicy, setting?: SizeSettings) {
  return setting
    ? JSON.stringify([policy.fingerprint, setting.exclude ?? []])
    : policy.fingerprint;
}

export function readTierCache(
  root: string,
  policy: CompiledReviewPolicy,
  setting?: SizeSettings,
): TierCache {
  const policyKey = cacheKey(policy, setting);
  try {
    const cache = JSON.parse(
      readFileSync(cachePath(root), 'utf8'),
    ) as TierCache;
    if (
      cache.v === 1 &&
      cache.rule === REVIEW_TIER_RULE &&
      cache.policy === policyKey &&
      cache.prs !== null &&
      typeof cache.prs === 'object' &&
      !Array.isArray(cache.prs)
    )
      return cache;
  } catch {
    // A missing or damaged cache only costs a read of each open head.
  }
  return { v: 1, rule: REVIEW_TIER_RULE, policy: policyKey, prs: {} };
}

export function writeTierCache(root: string, cache: TierCache) {
  const temp = `${cachePath(root)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, cachePath(root));
}

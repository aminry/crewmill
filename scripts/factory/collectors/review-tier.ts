// The review tier of every open product pull request head, in shadow
// mode: it records `reviewTier` on the `pr:` subject and
// nothing acts on it. A separate collector, so the GitHub collector's own
// reads of changed paths (and its call counts) stay as they were.
//
// It works from the pull requests the GitHub collector already put in the
// state (head, labels, state), so it spends no call on listing them. For each
// head it reads the files once, and keeps what they say in a small cache; the
// labels are applied to the cached answer on every pass, so a label that
// arrives later raises the tier without another read. The tier a pull request
// shows is the highest it has had (`raiseTier`).
import {
  readTierCache,
  writeTierCache,
  type CachedTier,
} from '../review-tier-cache.ts';
export { REVIEW_TIER_RULE } from '../review-tier-cache.ts';
import type { Collector, Observation } from '../collect.ts';
import { labelsNeedG6 } from '../review-facts.ts';
import { measurePull } from '../pull-size.ts';
import { PRODUCT, PROJECT_CONFIG, REVIEW_POLICY } from '../project.ts';
import type { CompiledReviewPolicy } from '../review-policy.ts';
import { HeadMoved, readFilesTier } from '../review-tier-read.ts';
import {
  raiseTier,
  readStoredTier,
  tierOfLabels,
  withLabelRule,
  type StoredTier,
  type TierResult,
} from '../review-tier.ts';
import { rateProblem } from '../github-reads.ts';
import type { Runner } from '../runner.ts';

/** New heads read in one pass, so a first run or a burst of pushes stays cheap. */
export const TIER_READS_PER_PASS = 8;
/** A failed read is tried again after this long. */
export const TIER_RETRY_MS = 15 * 60_000;

/** Pull requests that are over. A PR in a train is not read, but keeps its cache. */
const OVER = new Set(['landed', 'closed']);

export type ReadFilesTier = (
  run: Runner,
  repo: string,
  number: number,
  head: string,
) => TierResult;

export function reviewTierCollector(
  read?: ReadFilesTier,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  setting = PROJECT_CONFIG.review.largePullRequest,
): Collector {
  return {
    name: 'review-tier',
    collect(context) {
      // Open pull requests from this repository's own branches. One in a train
      // keeps its cache entry (and its labels wait), but is not read.
      const tracked = Object.entries(context.state.subjects).flatMap(
        ([key, subject]) => {
          const number = Number(/^pr:([1-9]\d*)$/.exec(key)?.[1]);
          return subject.kind === 'pr' &&
            Number.isSafeInteger(number) &&
            !OVER.has(subject.state ?? '') &&
            subject.fields.foreign_head !== true &&
            /^[0-9a-f]{40}$/.test(subject.sha ?? '')
            ? [{ number, subject }]
            : [];
        },
      );
      const open = tracked.filter(
        ({ subject }) => subject.state !== 'in-train',
      );
      const cache = readTierCache(context.paths.root, policy, setting);
      const trackedNumbers = new Set(
        tracked.map(({ number }) => String(number)),
      );
      for (const number of Object.keys(cache.prs))
        if (!trackedNumbers.has(number)) delete cache.prs[number];

      const now = context.now.getTime();
      const due = open
        .filter(({ number, subject }) => {
          const cached = cache.prs[number];
          return (
            !cached ||
            cached.head !== subject.sha ||
            cached.moved ||
            (cached.result === undefined && now - cached.at >= TIER_RETRY_MS)
          );
        })
        // Heads never read come first, then the longest waiting, so a head
        // that keeps moving cannot hold the slots ahead of the others.
        .sort(
          (a, b) =>
            (cache.prs[a.number]?.at ?? 0) - (cache.prs[b.number]?.at ?? 0),
        )
        .slice(0, TIER_READS_PER_PASS);
      let skipped: string | undefined;
      if (due.length) {
        skipped = rateProblem(context.run);
        if (!skipped)
          for (const { number, subject } of due) {
            const head = subject.sha!;
            const entry: CachedTier = { head, at: now };
            try {
              entry.result = read
                ? read(context.run, PRODUCT.repo, number, head)
                : readFilesTier(
                    context.run,
                    PRODUCT.repo,
                    number,
                    head,
                    policy,
                    (files) => {
                      if (setting)
                        entry.size = measurePull(files, setting.exclude);
                    },
                  );
            } catch (error) {
              // The head moved under the read: what was read may be the new
              // head's files, so no tier is kept, and the next pass reads the
              // head it sees then. Any other failure leaves no tier for this
              // head and the earlier one stays.
              delete entry.size;
              if (error instanceof HeadMoved) entry.moved = true;
            }
            cache.prs[number] = entry;
          }
      }
      // Every pass says how many open heads have no tier because their read
      // failed, not only the pass that retried them, so a broken source stays
      // on the desk through the retry wait.
      const failing = open.filter(({ number, subject }) => {
        const cached = cache.prs[number];
        return cached?.head === subject.sha && !cached.result && !cached.moved;
      }).length;
      if (failing)
        skipped ??= `review tier: ${failing} of ${open.length} open heads have no tier (their reads failed)`;
      writeTierCache(context.paths.root, cache);

      const observations: Observation[] = [];
      for (const { number, subject } of open) {
        const cached = cache.prs[number];
        if (cached?.head !== subject.sha) continue;
        const labels = Array.isArray(subject.fields.labels)
          ? subject.fields.labels
          : [];
        const needsG6 = labelsNeedG6(labels);
        // Unread files say nothing, but a label that asks for G6 is deep alone.
        const result = cached.result
          ? withLabelRule(cached.result, needsG6)
          : tierOfLabels(needsG6);
        if (!result) continue;
        const reviewTier: StoredTier = raiseTier(
          readStoredTier(subject.fields.reviewTier),
          { ...result, head: cached.head },
        );
        observations.push({
          subject: `pr:${number}`,
          fields: { reviewTier },
        });
      }
      return { observations, ...(skipped ? { skipped } : {}) };
    },
  };
}

export const reviewTier = reviewTierCollector();

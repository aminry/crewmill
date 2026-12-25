// Architectural boundary guard (issue #88):
// No module outside `scripts/factory/task-store/github.ts` may call GitHub
// issue endpoints for tasks directly. GitHub's REST API uses `/issues/{pr}/...`
// for pull request comments, labels and events; those PR-only call sites (plus
// the GitHub-specific main-CI health/safety adapters and URL/arg parsers) are
// explicitly listed below and checked so no bare task-issue call can sneak in.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const FACTORY_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP_DIRS = new Set([
  'test',
  'contract',
  'example-project',
  'node_modules',
]);

function walkTs(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTs(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

/** Strip line comments (`// ...`) and block-comment interior lines (`* ...`) so docs don't trigger. */
function codeLines(source: string): { line: number; text: string }[] {
  return source
    .split('\n')
    .map((text, index) => ({ line: index + 1, text }))
    .filter(({ text }) => {
      const trimmed = text.trimStart();
      return (
        !trimmed.startsWith('//') &&
        !trimmed.startsWith('*') &&
        !trimmed.startsWith('/*')
      );
    });
}

/**
 * Patterns that indicate a direct GitHub issue API endpoint or GraphQL issue query.
 * Browser links (`https://github.com/<owner>/<repo>/issues/...`) are excluded because
 * they are human-readable URLs, not API endpoints (`api.github.com` is still caught).
 */
const BROWSER_ISSUE_URL = /https:\/\/github\.com\/[^\s'"]+\/issues\b/g;

const DIRECT_ISSUE_ENDPOINT =
  /(?:\/issues\b|['"`]issues\/|search\/issues|\bsub_issues?\b|dependencies\/blocked_by|\bissue\s*\(\s*number\s*:|\bclosingIssuesReferences\b)/;

/** Patterns that indicate a direct `gh issue ...` CLI call. */
const DIRECT_GH_ISSUE_CLI =
  /['"`]issue['"`]\s*,\s*['"`](?:view|list|close|create|edit|comment|reopen)['"`]/;

/**
 * Patterns forbidden even inside PR-endpoint allowlisted files:
 * bare issue list/create/get/patch, sub-issues, blocked_by, GraphQL issue(number:),
 * or `gh issue ...` CLI calls.
 */
const TASK_ONLY_ENDPOINT =
  /(?:\/issues\?|\/issues['"`]|\/issues\/\$\{[^}]+\}['"`]|['"`]issues\/\$\{[^}]+\}['"`]|\bsub_issues?\b|dependencies\/blocked_by|\bissue\s*\(\s*number\s*:)/;

/**
 * Modules outside `task-store/github.ts` that legitimately touch GitHub's
 * `/issues/{pr}/(comments|labels|events)` namespace for pull requests, or
 * inspect URLs/args without making task-issue calls.
 */
const PR_OR_NON_API_ALLOWLIST = new Set([
  // Pull request comments, labels, events and merged-PR search (GitHub puts PRs under /issues/{pr}/...):
  'auto-queue.ts',
  'base-change.ts',
  'budget-rulings.ts',
  'check-request.ts',
  'collectors/fork-security.ts',
  'collectors/github.ts',
  'commands/seat-hours.ts',
  'factory-merge.ts',
  'fork-link.ts',
  'fork-release.ts',
  'land-as-is.ts',
  'main-revert.ts',
  'mergify-landed.ts',
  'pr-priority.ts',
  'queue-command.ts',
  'task-idle.ts',
  'verdict.ts',
  // URL / prompt helpers (zero GitHub issue API calls):
  'bundles.ts',
  'review-prompt.ts',
]);

/**
 * Dedicated GitHub-specific main-CI health/safety adapters (not task workflow modules).
 * Kept separate from PR_OR_NON_API_ALLOWLIST so task-only rules still cover every PR file.
 */
const GITHUB_CI_ADAPTER_ALLOWLIST = new Set([
  'main-health-github.ts',
  'main-safety-github.ts',
]);

describe('TaskStore boundary enforcement', () => {
  const allFiles = walkTs(FACTORY_ROOT);

  test('no module outside task-store/github.ts calls GitHub issue endpoints for tasks directly', () => {
    const violations: string[] = [];
    const matchedAllowlist = new Set<string>();

    for (const file of allFiles) {
      const rel = relative(FACTORY_ROOT, file);
      if (rel === 'task-store/github.ts') continue;
      const lines = codeLines(readFileSync(file, 'utf8'));

      for (const { line, text } of lines) {
        const scanned = text.replace(BROWSER_ISSUE_URL, '');
        const hitsEndpoint = DIRECT_ISSUE_ENDPOINT.test(scanned);
        const hitsCli = DIRECT_GH_ISSUE_CLI.test(scanned);
        if (!hitsEndpoint && !hitsCli) continue;

        if (GITHUB_CI_ADAPTER_ALLOWLIST.has(rel)) {
          matchedAllowlist.add(rel);
          continue;
        }
        if (PR_OR_NON_API_ALLOWLIST.has(rel)) {
          matchedAllowlist.add(rel);
          // Even in PR-endpoint files, bare task-issue endpoints and `gh issue` are forbidden.
          // Exceptions: `bundles.ts` parses `https://api.github.com/repos/.../issues/` URLs,
          // `commands/seat-hours.ts` searches `search/issues?...+is:pr+is:merged`,
          // and `verdict.ts` builds `const issuePath = repos/${repo}/issues/${number}` only
          // for PR `/comments` and `/labels` suffixes.
          const allowedNonTask =
            (rel === 'bundles.ts' &&
              scanned.includes('https://api.github.com/repos/')) ||
            (rel === 'commands/seat-hours.ts' &&
              scanned.includes('search/issues?') &&
              scanned.includes('is:pr')) ||
            (rel === 'verdict.ts' && scanned.includes('const issuePath ='));
          if (
            !allowedNonTask &&
            (hitsCli || TASK_ONLY_ENDPOINT.test(scanned))
          ) {
            violations.push(
              `${rel}:${line}: task-only issue call: ${text.trim()}`,
            );
          }
          continue;
        }
        violations.push(
          `${rel}:${line}: direct issue endpoint: ${text.trim()}`,
        );
      }
    }

    expect(violations).toEqual([]);
    // Keep the allowlist honest: every allowlisted file must still match.
    for (const rel of [
      ...PR_OR_NON_API_ALLOWLIST,
      ...GITHUB_CI_ADAPTER_ALLOWLIST,
    ]) {
      expect(matchedAllowlist.has(rel), `stale allowlist entry: ${rel}`).toBe(
        true,
      );
    }
  });

  test('core task workflow modules contain zero direct GitHub issue endpoint references', () => {
    const coreTaskModules = [
      'collectors/backlog.ts',
      'collectors/history.ts',
      'collectors/escapes.ts',
      'claims.ts',
      'close-tasks.ts',
      'desk-issues.ts',
      'ask-bodies.ts',
      'dependency-notices.ts',
      'task-main.ts',
      'recycle.ts',
      'lead-notes.ts',
      'pr-recovery.ts',
      'orphaned-pulls.ts',
    ];
    for (const rel of coreTaskModules) {
      expect(PR_OR_NON_API_ALLOWLIST.has(rel)).toBe(false);
      expect(GITHUB_CI_ADAPTER_ALLOWLIST.has(rel)).toBe(false);
      const source = readFileSync(join(FACTORY_ROOT, rel), 'utf8');
      for (const { line, text } of codeLines(source)) {
        const scanned = text.replace(BROWSER_ISSUE_URL, '');
        expect(
          DIRECT_ISSUE_ENDPOINT.test(scanned) ||
            DIRECT_GH_ISSUE_CLI.test(scanned),
          `${rel}:${line} should go through TaskStore: ${text.trim()}`,
        ).toBe(false);
      }
    }
  });
});

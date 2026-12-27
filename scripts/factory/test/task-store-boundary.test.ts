// Architectural boundary guard (issue #88):
// No module outside `scripts/factory/task-store/github.ts` may call GitHub
// issue endpoints for tasks directly. GitHub's REST API uses `/issues/{pr}/...`
// for pull request comments, labels and events; those PR-only call sites (and
// non-API URL/prompt helpers) are explicitly listed below and checked so no
// task-issue call, `search/issues` without `is:pr`, `closingIssuesReferences`
// outside `github-reads.ts`, or multi-line `gh issue` call can sneak in.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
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

/**
 * Strip JS/TS comments using TypeScript's own parser (`ts.createSourceFile`),
 * so regex literals, template expressions, JSDoc and block comments are handled
 * accurately while keeping code after `*\/` on the same line and keeping exact
 * line numbers intact.
 */
function stripComments(source: string): string {
  const sf = ts.createSourceFile(
    'scan.ts',
    source,
    ts.ScriptTarget.Latest,
    false,
  );
  const chars = source.split('');
  const blank = (ranges: readonly ts.CommentRange[] | undefined) => {
    for (const range of ranges ?? []) {
      for (let i = range.pos; i < range.end; i += 1) {
        if (chars[i] !== '\n') chars[i] = ' ';
      }
    }
  };
  const visit = (node: ts.Node) => {
    blank(ts.getLeadingCommentRanges(source, node.pos));
    blank(ts.getTrailingCommentRanges(source, node.end));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  blank(ts.getLeadingCommentRanges(source, sf.endOfFileToken.pos));
  return chars.join('');
}

/**
 * Browser links (`https://github.com/<owner>/<repo>/issues/...`) are human URLs,
 * not API endpoints (`api.github.com` is still caught).
 */
const BROWSER_ISSUE_URL = /https:\/\/github\.com\/[^\s'"]+\/issues\b/g;

/** Patterns that indicate a direct GitHub issue API endpoint or GraphQL issue query. */
const DIRECT_ISSUE_ENDPOINT =
  /(?:\/issues\b|['"`]issues\/|search\/issues|\bsub_issues?\b|dependencies\/blocked_by|\bissue\s*\(\s*number\s*:|\bclosingIssuesReferences\b)/;

/** Multi-line pattern for direct `gh issue <verb>` CLI invocations. */
const DIRECT_GH_ISSUE_CLI =
  /['"`]issue['"`]\s*,\s*['"`](?:view|list|close|create|edit|comment|reopen)['"`]/g;

/**
 * Patterns forbidden even inside PR-endpoint allowlisted files:
 * bare issue list/create/get/patch, sub-issues, blocked_by, or GraphQL issue(number:).
 */
const TASK_ONLY_ENDPOINT =
  /(?:\/issues\?|\/issues['"`]|\/issues\/\$\{[^}]+\}['"`]|['"`]issues\/\$\{[^}]+\}['"`]|\bsub_issues?\b|dependencies\/blocked_by|\bissue\s*\(\s*number\s*:)/;

/**
 * Modules outside `task-store/github.ts` that legitimately touch GitHub's
 * `/issues/{pr}/(comments|labels|events)` namespace for pull requests, or
 * inspect URLs/prompts without making task-issue calls.
 */
const PR_OR_NON_API_ALLOWLIST = new Set([
  // Pull request comments, labels, events and merged-PR search (GitHub puts PRs under /issues/{pr}/...):
  'auto-queue.ts',
  'base-change.ts',
  'budget-rulings.ts',
  'check-request.ts',
  'collectors/fork-security.ts',
  'commands/seat-hours.ts',
  'factory-merge.ts',
  'fork-link.ts',
  'fork-release.ts',
  'github-reads.ts',
  'land-as-is.ts',
  'main-revert.ts',
  'merge-queue/mergify.ts',
  'mergify-landed.ts',
  'pr-priority.ts',
  'queue-command.ts',
  'review-gates-check.ts',
  'task-idle.ts',
  'verdict.ts',
  // URL / prompt helpers (zero GitHub issue API calls):
  'bundles.ts',
  'review-prompt.ts',
]);

/**
 * Allow-lists of the commands a session may run, which make no GitHub call of
 * their own: the relay's policy names the `gh issue` forms and the issue
 * comment and label endpoints a remote session may ask it to run, as a local
 * session runs them.
 */
const SESSION_COMMAND_POLICIES = new Set(['relay/policy.ts']);

function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

/** Scan one file's source and return violations plus whether an allowlist entry matched. */
function scanFile(
  rel: string,
  source: string,
): { violations: string[]; matchedAllowlist: boolean } {
  const violations: string[] = [];
  let matchedAllowlist = false;
  const stripped = stripComments(source);
  if (SESSION_COMMAND_POLICIES.has(rel))
    return {
      violations,
      matchedAllowlist:
        DIRECT_ISSUE_ENDPOINT.test(stripped) ||
        new RegExp(DIRECT_GH_ISSUE_CLI.source).test(stripped),
    };

  // Check multi-line `gh issue <verb>` invocations across the whole comment-stripped file.
  for (const match of stripped.matchAll(DIRECT_GH_ISSUE_CLI)) {
    const line = lineOfOffset(stripped, match.index ?? 0);
    violations.push(
      `${rel}:${line}: direct gh issue CLI call: ${match[0].replace(/\s+/g, ' ')}`,
    );
  }

  const lines = stripped.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const text = lines[idx]!;
    const line = idx + 1;
    const scanned = text.replace(BROWSER_ISSUE_URL, '');
    if (!DIRECT_ISSUE_ENDPOINT.test(scanned)) continue;

    if (!PR_OR_NON_API_ALLOWLIST.has(rel)) {
      violations.push(`${rel}:${line}: direct issue endpoint: ${text.trim()}`);
      continue;
    }

    matchedAllowlist = true;
    // Reject `closingIssuesReferences` outside `github-reads.ts` (PR rollup batch).
    if (
      /\bclosingIssuesReferences\b/.test(scanned) &&
      rel !== 'github-reads.ts'
    ) {
      violations.push(
        `${rel}:${line}: closingIssuesReferences outside github-reads.ts: ${text.trim()}`,
      );
      continue;
    }
    // Reject `search/issues` unless scoped to pull requests (`is:pr`).
    if (
      /search\/issues/.test(scanned) &&
      !(rel === 'commands/seat-hours.ts' && scanned.includes('is:pr'))
    ) {
      violations.push(
        `${rel}:${line}: non-PR search/issues call: ${text.trim()}`,
      );
      continue;
    }
    // Even in PR-endpoint files, bare task-issue endpoints are forbidden.
    const allowedNonTask =
      (rel === 'bundles.ts' &&
        scanned.includes('https://api.github.com/repos/')) ||
      (rel === 'commands/seat-hours.ts' &&
        scanned.includes('search/issues?') &&
        scanned.includes('is:pr')) ||
      (rel === 'verdict.ts' && scanned.includes('const issuePath ='));
    if (!allowedNonTask && TASK_ONLY_ENDPOINT.test(scanned)) {
      violations.push(`${rel}:${line}: task-only issue call: ${text.trim()}`);
    }
  }

  return { violations, matchedAllowlist };
}

describe('TaskStore boundary enforcement', () => {
  const allFiles = walkTs(FACTORY_ROOT);

  test('no module outside task-store/github.ts calls GitHub issue endpoints for tasks directly', () => {
    const violations: string[] = [];
    const matchedAllowlist = new Set<string>();

    for (const file of allFiles) {
      const rel = relative(FACTORY_ROOT, file);
      if (rel === 'task-store/github.ts') continue;
      const result = scanFile(rel, readFileSync(file, 'utf8'));
      violations.push(...result.violations);
      if (result.matchedAllowlist) matchedAllowlist.add(rel);
    }

    expect(violations).toEqual([]);
    // Keep the allowlist honest: every allowlisted file must still match.
    for (const rel of [
      ...PR_OR_NON_API_ALLOWLIST,
      ...SESSION_COMMAND_POLICIES,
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
      'main-health-github.ts',
      'main-safety-github.ts',
    ];
    for (const rel of coreTaskModules) {
      expect(PR_OR_NON_API_ALLOWLIST.has(rel)).toBe(false);
      const { violations } = scanFile(
        rel,
        readFileSync(join(FACTORY_ROOT, rel), 'utf8'),
      );
      expect(violations, `${rel} should go through TaskStore`).toEqual([]);
    }
  });

  test('scanner catches multi-line gh issue CLI calls, code after block comments, non-PR search/issues and leaked closingIssuesReferences', () => {
    // Multi-line Prettier-formatted `gh issue close` call.
    expect(
      scanFile(
        'close-tasks.ts',
        `const result = run('gh', [\n  'issue',\n  'close',\n  String(id),\n]);\n`,
      ).violations,
    ).toEqual([
      expect.stringContaining('close-tasks.ts:2: direct gh issue CLI call'),
    ]);

    // Code following `*/` on the same line as a block comment.
    expect(
      scanFile(
        'close-tasks.ts',
        `/* comment */ run('gh', ['api', 'repos/acme/shop/issues']);\n`,
      ).violations,
    ).toEqual([
      expect.stringContaining('close-tasks.ts:1: direct issue endpoint'),
    ]);

    // `search/issues` without `is:pr`, even in an allowlisted file.
    expect(
      scanFile(
        'commands/seat-hours.ts',
        `run('gh', ['api', 'search/issues?q=repo:acme/shop+is:issue']);\n`,
      ).violations,
    ).toEqual([expect.stringContaining('non-PR search/issues call')]);

    // `closingIssuesReferences` outside `github-reads.ts`.
    expect(
      scanFile(
        'factory-merge.ts',
        `const q = 'query { pullRequest { closingIssuesReferences { totalCount } } }';\n`,
      ).violations,
    ).toEqual([
      expect.stringContaining(
        'closingIssuesReferences outside github-reads.ts',
      ),
    ]);

    // Non-BMP characters (UTF-16 surrogate pairs) before a comment must not shift comment blanking onto code.
    expect(
      scanFile(
        'close-tasks.ts',
        `const badge = '🚀🎉🔥🚀🎉🔥🚀🎉🔥🚀🎉🔥';/*c*/'repos/acme/shop/issues';\n`,
      ).violations,
    ).toEqual([
      expect.stringContaining('close-tasks.ts:1: direct issue endpoint'),
    ]);
  });
});

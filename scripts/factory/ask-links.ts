import { decisionIssue, ISSUE_NUMBER } from './issue-decisions.ts';

const GITHUB_COMMENT_PATH =
  /^\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d{0,6})$/;
const GITHUB_ISSUE_OR_PR_PATH =
  /^\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d{0,6})$/;
const COMMENT_HASH = /^#issuecomment-([1-9]\d{0,14})$/;
const TYPED_COMMENT =
  /^(issue|pr):([1-9]\d{0,6})#issuecomment-([1-9]\d{0,14})$/;
const BARE_COMMENT = /^comment:([1-9]\d{0,14})$/;
const REPO_PR = /^pr:([\w.-]+\/[\w.-]+)#([1-9]\d{0,6})$/;
const LOCAL_PR = /^pr:([1-9]\d{0,6})$/;
const REPO_SLUG = /^[\w.-]+\/[\w.-]+$/;

export interface CommentRef {
  repo?: string;
  kind?: 'issues' | 'pull';
  number?: string;
  commentId: string;
}

export interface AskLink {
  kind: 'issue' | 'comment' | 'pr';
  label: string;
  url: string;
}

export interface AskBodyEntry {
  comment_id: string;
  body: string;
  url?: string;
  issue?: string;
  repo?: string;
  updated_at?: string;
  fetched_at: string;
}

function hasControlOrSpace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Only HTTPS links on `github.com` (no credentials, no custom port, no control
 * characters) are ever turned into clickable anchors on the dashboard.
 */
export function safeGithubUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrSpace(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname.toLowerCase() !== 'github.com') return null;
  if (url.username || url.password || url.port) return null;
  if (hasControlOrSpace(url.href)) return null;
  return url.href;
}

/** Parse a GitHub issue/PR comment reference from `--context` or `--link`. */
export function parseCommentRef(raw: string): CommentRef | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const typed = TYPED_COMMENT.exec(text);
  if (typed)
    return {
      kind: typed[1] === 'pr' ? 'pull' : 'issues',
      number: typed[2]!,
      commentId: typed[3]!,
    };
  const bare = BARE_COMMENT.exec(text);
  if (bare) return { commentId: bare[1]! };
  const candidate = text.startsWith('url:') ? text.slice(4) : text;
  const safe = safeGithubUrl(candidate);
  if (!safe) return null;
  const url = new URL(safe);
  if (url.search) return null;
  const path = GITHUB_COMMENT_PATH.exec(url.pathname);
  const hash = COMMENT_HASH.exec(url.hash);
  if (!path || !hash) return null;
  return {
    repo: path[1]!,
    kind: path[2] as 'issues' | 'pull',
    number: path[3]!,
    commentId: hash[1]!,
  };
}

/** First linked GitHub comment on an ask (`fields.context` before `links`). */
export function askCommentRef(ask: {
  fields?: Record<string, unknown>;
  links?: readonly string[];
  askIssue?: string | null;
}): CommentRef | null {
  const candidates: string[] = [];
  if (typeof ask.fields?.context === 'string')
    candidates.push(ask.fields.context);
  for (const link of ask.links ?? [])
    if (typeof link === 'string') candidates.push(link);
  for (const candidate of candidates) {
    const ref = parseCommentRef(candidate);
    if (!ref) continue;
    if (!ref.number && ref.kind !== 'pull') {
      const issue = decisionIssue(ask);
      if (issue) return { ...ref, kind: 'issues', number: issue };
    }
    return ref;
  }
  return null;
}

function validRepo(repo: string | undefined): string | undefined {
  return repo && REPO_SLUG.test(repo) ? repo : undefined;
}

function sameRepo(a: string, b: string | undefined) {
  return Boolean(b && a.toLowerCase() === b.toLowerCase());
}

/**
 * Clickable `https://github.com/` links for an ask card: issue(s), comment(s),
 * and pull request(s), deduplicated and ordered issue -> comment -> PR.
 */
export function askCardLinks(
  ask: {
    fields?: Record<string, unknown>;
    links?: readonly string[];
    askIssue?: string | null;
  },
  repository: string | undefined,
  bodyMeta?: Pick<AskBodyEntry, 'url' | 'issue' | 'repo'>,
): AskLink[] {
  const baseRepo = validRepo(repository);
  const seen = new Set<string>();
  const issues: AskLink[] = [];
  const comments: AskLink[] = [];
  const prs: AskLink[] = [];
  const add = (
    bucket: AskLink[],
    kind: AskLink['kind'],
    label: string,
    rawUrl: string,
  ) => {
    const url = safeGithubUrl(rawUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    bucket.push({ kind, label, url });
  };
  const issueLabel = (repo: string, n: string) =>
    sameRepo(repo, baseRepo) ? `Issue #${n}` : `Issue ${repo}#${n}`;
  const prLabel = (repo: string, n: string) =>
    sameRepo(repo, baseRepo) ? `PR #${n}` : `PR ${repo}#${n}`;

  const bodyRef = bodyMeta?.url ? parseCommentRef(bodyMeta.url) : null;
  const addRef = (raw: string) => {
    const comment = parseCommentRef(raw);
    if (comment) {
      const matchedBody =
        bodyRef && bodyRef.commentId === comment.commentId ? bodyRef : null;
      const repo =
        validRepo(comment.repo) ??
        validRepo(matchedBody?.repo) ??
        validRepo(bodyMeta?.repo) ??
        baseRepo;
      const number =
        comment.number ??
        matchedBody?.number ??
        bodyMeta?.issue ??
        decisionIssue(ask) ??
        undefined;
      const kind = comment.kind ?? matchedBody?.kind ?? 'issues';
      if (repo && number) {
        if (kind === 'pull')
          add(
            prs,
            'pr',
            prLabel(repo, number),
            `https://github.com/${repo}/pull/${number}`,
          );
        else
          add(
            issues,
            'issue',
            issueLabel(repo, number),
            `https://github.com/${repo}/issues/${number}`,
          );
        add(
          comments,
          'comment',
          'Comment',
          `https://github.com/${repo}/${kind}/${number}#issuecomment-${comment.commentId}`,
        );
      } else if (bodyMeta?.url) {
        add(comments, 'comment', 'Comment', bodyMeta.url);
      }
      return;
    }

    if (raw.startsWith('issue:') && ISSUE_NUMBER.test(raw.slice(6))) {
      const n = raw.slice(6);
      if (baseRepo)
        add(
          issues,
          'issue',
          issueLabel(baseRepo, n),
          `https://github.com/${baseRepo}/issues/${n}`,
        );
      return;
    }

    const localPr = LOCAL_PR.exec(raw);
    if (localPr) {
      if (baseRepo)
        add(
          prs,
          'pr',
          prLabel(baseRepo, localPr[1]!),
          `https://github.com/${baseRepo}/pull/${localPr[1]!}`,
        );
      return;
    }

    const repoPr = REPO_PR.exec(raw);
    if (repoPr) {
      add(
        prs,
        'pr',
        prLabel(repoPr[1]!, repoPr[2]!),
        `https://github.com/${repoPr[1]!}/pull/${repoPr[2]!}`,
      );
      return;
    }

    if (raw.startsWith('url:')) {
      const safe = safeGithubUrl(raw.slice(4));
      if (!safe) return;
      const url = new URL(safe);
      const match = GITHUB_ISSUE_OR_PR_PATH.exec(url.pathname);
      if (!match || url.search) return;
      const [, repo, kind, number] = match;
      if (kind === 'pull')
        add(
          prs,
          'pr',
          prLabel(repo!, number!),
          `https://github.com/${repo!}/pull/${number!}`,
        );
      else
        add(
          issues,
          'issue',
          issueLabel(repo!, number!),
          `https://github.com/${repo!}/issues/${number!}`,
        );
    }
  };

  for (const link of ask.links ?? [])
    if (typeof link === 'string') addRef(link);
  if (typeof ask.fields?.context === 'string') addRef(ask.fields.context);

  const issue = decisionIssue(ask);
  if (issue && baseRepo)
    add(
      issues,
      'issue',
      issueLabel(baseRepo, issue),
      `https://github.com/${baseRepo}/issues/${issue}`,
    );

  if (bodyMeta?.url) add(comments, 'comment', 'Comment', bodyMeta.url);

  if (comments.length > 1) {
    for (const [index, entry] of comments.entries())
      entry.label = `Comment ${index + 1}`;
  }
  return [...issues, ...comments, ...prs];
}

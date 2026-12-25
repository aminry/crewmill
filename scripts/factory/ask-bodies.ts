import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  askCommentRef,
  safeGithubUrl,
  type AskBodyEntry,
  type CommentRef,
} from './ask-links.ts';
import type { FactoryState } from './fold.ts';
import { ensureRoot, refuseRealFactoryHome, type Paths } from './log.ts';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';
import { stamp } from './schema.ts';
import { taskStore, type TaskStore } from './task-store/index.ts';

export const ASK_BODIES_FILE = 'ask-bodies.json';
/** Cap stored comment Markdown so a huge comment cannot bloat state.json. */
export const MAX_ASK_BODY = 32_768;
/** Re-check an open ask's linked comment at most every 5 minutes. */
export const ASK_BODY_TTL_MS = 5 * 60_000;

const TRUNCATION_NOTE = '\n\n...(truncated)';
const COMMENT_ID = /^[1-9]\d{0,14}$/;
const ISSUE_NUMBER = /^[1-9]\d{0,6}$/;

function validEntry(raw: unknown): AskBodyEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.comment_id !== 'string' ||
    !COMMENT_ID.test(obj.comment_id) ||
    typeof obj.body !== 'string' ||
    typeof obj.fetched_at !== 'string' ||
    !Number.isFinite(Date.parse(obj.fetched_at))
  )
    return null;
  const url =
    typeof obj.url === 'string'
      ? (safeGithubUrl(obj.url) ?? undefined)
      : undefined;
  const issue =
    typeof obj.issue === 'string' && ISSUE_NUMBER.test(obj.issue)
      ? obj.issue
      : undefined;
  const repo =
    typeof obj.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(obj.repo)
      ? obj.repo
      : undefined;
  const updated_at =
    typeof obj.updated_at === 'string' &&
    Number.isFinite(Date.parse(obj.updated_at))
      ? obj.updated_at
      : undefined;
  return {
    comment_id: obj.comment_id,
    body: obj.body.slice(0, MAX_ASK_BODY + TRUNCATION_NOTE.length),
    ...(url ? { url } : {}),
    ...(issue ? { issue } : {}),
    ...(repo ? { repo } : {}),
    ...(updated_at ? { updated_at } : {}),
    fetched_at: obj.fetched_at,
  };
}

/** Read cached collector-fetched ask comment bodies, optionally filtered to open asks. */
export function readAskBodies(
  root: string,
  openAsks?: readonly string[],
): Record<string, AskBodyEntry> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, ASK_BODIES_FILE), 'utf8'));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowed = openAsks ? new Set(openAsks) : null;
  const out: Record<string, AskBodyEntry> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (allowed && !allowed.has(key)) continue;
    const entry = validEntry(value);
    if (entry) out[key] = entry;
  }
  return out;
}

export function writeAskBodies(
  paths: Paths,
  entries: Record<string, AskBodyEntry>,
) {
  const file = join(paths.root, ASK_BODIES_FILE);
  refuseRealFactoryHome(file);
  ensureRoot(paths);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function capBody(body: string): string {
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.length <= MAX_ASK_BODY) return normalized;
  return normalized.slice(0, MAX_ASK_BODY) + TRUNCATION_NOTE;
}

function fetchCommentBody(
  store: TaskStore,
  ref: CommentRef,
  now: Date,
): AskBodyEntry | null {
  if (ref.repo && ref.repo.toLowerCase() !== PRODUCT.repo.toLowerCase())
    return null;
  const comment = store.getComment(ref.commentId);
  if (!comment || !comment.isOwner || !comment.taskId) return null;
  if (ref.number && comment.taskId !== ref.number) return null;
  const issue = comment.taskId;
  const kind = ref.kind ?? 'issues';
  const htmlUrl =
    typeof comment.url === 'string' ? safeGithubUrl(comment.url) : null;
  const fallbackUrl = safeGithubUrl(
    `https://github.com/${PRODUCT.repo}/${kind}/${issue}#issuecomment-${ref.commentId}`,
  );
  const url =
    htmlUrl &&
    new URL(htmlUrl).pathname
      .toLowerCase()
      .startsWith(`/${PRODUCT.repo.toLowerCase()}/`)
      ? htmlUrl
      : (fallbackUrl ?? undefined);
  const updated_at =
    typeof comment.updatedAt === 'string' &&
    Number.isFinite(Date.parse(comment.updatedAt))
      ? comment.updatedAt
      : undefined;
  return {
    comment_id: ref.commentId,
    body: capBody(comment.body),
    ...(url ? { url } : {}),
    ...(issue ? { issue } : {}),
    repo: PRODUCT.repo,
    ...(updated_at ? { updated_at } : {}),
    fetched_at: stamp(now),
  };
}

/**
 * Fetch and cache linked task comment bodies for open owner asks.
 * Runs in the collector, never in the browser. Only reads comments from this
 * project's own repository (`PRODUCT.repo`).
 */
export function syncAskBodies(ctx: {
  state: FactoryState;
  run: Runner;
  paths: Paths;
  now: Date;
  store?: TaskStore;
}): string[] {
  const store = ctx.store ?? taskStore(ctx.run);
  const existing = readAskBodies(ctx.paths.root);
  const next: Record<string, AskBodyEntry> = {};
  const errors: string[] = [];
  const nowMs = ctx.now.getTime();
  for (const key of ctx.state.asks_open) {
    const subject = ctx.state.subjects[key];
    if (
      !subject ||
      subject.kind !== 'ask' ||
      subject.state !== 'open' ||
      subject.fields.for !== 'owner'
    )
      continue;
    const ref = askCommentRef(subject);
    if (!ref) continue;
    if (ref.repo && ref.repo.toLowerCase() !== PRODUCT.repo.toLowerCase())
      continue;
    const cached = existing[key];
    if (
      cached &&
      cached.comment_id === ref.commentId &&
      nowMs - Date.parse(cached.fetched_at) < ASK_BODY_TTL_MS
    ) {
      next[key] = cached;
      continue;
    }
    const fetched = fetchCommentBody(store, ref, ctx.now);
    if (fetched) {
      next[key] = fetched;
    } else {
      if (cached && cached.comment_id === ref.commentId) next[key] = cached;
      errors.push(`${key} comment ${ref.commentId}`);
    }
  }
  if (JSON.stringify(existing) !== JSON.stringify(next))
    writeAskBodies(ctx.paths, next);
  return errors;
}

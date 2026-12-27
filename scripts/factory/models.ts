import { repositoryEvents } from './fold.ts';
import { productNames } from './repository-identity.ts';
// Per-model builder outcome reports by work type (role label and project-configured
// work kind), for `crewmill models` and the weekly cost report (issue #348).
//
// Reads local factory records only (events.jsonl, task-costs.json,
// cost-snapshots.jsonl, review-sessions.json and the review archive,
// and single-PR changed paths from the local project checkout's git log):
// zero GitHub API calls, and no dependency on single-project `project.ts`
// globals so one command can aggregate every registered project.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitEnvironment } from './project-bootstrap.ts';
import { readArchiveSlice, reviewArchiveFiles } from './review-archive.ts';
import { withSecondSeats } from './project-roles.ts';
import type { ProjectFile, WorkKindsConfig } from './project-types.ts';
import { realRunner, type Runner } from './runner.ts';
import { standardListPrice, utcDayOf } from './prices.ts';

/** Normalized model identifier: strips any leading `provider/` prefix. */
export function normalizeModel(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'unknown';
  const slash = trimmed.lastIndexOf('/');
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return base || 'unknown';
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const RE_START =
  /^started ([0-9a-f]{8}) for issue (\d+)(.*?) \(model ([^,]+), mode ([^)]+)\)$/;
const RE_RECYC =
  /^recycled ([0-9a-f]{8}) to ([0-9a-f]{8})(?:: (.*?))?(?: \(mode (.*?) to (.*?), model (\S+) to (\S+)\))?$/;
const RE_ARCH = /^archived ([0-9a-f]{8})(?: again[^:]*)?: (.*)$/;
const RE_HARDSTOP_OF = /hard stop of ([0-9a-f]{8})/;
const RE_LEFTBEHIND_OF = /left-behind archive of ([0-9a-f]{8})/;
const RE_BRANCH_ISSUE = /(?:^|\/|-)issue-(\d+)(?:\b|-)/;
const RE_ISSUE_REF = /^(?:issue:)?([1-9]\d*)$/;
const RE_TRAIN_LIKE = /^(?:Hand )?Train \d+/;
const RE_PR_SUFFIX = /\(#([1-9]\d*)\)$/;

const LIVE_RECENCY_MS = 4 * 3_600_000;
const CLUSTER_WINDOW_MS = 10 * 60_000;
const CLUSTER_MIN_SIZE = 3;

export type ChurnKind = 'crash' | 'idleclose' | 'leftbehind';
type SessionEventType = ChurnKind | 'handover' | 'hardstop';

const CHURN_TYPES = new Set<SessionEventType>([
  'crash',
  'idleclose',
  'leftbehind',
]);

interface SessionEvent {
  ts: string;
  type: SessionEventType;
}

interface TaskCostEntry {
  slot?: string;
  issue?: string | null;
  model?: string | null;
  cost?: number | null;
  elapsedMs?: number;
  tokens?: { input?: number; cached?: number; output?: number } | null;
  at?: string;
}

interface HardStopEntry {
  slot?: string;
  issue?: string | null;
  startedAt?: string;
  archivedAt?: string;
  /** `'left'` for left-behind early-closure archives (churn); absent for 8-hour hard stops. */
  kind?: string;
}

interface TaskCostsFile {
  finished?: Record<string, TaskCostEntry>;
  hardStops?: Record<string, HardStopEntry>;
}

interface RawSession {
  sid: string;
  fullId?: string;
  role?: string;
  model?: string;
  start?: string;
  end?: string;
  endWhy?: string;
  parent?: string;
  issues: string[];
  events: SessionEvent[];
  tc?: TaskCostEntry;
}

interface RawIssue {
  state?: string;
  since?: string;
  closedAs?: string | null;
  closedAt?: string | null;
  taskRole?: string | null;
  flaky?: boolean;
  bug?: boolean;
  wave?: string | null;
  epic?: string | null;
  mainRed?: boolean;
  labels?: string[];
}

interface RawPr {
  owners: string[];
  ownerRole?: string;
  branch?: string;
  labels: string[];
  /** Issues closed/fixed/handed off by this PR (counts for landing). */
  closingIssues: Set<string>;
  /** All issues linked to this PR including `refs` and branch name (for path/kind lookup). */
  linkedIssues: Set<string>;
  g5EventVerdicts: Set<string>;
  g5EventChanges: boolean;
  merged: boolean;
  landedAt?: string;
  escapeIssues: Set<string>;
}

interface ReviewRow {
  requestedAt?: string;
  id?: string;
  repo?: string;
  number?: number;
  reviewer?: string;
  proofPlan?: boolean;
  status?: string;
  verdict?: { word?: string };
}

export interface LiveTokenReading {
  tokenDays?: string[];
  tokens?: Record<
    string,
    | { days?: Record<string, { dollars?: number; unpriced?: number }> }
    | undefined
  >;
}

export interface AnalyzeProjectOptions {
  /** Project identifier (registry id or team slug). */
  id: string;
  /** Project home directory holding events.jsonl, task-costs.json, etc. */
  home: string;
  /** Effective project configuration (defaults + operations). */
  config: ProjectFile;
  /** Project git checkout (optional; used to read single-PR changed paths). */
  checkout?: string;
  /** Inclusive UTC ISO lower bound on session start. */
  since?: string;
  /** Exclusive UTC ISO upper bound on session start. */
  until?: string;
  /** Reference timestamp for live/in-flight calculation (defaults to now). */
  now?: Date;
  /** Optional live token reading (for example, already computed by `weekReport`). */
  liveTokens?: LiveTokenReading;
  /** Runner for local git log (defaults to `realRunner`). */
  run?: Runner;
  /** Optional pre-supplied changed paths by PR number string (e.g. for tests). */
  prPaths?: ReadonlyMap<string, readonly string[]>;
}

export type OutcomeKind = 'landed' | 'handed' | 'inflight';
export type HandedReason = 'other-model' | 'closed-not-completed' | 'open';

export interface AnalyzedSession {
  project: string;
  sid: string;
  role: string;
  seatLabel: string;
  model: string;
  start: string;
  end: string | null;
  hours: number;
  cost: number | null;
  issues: string[];
  /** Slice attributions for this session: one per issue (weight = 1/k), or one fallback when no issue. */
  slices: {
    role: string;
    kind: string;
    weight: number;
  }[];
  churnEvents: { ts: string; type: ChurnKind; sid: string }[];
  hardStops: number;
}

export interface AnalyzedOutcome {
  project: string;
  model: string;
  issue: string;
  /** Stable internal key when two repositories used the same number. */
  historicalIssue?: string;
  owned: boolean;
  outcome: OutcomeKind;
  handedReason?: HandedReason;
  role: string;
  kind: string;
}

export interface AnalyzedReview {
  project: string;
  model: string;
  pr: string;
  rounds: number;
  hasChanges: boolean;
  role: string;
  kind: string;
}

export interface AnalyzedEscape {
  project: string;
  model: string;
  pr: string;
  issues: string[];
  role: string;
  kind: string;
}

export interface ProjectModelDataset {
  id: string;
  name: string;
  repo: string;
  mixedIssues: number;
  totalIssues: number;
  landedIssues: number;
  sessions: AnalyzedSession[];
  outcomes: AnalyzedOutcome[];
  reviews: AnalyzedReview[];
  escapes: AnalyzedEscape[];
}

export interface ModelMetrics {
  sessions: number;
  issues: number;
  ownedIssues: number;
  landed: number;
  handed: number;
  handedBreakdown: {
    otherModel: number;
    closedNotCompleted: number;
    open: number;
  };
  inFlight: number;
  /** `landed / (landed + handed)` (in-flight excluded), or null if none finished. */
  outcomeRate: number | null;
  builderDollars: number;
  pricedSessions: number;
  /** All builder dollars in the slice divided by `landed`, or null if `landed === 0` or `pricedSessions === 0`. */
  costPerLanded: number | null;
  medianSessionHours: number | null;
  totalSessionHours: number;
  prsReviewed: number;
  medianG5Rounds: number | null;
  meanG5Rounds: number | null;
  g5ChangesShare: number | null;
  escapedPrs: number;
  escapeIssues: number;
  churnEvents: number;
  churnPer10h: number | null;
  isolatedChurnPer10h: number | null;
  hardStops: number;
  hardStopsPer10h: number | null;
}

export interface ModelRow extends ModelMetrics {
  model: string;
}

export interface ModelRoleRow extends ModelMetrics {
  model: string;
  role: string;
}

export interface ModelKindRow extends ModelMetrics {
  model: string;
  kind: string;
}

export interface ModelSummary {
  totals: {
    sessions: number;
    issues: number;
    mixedIssues: number;
    landedIssues: number;
  };
  byModel: ModelRow[];
  byModelRole: ModelRoleRow[];
  byModelKind: ModelKindRow[];
}

export interface ProjectModelReport extends ModelSummary {
  id: string;
  name: string;
  repo: string;
}

export interface MultiProjectModelReport {
  window: {
    since: string | null;
    until: string | null;
    generatedAt: string;
  };
  projects: ProjectModelReport[];
  total: ModelSummary;
}

interface CompiledKindRule {
  kind: string;
  labels: ReadonlySet<string>;
  paths: RegExp[];
  pathsMatch: 'any' | 'all';
}

function compileWorkKinds(config: ProjectFile): {
  defaultKind: string;
  rules: CompiledKindRule[];
} {
  const configured: WorkKindsConfig | undefined = config.workKinds;
  if (configured) {
    return {
      defaultKind: configured.default,
      rules: configured.rules.map((rule) => ({
        kind: rule.kind,
        labels: new Set(rule.labels ?? []),
        paths: (rule.paths ?? []).map(
          ({ source, flags }) => new RegExp(source, flags),
        ),
        pathsMatch: rule.pathsMatch ?? 'any',
      })),
    };
  }
  return {
    defaultKind: 'feature',
    rules: [
      {
        kind: 'flaky',
        labels: new Set([config.product.labels.flaky]),
        paths: [],
        pathsMatch: 'any',
      },
      {
        kind: 'bug',
        labels: new Set([config.product.labels.bug]),
        paths: [],
        pathsMatch: 'any',
      },
    ],
  };
}

/** Classify a work item from its labels and changed paths using project config. */
export function classifyWorkKind(
  labels: ReadonlySet<string>,
  paths: readonly string[],
  config: ProjectFile,
): string {
  const { defaultKind, rules } = compileWorkKinds(config);
  for (const rule of rules) {
    if (rule.labels.size > 0) {
      for (const label of rule.labels) {
        if (labels.has(label)) return rule.kind;
      }
    }
    if (rule.paths.length > 0 && paths.length > 0) {
      const matched =
        rule.pathsMatch === 'all'
          ? paths.every((path) => rule.paths.some((rx) => rx.test(path)))
          : paths.some((path) => rule.paths.some((rx) => rx.test(path)));
      if (matched) return rule.kind;
    }
  }
  return defaultKind;
}

function makeBuilderClassifier(config: ProjectFile) {
  const allSeats = withSecondSeats(config.builderSeats);
  const configuredRoles = new Set(allSeats.map((seat) => seat.role));
  const seatLabelByRole = new Map(
    allSeats.map((seat) => [seat.role, seat.label]),
  );
  const excluded = new Set([
    config.task.desk,
    'lead',
    'rm',
    'release-manager',
    'g5',
    'g6',
    config.review.roles.g5.label,
    config.review.roles.g6.label,
    ...config.reportOnlyRoles,
    ...config.retiredRoles,
  ]);
  const labelPatterns = [
    ...new Set(config.builderSeats.map((seat) => seat.label)),
  ].map((label) => ({
    label,
    pattern: new RegExp(`^${escapeRegExp(label)}(?:-[a-z])?(?:-2)?$`),
  }));

  const isBuilder = (role: string): boolean => {
    if (!role) return false;
    if (configuredRoles.has(role)) return true;
    if (excluded.has(role)) return false;
    return labelPatterns.some(({ pattern }) => pattern.test(role));
  };

  const seatLabelOf = (role: string): string => {
    const direct = seatLabelByRole.get(role);
    if (direct) return direct;
    const matched = labelPatterns.find(({ pattern }) => pattern.test(role));
    return matched?.label ?? 'unlabelled';
  };

  return { isBuilder, seatLabelOf };
}

function readJsonIfPresent<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Read single-PR squash commit changed paths from local git history (zero GitHub calls). */
export function readLandedPrPaths(
  checkout: string,
  base: string,
  run: Runner = realRunner,
  since?: string,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!checkout || !existsSync(checkout)) return result;
  const gitSince =
    since && Number.isFinite(Date.parse(since))
      ? new Date(Date.parse(since) - 7 * 86_400_000).toISOString()
      : undefined;
  const refs = [
    `refs/remotes/origin/${base}`,
    `origin/${base}`,
    `refs/heads/${base}`,
    'HEAD',
  ];
  const env = gitEnvironment();
  let stdout = '';
  for (const ref of refs) {
    const args = [
      '-C',
      checkout,
      '--no-replace-objects',
      'log',
      '--first-parent',
      '--name-only',
      '--format=COMMIT\t%s',
      ...(gitSince ? [`--since=${gitSince}`] : []),
      '--end-of-options',
      ref,
      '--',
    ];
    const out = run('git', args, { timeoutMs: 15_000, env });
    if (out.code === 0) {
      stdout = out.stdout;
      break;
    }
  }
  if (!stdout) return result;
  let currentPr: string | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd();
    if (line.startsWith('COMMIT\t')) {
      const subject = line.slice('COMMIT\t'.length);
      if (RE_TRAIN_LIKE.test(subject)) {
        currentPr = null;
      } else {
        const match = RE_PR_SUFFIX.exec(subject);
        currentPr = match ? match[1]! : null;
        if (currentPr && !result.has(currentPr)) result.set(currentPr, []);
      }
      continue;
    }
    if (!currentPr || !line) continue;
    const files = result.get(currentPr);
    if (files && !files.includes(line)) files.push(line);
  }
  return result;
}

const refusedArchive = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ELOOP' ||
  (error instanceof Error &&
    error.message === 'Unreadable review session archive');

/**
 * A repository's review rows, live and archived: every archive file, since
 * whether a project has review rows at all decides how rounds are counted.
 */
function readReviewRows(
  home: string,
  repo: string,
  boundaries: ReturnType<typeof repositoryEvents>,
): ReviewRow[] {
  const byId = new Map<string, ReviewRow>();
  const anonymous: ReviewRow[] = [];
  const ingest = (row: ReviewRow) => {
    if (!row || typeof row !== 'object') return;
    if (row.id) byId.set(row.id, row);
    else anonymous.push(row);
  };
  // The live file first, as review-request.ts reads it, so a compaction
  // between the reads never hides a row; a live row wins over its archived copy.
  const current = readJsonIfPresent<ReviewRow[]>(
    join(home, 'review-sessions.json'),
  );
  for (const file of reviewArchiveFiles(home)) {
    let values: unknown[];
    try {
      values = readArchiveSlice(file).values;
    } catch (error) {
      // A file that is not a regular one (a symlink, a folder) is left out of
      // the report; any other failure to read stops it, as before.
      if (!refusedArchive(error)) throw error;
      continue;
    }
    for (const value of values) ingest(value as ReviewRow);
  }
  if (Array.isArray(current)) {
    for (const row of current) ingest(row);
  }
  const matches = productNames(repo, boundaries);
  return [...byId.values(), ...anonymous].filter(
    (row) => typeof row.repo === 'string' && matches(row.repo, row.requestedAt),
  );
}

function readSnapshotCosts(
  home: string,
  liveTokens?: LiveTokenReading,
): {
  listBySid: Map<string, number>;
  paseoBySid: Map<string, number>;
} {
  const bySidDay = new Map<string, number>();
  const paseoBySid = new Map<string, number>();
  const ingestTokens = (tokens: LiveTokenReading['tokens']) => {
    if (!tokens) return;
    for (const [agentId, entry] of Object.entries(tokens)) {
      const sid = agentId.slice(0, 8);
      for (const [day, usage] of Object.entries(entry?.days ?? {})) {
        const dollars = usage?.dollars;
        const unpriced = usage?.unpriced ?? 0;
        if (
          typeof dollars === 'number' &&
          Number.isFinite(dollars) &&
          dollars >= 0 &&
          !(dollars === 0 && unpriced > 0)
        ) {
          bySidDay.set(`${sid}\0${day}`, dollars);
        }
      }
    }
  };
  const file = join(home, 'cost-snapshots.jsonl');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const snap = JSON.parse(line) as {
          agents?: Record<string, { cost?: number }>;
          tokens?: LiveTokenReading['tokens'];
        };
        for (const [agentId, agent] of Object.entries(snap.agents ?? {})) {
          const cost = agent?.cost;
          if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
            const sid = agentId.slice(0, 8);
            const prev = paseoBySid.get(sid) ?? 0;
            if (cost > prev) paseoBySid.set(sid, cost);
          }
        }
        ingestTokens(snap.tokens);
      } catch {
        // Skip malformed snapshot line.
      }
    }
  }
  if (liveTokens?.tokens) ingestTokens(liveTokens.tokens);
  const listBySid = new Map<string, number>();
  for (const [key, dollars] of bySidDay) {
    const sid = key.slice(0, key.indexOf('\0'));
    listBySid.set(sid, (listBySid.get(sid) ?? 0) + dollars);
  }
  return { listBySid, paseoBySid };
}

/** A session's token totals at list price on `day`, the UTC day it ended. */
function tokenFallbackDollars(
  model: string,
  tokens: TaskCostEntry['tokens'],
  day: string,
): number | null {
  if (!tokens) return null;
  const input = tokens.input ?? 0;
  const cached = tokens.cached ?? 0;
  const output = tokens.output ?? 0;
  if (input === 0 && cached === 0 && output === 0) return null;
  return standardListPrice(
    model,
    {
      input: Math.max(0, input - cached),
      write5m: 0,
      write1h: 0,
      read: cached,
      output,
    },
    day,
  );
}

function readLiveAgentSids(home: string): Set<string> {
  const live = new Set<string>();
  const state = readJsonIfPresent<{
    subjects?: Record<
      string,
      { kind?: string; state?: string; fields?: { agent?: unknown } }
    >;
  }>(join(home, 'state.json'));
  for (const subject of Object.values(state?.subjects ?? {})) {
    if (subject.kind !== 'agent' || subject.state === 'gone') continue;
    const agent = subject.fields?.agent;
    if (typeof agent === 'string' && agent.length >= 8) {
      live.add(agent.slice(0, 8));
    }
  }
  return live;
}

/** Collect raw builder sessions, outcomes, reviews and escapes for one project. */
export function collectProjectModelData(
  options: AnalyzeProjectOptions,
): ProjectModelDataset {
  const { id, home, config, checkout, since, until, liveTokens } = options;
  const now = options.now ?? new Date();
  const refNowMs =
    until && Number.isFinite(Date.parse(until))
      ? Math.min(now.getTime(), Date.parse(until))
      : now.getTime();
  const { isBuilder, seatLabelOf } = makeBuilderClassifier(config);

  const sessions = new Map<string, RawSession>();
  const getSession = (sid: string): RawSession => {
    let existing = sessions.get(sid);
    if (!existing) {
      existing = { sid, issues: [], events: [] };
      sessions.set(sid, existing);
    }
    return existing;
  };
  const addIssue = (session: RawSession, issue: string) => {
    if (issue && !session.issues.includes(issue)) session.issues.push(issue);
  };

  const prs = new Map<string, RawPr>();
  const getPr = (num: string): RawPr => {
    let existing = prs.get(num);
    if (!existing) {
      existing = {
        owners: [],
        labels: [],
        closingIssues: new Set(),
        linkedIssues: new Set(),
        g5EventVerdicts: new Set(),
        g5EventChanges: false,
        merged: false,
        escapeIssues: new Set(),
      };
      prs.set(num, existing);
    }
    return existing;
  };

  const issues = new Map<string, RawIssue>();
  const getIssue = (num: string): RawIssue => {
    let existing = issues.get(num);
    if (!existing) {
      existing = {};
      issues.set(num, existing);
    }
    return existing;
  };

  const claims = new Map<
    string,
    { ts: string; issue: string; role: string }[]
  >();
  const lastSeen = new Map<string, string>();
  const bumpSeen = (sid: string, ts: string) => {
    if (!sid || !ts) return;
    const prev = lastSeen.get(sid);
    if (!prev || ts > prev) lastSeen.set(sid, ts);
  };

  const eventsPath = join(home, 'events.jsonl');
  const lines = existsSync(eventsPath)
    ? readFileSync(eventsPath, 'utf8').split('\n')
    : [];
  const boundaries = repositoryEvents(lines);
  const partitions = boundaries.filter((entry) => entry.cut !== undefined);
  // Only current numbers join the current checkout and slug-keyed review files.
  // Prefix retired numbers internally so reports can still display the original number.
  const scope = (number: string, ts?: string, position = 0) => {
    const period =
      ts &&
      partitions.find(
        (p) => position < p.line && Date.parse(ts) <= Date.parse(p.cut!),
      );
    return period ? period.line + ':' + number : number;
  };
  const visible = (value: string) => value.split(':').at(-1)!;
  if (lines.length) {
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const event = raw as {
        by?: unknown;
        op?: unknown;
        subject?: unknown;
        ts?: unknown;
        state?: unknown;
        note?: unknown;
        fields?: unknown;
      };
      const by = typeof event.by === 'string' ? event.by : '';
      const op = typeof event.op === 'string' ? event.op : '';
      const subject = typeof event.subject === 'string' ? event.subject : '';
      const ts = typeof event.ts === 'string' ? event.ts : '';
      const eventState =
        typeof event.state === 'string' ? event.state : undefined;
      const eventNote = typeof event.note === 'string' ? event.note : '';
      const colon = subject.indexOf(':');
      const kind = colon >= 0 ? subject.slice(0, colon) : subject;
      const local = (number: string) => scope(number, ts, index + 1);
      const number = colon >= 0 ? subject.slice(colon + 1) : '';
      const key = kind === 'issue' || kind === 'pr' ? local(number) : number;
      const fields =
        event.fields &&
        typeof event.fields === 'object' &&
        !Array.isArray(event.fields)
          ? (event.fields as Record<string, unknown>)
          : {};

      // Track last-seen timestamps for sessions referenced in structured fields or `by`.
      if (by.includes(':') && !by.startsWith('collector:')) {
        const bySid8 = by.slice(by.indexOf(':') + 1, by.indexOf(':') + 9);
        if (/^[0-9a-f]{8}$/.test(bySid8)) bumpSeen(bySid8, ts);
      }
      if (typeof fields.agent === 'string' && fields.agent.length >= 8) {
        bumpSeen(fields.agent.slice(0, 8), ts);
      }
      if (Array.isArray(fields.sessions)) {
        for (const item of fields.sessions) {
          if (typeof item === 'string' && item.length >= 8) {
            bumpSeen(item.slice(0, 8), ts);
          }
        }
      }
      if (typeof fields.owner === 'string' && fields.owner.length >= 8) {
        bumpSeen(fields.owner.slice(0, 8), ts);
      }

      if (by === 'collector:recycle' && op === 'note' && kind === 'agent') {
        const note = eventNote;
        const role = key;
        const startMatch = RE_START.exec(note);
        if (startMatch) {
          const [, sid, issueNum, extra, rawModel] = startMatch;
          const session = getSession(sid!);
          session.role ??= role;
          session.start ??= ts;
          session.model ??= normalizeModel(rawModel);
          addIssue(session, local(issueNum!));
          bumpSeen(sid!, ts);
          const hs = RE_HARDSTOP_OF.exec(extra ?? '');
          if (hs) {
            getSession(hs[1]!).events.push({ ts, type: 'hardstop' });
            bumpSeen(hs[1]!, ts);
          }
          const lb = RE_LEFTBEHIND_OF.exec(extra ?? '');
          if (lb) {
            getSession(lb[1]!).events.push({ ts, type: 'leftbehind' });
            bumpSeen(lb[1]!, ts);
          }
          continue;
        }
        const recycMatch = RE_RECYC.exec(note);
        if (recycMatch) {
          const [, oldSid, newSid, rawReason, , , oldModel, newModel] =
            recycMatch;
          const reason = rawReason ?? '';
          const oldSession = getSession(oldSid!);
          oldSession.role ??= role;
          if (oldModel && oldModel !== 'unknown') {
            oldSession.model ??= normalizeModel(oldModel);
          }
          oldSession.end ??= ts;
          oldSession.endWhy = `recycled: ${reason}`;
          bumpSeen(oldSid!, ts);
          // The runtime's restart closed it, not the model (issue 267).
          if (reason.includes('revived after a daemon restart')) {
            // No churn event.
          } else if (reason.includes('closed while holding')) {
            oldSession.events.push({ ts, type: 'crash' });
          } else if (reason.includes('closed without activity')) {
            oldSession.events.push({ ts, type: 'idleclose' });
          } else if (
            reason.includes('handover') ||
            reason.includes('handed over')
          ) {
            oldSession.events.push({ ts, type: 'handover' });
          }
          const nextSession = getSession(newSid!);
          nextSession.role ??= role;
          nextSession.start ??= ts;
          if (newModel && newModel !== 'unknown') {
            nextSession.model ??= normalizeModel(newModel);
          }
          nextSession.parent ??= oldSid;
          bumpSeen(newSid!, ts);
          continue;
        }
        const archMatch = RE_ARCH.exec(note);
        if (archMatch) {
          const [, sid, why] = archMatch;
          const session = getSession(sid!);
          session.role ??= role;
          session.end ??= ts;
          session.endWhy = `archived: ${why}`;
          bumpSeen(sid!, ts);
          continue;
        }
      }

      if (kind === 'issue') {
        if (
          typeof fields.claimed_by === 'string' &&
          fields.claimed_by.includes(':')
        ) {
          const [claimRole, claimSid] = fields.claimed_by.split(':', 2);
          const sid8 = claimSid!.slice(0, 8);
          bumpSeen(sid8, ts);
          const list = claims.get(sid8) ?? [];
          list.push({ ts, issue: key, role: claimRole! });
          claims.set(sid8, list);
        }
        if (by === 'collector:backlog') {
          const issue = getIssue(key);
          if (eventState) {
            if (eventState !== issue.state) issue.since = ts;
            issue.state = eventState;
          }
          if ('issue_closed_as' in fields) {
            issue.closedAs =
              typeof fields.issue_closed_as === 'string'
                ? fields.issue_closed_as
                : null;
          }
          if ('issue_closed_at' in fields) {
            issue.closedAt =
              typeof fields.issue_closed_at === 'string'
                ? fields.issue_closed_at
                : null;
          }
          if ('task_role' in fields) {
            issue.taskRole =
              typeof fields.task_role === 'string' ? fields.task_role : null;
          }
          if ('flaky' in fields) issue.flaky = fields.flaky === true;
          if ('bug' in fields) issue.bug = fields.bug === true;
          if ('wave' in fields) {
            issue.wave = typeof fields.wave === 'string' ? fields.wave : null;
          }
          if ('epic' in fields) {
            issue.epic = typeof fields.epic === 'string' ? fields.epic : null;
          }
          if ('main_red' in fields) issue.mainRed = fields.main_red === true;
          if (Array.isArray(fields.labels)) {
            issue.labels = fields.labels.filter(
              (item): item is string => typeof item === 'string',
            );
          }
        }
      } else if (kind === 'pr') {
        if (by === 'collector:github') {
          const pr = getPr(key);
          if (typeof fields.owner === 'string' && fields.owner.length >= 8) {
            const sid8 = fields.owner.slice(0, 8);
            if (pr.owners.at(-1) !== sid8) pr.owners.push(sid8);
          }
          if (typeof fields.owner_role === 'string' && fields.owner_role) {
            pr.ownerRole = fields.owner_role;
          }
          if (typeof fields.branch === 'string' && fields.branch) {
            pr.branch = fields.branch;
            const bm = RE_BRANCH_ISSUE.exec(fields.branch);
            if (bm) pr.linkedIssues.add(local(bm[1]!));
          }
          if (Array.isArray(fields.labels)) {
            pr.labels = fields.labels.filter(
              (item): item is string => typeof item === 'string',
            );
          }
          for (const fieldName of [
            'fixedIssues',
            'closes',
            'handoff_refs',
          ] as const) {
            const arr = fields[fieldName];
            if (Array.isArray(arr)) {
              for (const item of arr) {
                const match = RE_ISSUE_REF.exec(String(item));
                if (match) {
                  pr.closingIssues.add(local(match[1]!));
                  pr.linkedIssues.add(local(match[1]!));
                }
              }
            }
          }
          if (Array.isArray(fields.refs)) {
            for (const item of fields.refs) {
              const match = RE_ISSUE_REF.exec(String(item));
              if (match) pr.linkedIssues.add(local(match[1]!));
            }
          }
          if (
            fields.g5Verdict === 'APPROVE' ||
            fields.g5Verdict === 'CHANGES'
          ) {
            pr.g5EventVerdicts.add(
              `${String(fields.g5Head ?? '')}|${fields.g5Verdict}`,
            );
            if (fields.g5Verdict === 'CHANGES') pr.g5EventChanges = true;
          }
          if (eventState === 'landed' || fields.merged === true) {
            pr.merged = true;
            if (!pr.landedAt && typeof fields.landed_at === 'string') {
              pr.landedAt = fields.landed_at;
            }
          }
        } else if (by === 'collector:history') {
          const pr = getPr(key);
          if (fields.merged === true || eventState === 'landed') {
            pr.merged = true;
          }
          if (typeof fields.landed_at === 'string' && fields.landed_at) {
            pr.landedAt = fields.landed_at;
          }
        } else if (by === 'collector:escapes' && 'escape_issues' in fields) {
          const pr = getPr(key);
          pr.escapeIssues = new Set(
            Array.isArray(fields.escape_issues)
              ? fields.escape_issues.map((item) => String(item))
              : [],
          );
        }
      }
    }
  }

  // Join task-costs.json (`finished` and `hardStops`).
  const taskCosts = readJsonIfPresent<TaskCostsFile>(
    join(home, 'task-costs.json'),
  );
  for (const [fullId, entry] of Object.entries(taskCosts?.finished ?? {})) {
    const sid = fullId.slice(0, 8);
    const session = getSession(sid);
    session.fullId = fullId;
    session.tc = entry;
    if (entry.slot) session.role ??= entry.slot;
    if (entry.model && (!session.model || session.model === 'unknown')) {
      session.model = normalizeModel(entry.model);
    }
    if (entry.issue) addIssue(session, scope(String(entry.issue), entry.at));
    if (!session.start && entry.at) {
      session.start =
        typeof entry.elapsedMs === 'number' && entry.elapsedMs > 0
          ? new Date(Date.parse(entry.at) - entry.elapsedMs).toISOString()
          : entry.at;
    }
    if (entry.at) session.end ??= entry.at;
  }
  for (const [fullId, entry] of Object.entries(taskCosts?.hardStops ?? {})) {
    const sid = fullId.slice(0, 8);
    const session = getSession(sid);
    session.fullId ??= fullId;
    if (entry.slot) session.role ??= entry.slot;
    if (entry.issue)
      addIssue(
        session,
        scope(String(entry.issue), entry.startedAt ?? entry.archivedAt),
      );
    if (entry.startedAt) session.start ??= entry.startedAt;
    if (entry.archivedAt) session.end ??= entry.archivedAt;
    const stopType: SessionEventType =
      entry.kind === 'left' ? 'leftbehind' : 'hardstop';
    if (!session.events.some((ev) => ev.type === stopType)) {
      session.events.push({
        ts: entry.archivedAt ?? entry.startedAt ?? '',
        type: stopType,
      });
    }
  }

  // Add claimed issues to known sessions.
  for (const [sid, list] of claims) {
    const session = sessions.get(sid);
    if (!session) continue;
    for (const claim of list) {
      addIssue(session, claim.issue);
      session.role ??= claim.role;
    }
  }

  // Revived sessions inherit their predecessor's issues (walking parent chain with cycle guard).
  for (const session of sessions.values()) {
    if (session.issues.length > 0 || !session.parent) continue;
    let ancestor = sessions.get(session.parent);
    const visited = new Set<string>([session.sid]);
    while (
      ancestor &&
      ancestor.issues.length === 0 &&
      !visited.has(ancestor.sid)
    ) {
      visited.add(ancestor.sid);
      ancestor = ancestor.parent ? sessions.get(ancestor.parent) : undefined;
    }
    if (ancestor && ancestor.issues.length > 0) {
      session.issues = [...ancestor.issues];
    }
  }

  // Cost lookup from cost-snapshots.jsonl (+ optional live token reading).
  const { listBySid, paseoBySid } = readSnapshotCosts(home, liveTokens);
  const liveAgentSids = until ? new Set<string>() : readLiveAgentSids(home);

  // Build PR changed paths map (local git log, or injected override).
  const prPaths =
    options.prPaths ??
    readLandedPrPaths(checkout ?? '', config.product.base, options.run, since);

  // Map issues -> linked PRs for deriving issue work kind from changed paths + PR labels.
  const prsByIssue = new Map<string, string[]>();
  for (const [prNum, pr] of prs) {
    for (const iss of pr.linkedIssues) {
      const list = prsByIssue.get(iss) ?? [];
      list.push(prNum);
      prsByIssue.set(iss, list);
    }
  }

  const issueLabels = (issueId: string): Set<string> => {
    const raw = issues.get(issueId);
    const set = new Set<string>(raw?.labels ?? []);
    if (raw?.flaky) set.add(config.product.labels.flaky);
    if (raw?.bug) set.add(config.product.labels.bug);
    if (raw?.taskRole) set.add(`${config.product.labels.role}${raw.taskRole}`);
    if (raw?.wave) set.add(`${config.product.labels.wave}${raw.wave}`);
    if (raw?.epic) set.add(`${config.product.labels.epic}${raw.epic}`);
    if (raw?.mainRed) set.add('main-red');
    return set;
  };

  const issueKindCache = new Map<string, string>();
  const kindOfIssue = (issueId: string): string => {
    const cached = issueKindCache.get(issueId);
    if (cached) return cached;
    const labels = issueLabels(issueId);
    const paths: string[] = [];
    const seenPath = new Set<string>();
    for (const prNum of prsByIssue.get(issueId) ?? []) {
      const pr = prs.get(prNum);
      if (pr) {
        for (const label of pr.labels) labels.add(label);
      }
      for (const path of prPaths.get(prNum) ?? []) {
        if (!seenPath.has(path)) {
          seenPath.add(path);
          paths.push(path);
        }
      }
    }
    const kind = classifyWorkKind(labels, paths, config);
    issueKindCache.set(issueId, kind);
    return kind;
  };

  const roleOfIssue = (issueId: string, fallback: string): string =>
    issues.get(issueId)?.taskRole ?? fallback;

  // Filter builder sessions into the chosen window and compute hours & cost.
  const analyzedSessions: AnalyzedSession[] = [];
  const bySid = new Map<string, AnalyzedSession>();
  const isLiveSession = new Map<string, boolean>();

  for (const session of sessions.values()) {
    const role = session.role ?? '';
    if (!isBuilder(role)) continue;
    const start = session.start;
    if (!start) continue;
    if (since && start < since) continue;
    if (until && start >= until) continue;

    const startMs = Date.parse(start);
    if (!Number.isFinite(startMs)) continue;
    const model =
      session.model && session.model !== 'unknown' ? session.model : 'unknown';
    const seatLabel = seatLabelOf(role);

    let hours: number;
    let resolvedEnd: string | null = session.end ?? null;
    let live = false;
    if (session.tc?.elapsedMs && session.tc.elapsedMs > 0) {
      hours = session.tc.elapsedMs / 3_600_000;
    } else if (session.end) {
      const endMs = Date.parse(session.end);
      hours = Number.isFinite(endMs) ? (endMs - startMs) / 3_600_000 : 0;
    } else {
      const seen = lastSeen.get(session.sid);
      const seenMs = seen ? Date.parse(seen) : NaN;
      const activelyLive =
        liveAgentSids.has(session.sid) ||
        (Number.isFinite(seenMs)
          ? refNowMs - seenMs <= LIVE_RECENCY_MS
          : refNowMs - startMs <= LIVE_RECENCY_MS);
      if (activelyLive) {
        hours = (refNowMs - startMs) / 3_600_000;
        resolvedEnd = new Date(refNowMs).toISOString();
        live = true;
      } else if (Number.isFinite(seenMs)) {
        hours = (Math.min(seenMs, refNowMs) - startMs) / 3_600_000;
        resolvedEnd = seen!;
      } else {
        hours = 0;
        resolvedEnd = start;
      }
    }
    hours = Math.max(0, hours);

    // Resolve cost: snapshot list-price tokens -> task-costs dollars -> task-costs tokens list-price -> snapshot Paseo dollars.
    let cost: number | null = null;
    const snapList = listBySid.get(session.sid);
    if (snapList !== undefined) {
      cost = snapList;
    } else if (
      typeof session.tc?.cost === 'number' &&
      Number.isFinite(session.tc.cost) &&
      session.tc.cost > 0
    ) {
      cost = session.tc.cost;
    } else {
      // A whole session's totals, priced on the UTC day it ended (or started,
      // with no end that reads as a time); with neither, they have no price.
      const day = utcDayOf(Date.parse(resolvedEnd ?? '')) ?? utcDayOf(startMs);
      const tokCost = day
        ? tokenFallbackDollars(model, session.tc?.tokens, day)
        : null;
      if (tokCost !== null) {
        cost = tokCost;
      } else {
        const snapPaseo = paseoBySid.get(session.sid);
        if (snapPaseo !== undefined) cost = snapPaseo;
      }
    }

    const slices: AnalyzedSession['slices'] = [];
    if (session.issues.length > 0) {
      const weight = 1 / session.issues.length;
      for (const iss of session.issues) {
        slices.push({
          role: roleOfIssue(iss, seatLabel),
          kind: kindOfIssue(iss),
          weight,
        });
      }
    } else {
      slices.push({
        role: seatLabel,
        kind: config.workKinds?.default ?? 'feature',
        weight: 1,
      });
    }

    const churnEvents = session.events
      .filter((ev): ev is { ts: string; type: ChurnKind } =>
        CHURN_TYPES.has(ev.type),
      )
      .map((ev) => ({ ts: ev.ts, type: ev.type, sid: session.sid }));
    const hardStops = session.events.filter(
      (ev) => ev.type === 'hardstop',
    ).length;

    const analyzed: AnalyzedSession = {
      project: id,
      sid: session.sid,
      role,
      seatLabel,
      model,
      start,
      end: resolvedEnd,
      hours,
      cost,
      issues: [...session.issues],
      slices,
      churnEvents,
      hardStops,
    };
    analyzedSessions.push(analyzed);
    bySid.set(session.sid, analyzed);
    isLiveSession.set(session.sid, live);
  }

  // Landing timestamp per issue (earliest completed close or merged PR landing).
  const prLandTimes = new Map<string, string[]>();
  for (const pr of prs.values()) {
    if (!pr.merged || !pr.landedAt) continue;
    for (const iss of pr.closingIssues) {
      const list = prLandTimes.get(iss) ?? [];
      list.push(pr.landedAt);
      prLandTimes.set(iss, list);
    }
  }

  const sessionsByIssue = new Map<string, AnalyzedSession[]>();
  for (const session of analyzedSessions) {
    for (const iss of session.issues) {
      const list = sessionsByIssue.get(iss) ?? [];
      list.push(session);
      sessionsByIssue.set(iss, list);
    }
  }

  const landingTime = new Map<string, string>();
  for (const iss of sessionsByIssue.keys()) {
    const candidates: string[] = [];
    const info = issues.get(iss);
    if (info?.state === 'closed' && info.closedAs === 'completed') {
      const when = info.closedAt ?? info.since;
      if (when) candidates.push(when);
    }
    for (const when of prLandTimes.get(iss) ?? []) candidates.push(when);
    if (candidates.length > 0) {
      candidates.sort();
      landingTime.set(iss, candidates[0]!);
    }
  }

  // Mixed-issue ownership & per-(model, issue) outcomes.
  const issueOwner = new Map<string, string>();
  const outcomes: AnalyzedOutcome[] = [];
  let mixedIssues = 0;
  let totalIssues = 0;
  let landedIssues = 0;

  for (const [iss, ss] of sessionsByIssue) {
    const hoursByModel = new Map<string, number>();
    for (const s of ss) {
      hoursByModel.set(
        s.model,
        (hoursByModel.get(s.model) ?? 0) + s.hours / s.issues.length,
      );
    }
    const ranked = [...hoursByModel.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const owner = ranked[0]![0];
    issueOwner.set(iss, owner);

    const role = roleOfIssue(iss, ss[0]!.seatLabel);
    const kind = kindOfIssue(iss);
    const landedAt = landingTime.get(iss);

    if (landedAt) {
      const before = ss.filter((s) => s.start <= landedAt);
      if (before.length === 0) continue; // Landed before any builder session in the window.
      totalIssues += 1;
      landedIssues += 1;
      if (hoursByModel.size > 1) mixedIssues += 1;
      const holder = before.reduce((latest, cur) =>
        cur.start > latest.start ? cur : latest,
      ).model;
      for (const model of hoursByModel.keys()) {
        outcomes.push({
          project: id,
          model,
          issue: visible(iss),
          ...(iss.includes(':') ? { historicalIssue: iss } : {}),
          owned: owner === model,
          outcome: model === holder ? 'landed' : 'handed',
          ...(model === holder ? {} : { handedReason: 'other-model' as const }),
          role,
          kind,
        });
      }
    } else {
      totalIssues += 1;
      if (hoursByModel.size > 1) mixedIssues += 1;
      const openNow = issues.get(iss)?.state !== 'closed';
      const live = ss.filter((s) => isLiveSession.get(s.sid) === true);
      if (openNow && live.length > 0) {
        const currentHolder = live.reduce((latest, cur) =>
          cur.start > latest.start ? cur : latest,
        ).model;
        for (const model of hoursByModel.keys()) {
          outcomes.push({
            project: id,
            model,
            issue: visible(iss),
            ...(iss.includes(':') ? { historicalIssue: iss } : {}),
            owned: owner === model,
            outcome: model === currentHolder ? 'inflight' : 'handed',
            ...(model === currentHolder
              ? {}
              : { handedReason: 'open' as const }),
            role,
            kind,
          });
        }
      } else {
        const reason: HandedReason = openNow ? 'open' : 'closed-not-completed';
        for (const model of hoursByModel.keys()) {
          outcomes.push({
            project: id,
            model,
            issue: visible(iss),
            ...(iss.includes(':') ? { historicalIssue: iss } : {}),
            owned: owner === model,
            outcome: 'handed',
            handedReason: reason,
            role,
            kind,
          });
        }
      }
    }
  }

  // PR builder-model attribution (most session hours among owner sessions, else issue owner).
  const prModel = new Map<string, string>();
  const prWorkType = new Map<string, { role: string; kind: string }>();

  for (const [prNum, pr] of prs) {
    const weights = new Map<string, number>();
    let fallbackRole = 'unlabelled';
    for (const ownerSid of pr.owners) {
      const session = bySid.get(ownerSid);
      if (session) {
        weights.set(
          session.model,
          (weights.get(session.model) ?? 0) + Math.max(session.hours, 0.1),
        );
        if (fallbackRole === 'unlabelled') fallbackRole = session.seatLabel;
      }
    }
    if (weights.size === 0) {
      for (const iss of pr.closingIssues) {
        const owner = issueOwner.get(iss);
        if (owner && sessionsByIssue.has(iss)) {
          weights.set(owner, (weights.get(owner) ?? 0) + 1);
        }
      }
    }
    if (weights.size === 0) continue;
    const ranked = [...weights.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    prModel.set(prNum, ranked[0]![0]);

    if (
      fallbackRole === 'unlabelled' &&
      pr.ownerRole &&
      isBuilder(pr.ownerRole)
    ) {
      fallbackRole = seatLabelOf(pr.ownerRole);
    }
    const prIssues = [...pr.closingIssues, ...pr.linkedIssues];
    const primaryIssue = prIssues.find((iss) => issues.has(iss));
    const role = primaryIssue
      ? roleOfIssue(primaryIssue, fallbackRole)
      : fallbackRole;
    const labels = new Set<string>(pr.labels);
    for (const iss of prIssues) {
      for (const label of issueLabels(iss)) labels.add(label);
    }
    const kind = classifyWorkKind(labels, prPaths.get(prNum) ?? [], config);
    prWorkType.set(prNum, { role, kind });
  }

  // G5 reviews from review-sessions.json and the review archive.
  const reviewRows = readReviewRows(home, config.product.repo, boundaries);
  const g5Rounds = new Map<string, number>();
  const g5Changes = new Set<string>();
  const g5Local = new Set<string>();
  for (const row of reviewRows) {
    if (row.reviewer !== 'g5' || row.status !== 'finished') continue;
    const word = row.verdict?.word;
    if (word !== 'APPROVE' && word !== 'CHANGES') continue;
    const num = String(row.number ?? '');
    if (!num) continue;
    g5Local.add(num);
    if (row.proofPlan) continue;
    g5Rounds.set(num, (g5Rounds.get(num) ?? 0) + 1);
    if (word === 'CHANGES') g5Changes.add(num);
  }
  // When a project has review-sessions data, measure all models uniformly by it
  // (excluding older pre-cutover PRs that only have latest-verdict snapshots).
  // Fall back to event-log snapshots only if the project has no review-sessions rows at all.
  const useLocalOnly = g5Local.size > 0;
  const reviews: AnalyzedReview[] = [];
  for (const [prNum, model] of prModel) {
    const pr = prs.get(prNum)!;
    let rounds = 0;
    let hasChanges = false;
    if (g5Local.has(prNum)) {
      rounds = g5Rounds.get(prNum) ?? 0;
      hasChanges = g5Changes.has(prNum);
    } else if (
      (!useLocalOnly || prNum.includes(':')) &&
      pr.g5EventVerdicts.size > 0
    ) {
      const heads = new Set(
        [...pr.g5EventVerdicts].map((entry) => entry.split('|', 1)[0]!),
      );
      rounds = heads.size;
      hasChanges = pr.g5EventChanges;
    }
    if (rounds === 0) continue;
    const wt = prWorkType.get(prNum) ?? {
      role: 'unlabelled',
      kind: config.workKinds?.default ?? 'feature',
    };
    reviews.push({
      project: id,
      model,
      pr: visible(prNum),
      rounds,
      hasChanges,
      role: wt.role,
      kind: wt.kind,
    });
  }

  // Escapes: collector:escapes (`Caused by: #<PR>`) attributed to PR's builder model.
  const escapes: AnalyzedEscape[] = [];
  for (const [prNum, pr] of prs) {
    if (pr.escapeIssues.size === 0) continue;
    const model = prModel.get(prNum);
    if (!model) continue;
    const inWindow =
      pr.owners.some((sid) => bySid.has(sid)) ||
      [...pr.closingIssues].some((iss) => sessionsByIssue.has(iss));
    if (!inWindow) continue;
    const wt = prWorkType.get(prNum) ?? {
      role: 'unlabelled',
      kind: config.workKinds?.default ?? 'feature',
    };
    escapes.push({
      project: id,
      model,
      pr: visible(prNum),
      issues: [...pr.escapeIssues].sort(),
      role: wt.role,
      kind: wt.kind,
    });
  }

  return {
    id,
    name: config.product.name,
    repo: config.product.repo,
    mixedIssues,
    totalIssues,
    landedIssues,
    sessions: partitions.length
      ? analyzedSessions.map((s) => ({ ...s, issues: s.issues.map(visible) }))
      : analyzedSessions,
    outcomes,
    reviews,
    escapes,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Identify churn events belonging to a cluster (>= 3 closures within 10 minutes in the same project). */
function clusteredChurnKeys(
  datasets: readonly ProjectModelDataset[],
): Set<string> {
  const clustered = new Set<string>();
  for (const dataset of datasets) {
    const timed = dataset.sessions
      .flatMap((session) =>
        session.churnEvents
          .filter((ev) => ev.ts && Number.isFinite(Date.parse(ev.ts)))
          .map((ev) => ({
            ms: Date.parse(ev.ts),
            key: `${dataset.id}\0${ev.sid}\0${ev.ts}\0${ev.type}`,
          })),
      )
      .sort((a, b) => a.ms - b.ms);
    for (let i = 0; i < timed.length; i++) {
      let count = 0;
      for (let j = 0; j < timed.length; j++) {
        if (Math.abs(timed[j]!.ms - timed[i]!.ms) <= CLUSTER_WINDOW_MS) {
          count += 1;
        }
      }
      if (count >= CLUSTER_MIN_SIZE) clustered.add(timed[i]!.key);
    }
  }
  return clustered;
}

function computeMetrics(
  sessions: readonly {
    project: string;
    hours: number;
    cost: number | null;
    weight: number;
    churnEvents: readonly { ts: string; type: ChurnKind; sid: string }[];
    hardStops: number;
  }[],
  outcomes: readonly AnalyzedOutcome[],
  reviews: readonly AnalyzedReview[],
  escapes: readonly AnalyzedEscape[],
  clustered: ReadonlySet<string>,
): ModelMetrics {
  const sessionHours = sessions.map((s) => s.hours * s.weight);
  const totalSessionHours = sessionHours.reduce((sum, h) => sum + h, 0);
  const builderDollars = sessions.reduce(
    (sum, s) => sum + (s.cost ?? 0) * s.weight,
    0,
  );
  const pricedSessions = sessions.filter((s) => s.cost !== null).length;

  const issueKeys = new Set<string>();
  const ownedKeys = new Set<string>();
  let landed = 0;
  let handed = 0;
  let inFlight = 0;
  let otherModel = 0;
  let closedNotCompleted = 0;
  let open = 0;
  for (const o of outcomes) {
    const key = `${o.project}\0${o.historicalIssue ?? o.issue}`;
    issueKeys.add(key);
    if (o.owned) ownedKeys.add(key);
    if (o.outcome === 'landed') landed += 1;
    else if (o.outcome === 'inflight') inFlight += 1;
    else {
      handed += 1;
      if (o.handedReason === 'other-model') otherModel += 1;
      else if (o.handedReason === 'closed-not-completed')
        closedNotCompleted += 1;
      else open += 1;
    }
  }

  const finished = landed + handed;
  const outcomeRate = finished > 0 ? landed / finished : null;
  const costPerLanded =
    landed > 0 && pricedSessions > 0 ? builderDollars / landed : null;

  const roundCounts = reviews.map((r) => r.rounds);
  const g5ChangesShare =
    reviews.length > 0
      ? reviews.filter((r) => r.hasChanges).length / reviews.length
      : null;

  const escapedPrs = escapes.length;
  const escapeIssues = escapes.reduce((sum, e) => sum + e.issues.length, 0);

  let churnEvents = 0;
  let isolatedChurn = 0;
  let hardStops = 0;
  for (const s of sessions) {
    hardStops += s.hardStops * s.weight;
    for (const ev of s.churnEvents) {
      churnEvents += s.weight;
      const key = `${s.project}\0${ev.sid}\0${ev.ts}\0${ev.type}`;
      if (!clustered.has(key)) isolatedChurn += s.weight;
    }
  }
  const roundedChurn = Math.round(churnEvents * 100) / 100;
  const roundedHardStops = Math.round(hardStops * 100) / 100;

  return {
    sessions: sessions.length,
    issues: issueKeys.size,
    ownedIssues: ownedKeys.size,
    landed,
    handed,
    handedBreakdown: { otherModel, closedNotCompleted, open },
    inFlight,
    outcomeRate,
    builderDollars,
    pricedSessions,
    costPerLanded,
    medianSessionHours: median(sessionHours),
    totalSessionHours,
    prsReviewed: reviews.length,
    medianG5Rounds: median(roundCounts),
    meanG5Rounds: mean(roundCounts),
    g5ChangesShare,
    escapedPrs,
    escapeIssues,
    churnEvents: roundedChurn,
    churnPer10h:
      totalSessionHours > 0 ? (10 * churnEvents) / totalSessionHours : null,
    isolatedChurnPer10h:
      totalSessionHours > 0 ? (10 * isolatedChurn) / totalSessionHours : null,
    hardStops: roundedHardStops,
    hardStopsPer10h:
      totalSessionHours > 0 ? (10 * hardStops) / totalSessionHours : null,
  };
}

/** Aggregate one or more project datasets into exact pooled summaries (by model, model x role, model x kind). */
export function summarizeModelDatasets(
  datasets: readonly ProjectModelDataset[],
): ModelSummary {
  const clustered = clusteredChurnKeys(datasets);
  const allSessions = datasets.flatMap((d) => d.sessions);
  const allOutcomes = datasets.flatMap((d) => d.outcomes);
  const allReviews = datasets.flatMap((d) => d.reviews);
  const allEscapes = datasets.flatMap((d) => d.escapes);

  const models = [
    ...new Set([
      ...allSessions.map((s) => s.model),
      ...allOutcomes.map((o) => o.model),
      ...allReviews.map((r) => r.model),
      ...allEscapes.map((e) => e.model),
    ]),
  ];

  const byModel: ModelRow[] = models
    .map((model) => ({
      model,
      ...computeMetrics(
        allSessions
          .filter((s) => s.model === model)
          .map((s) => ({ ...s, weight: 1 })),
        allOutcomes.filter((o) => o.model === model),
        allReviews.filter((r) => r.model === model),
        allEscapes.filter((e) => e.model === model),
        clustered,
      ),
    }))
    .sort((a, b) => b.sessions - a.sessions || a.model.localeCompare(b.model));

  const sliceSummary = <K extends 'role' | 'kind'>(dimension: K) => {
    const keys = new Set<string>();
    for (const s of allSessions) {
      for (const slice of s.slices) keys.add(`${s.model}\0${slice[dimension]}`);
    }
    for (const o of allOutcomes) keys.add(`${o.model}\0${o[dimension]}`);
    for (const r of allReviews) keys.add(`${r.model}\0${r[dimension]}`);
    for (const e of allEscapes) keys.add(`${e.model}\0${e[dimension]}`);

    return [...keys]
      .map((composite) => {
        const sep = composite.indexOf('\0');
        const model = composite.slice(0, sep);
        const value = composite.slice(sep + 1);
        const sliceSessions = allSessions.flatMap((s) => {
          if (s.model !== model) return [];
          const weight = s.slices
            .filter((sl) => sl[dimension] === value)
            .reduce((sum, sl) => sum + sl.weight, 0);
          return weight > 0 ? [{ ...s, weight }] : [];
        });
        const metrics = computeMetrics(
          sliceSessions,
          allOutcomes.filter(
            (o) => o.model === model && o[dimension] === value,
          ),
          allReviews.filter((r) => r.model === model && r[dimension] === value),
          allEscapes.filter((e) => e.model === model && e[dimension] === value),
          clustered,
        );
        return { model, value, metrics };
      })
      .sort(
        (a, b) =>
          a.model.localeCompare(b.model) ||
          b.metrics.sessions - a.metrics.sessions ||
          a.value.localeCompare(b.value),
      );
  };

  const byModelRole: ModelRoleRow[] = sliceSummary('role').map(
    ({ model, value, metrics }) => ({ model, role: value, ...metrics }),
  );
  const byModelKind: ModelKindRow[] = sliceSummary('kind').map(
    ({ model, value, metrics }) => ({ model, kind: value, ...metrics }),
  );

  return {
    totals: {
      sessions: allSessions.length,
      issues: datasets.reduce((sum, d) => sum + d.totalIssues, 0),
      mixedIssues: datasets.reduce((sum, d) => sum + d.mixedIssues, 0),
      landedIssues: datasets.reduce((sum, d) => sum + d.landedIssues, 0),
    },
    byModel,
    byModelRole,
    byModelKind,
  };
}

/** Analyze one project and return its summarized report. */
export function analyzeProjectModels(
  options: AnalyzeProjectOptions,
): ProjectModelReport {
  const dataset = collectProjectModelData(options);
  return {
    id: dataset.id,
    name: dataset.name,
    repo: dataset.repo,
    ...summarizeModelDatasets([dataset]),
  };
}

/** Combine multiple project datasets into a full multi-project report. */
export function buildMultiProjectModelReport(
  datasets: readonly ProjectModelDataset[],
  window: { since: string | null; until: string | null; generatedAt: string },
): MultiProjectModelReport {
  return {
    window,
    projects: datasets.map((dataset) => ({
      id: dataset.id,
      name: dataset.name,
      repo: dataset.repo,
      ...summarizeModelDatasets([dataset]),
    })),
    total: summarizeModelDatasets(datasets),
  };
}

const fmtPct = (value: number | null) =>
  value === null ? '-' : `${Math.round(value * 100)}%`;

const fmtMoney = (value: number | null, priced: number) =>
  value === null || priced === 0 ? '-' : `$${value.toFixed(2)}`;

const fmtWholeMoney = (value: number, priced: number) =>
  priced === 0 ? '-' : `$${Math.round(value).toLocaleString('en-US')}`;

const fmtFixed = (value: number | null, digits = 2) =>
  value === null ? '-' : value.toFixed(digits);

const fmtNum = (value: number) =>
  Number.isInteger(value) ? String(value) : value.toFixed(1);

const fmtRounds = (med: number | null, avg: number | null) => {
  if (med === null || avg === null) return '-';
  const medText = Number.isInteger(med) ? String(med) : med.toFixed(1);
  return `${medText} (${avg.toFixed(2)})`;
};

const fmtHours = (med: number | null, total: number) =>
  med === null ? '-' : `${med.toFixed(2)} / ${total.toFixed(1)}`;

const fmtEscapes = (prs: number, issues: number) =>
  prs === 0 ? '0' : `${prs} (${issues})`;

function renderMetricsTable(
  heading: string,
  firstColumns: string[],
  rows: { lead: string[]; metrics: ModelMetrics }[],
): string[] {
  if (rows.length === 0) return [];
  const headers = [
    ...firstColumns,
    'Sessions',
    'Issues (owned)',
    'Landed / handed / in flight',
    'Outcome rate',
    'Builder $',
    '$ / landed',
    'Session h (med / tot)',
    'PRs rev',
    'G5 rounds (med / mean)',
    'G5 CHANGES',
    'Escapes: PRs (issues)',
    'Churn / 10h',
    'Hard stops',
  ];
  return [
    heading,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${headers.map((_, i) => (i < firstColumns.length ? '---' : '---:')).join(' | ')} |`,
    ...rows.map(
      ({ lead, metrics: m }) =>
        `| ${[
          ...lead,
          String(m.sessions),
          `${m.issues} (${m.ownedIssues})`,
          `${m.landed} / ${m.handed} / ${m.inFlight}`,
          fmtPct(m.outcomeRate),
          fmtWholeMoney(m.builderDollars, m.pricedSessions),
          fmtMoney(m.costPerLanded, m.pricedSessions),
          fmtHours(m.medianSessionHours, m.totalSessionHours),
          String(m.prsReviewed),
          fmtRounds(m.medianG5Rounds, m.meanG5Rounds),
          fmtPct(m.g5ChangesShare),
          fmtEscapes(m.escapedPrs, m.escapeIssues),
          fmtFixed(m.churnPer10h, 2),
          fmtNum(m.hardStops),
        ].join(' | ')} |`,
    ),
    '',
  ];
}

function renderSummarySections(
  summary: ModelSummary,
  subHeadingPrefix: string,
): string[] {
  if (summary.byModel.length === 0) {
    return ['No builder sessions recorded in this window.', ''];
  }
  const lines: string[] = [];
  lines.push(
    `${summary.totals.sessions} builder sessions across ${summary.totals.issues} issues (${summary.totals.landedIssues} landed, ${summary.totals.mixedIssues} worked by multiple models).`,
    '',
  );
  lines.push(
    ...renderMetricsTable(
      `${subHeadingPrefix} By model`,
      ['Model'],
      summary.byModel.map((row) => ({ lead: [row.model], metrics: row })),
    ),
  );
  const handedNotes = summary.byModel
    .filter((row) => row.handed > 0)
    .map(
      (row) =>
        `${row.model}: ${row.handedBreakdown.otherModel} / ${row.handedBreakdown.closedNotCompleted} / ${row.handedBreakdown.open}`,
    );
  if (handedNotes.length > 0) {
    lines.push(
      `Handed on (other model landed / closed not completed / open): ${handedNotes.join('; ')}.`,
      '',
    );
  }
  lines.push(
    ...renderMetricsTable(
      `${subHeadingPrefix} By model and role`,
      ['Model', 'Role'],
      summary.byModelRole.map((row) => ({
        lead: [row.model, row.role],
        metrics: row,
      })),
    ),
  );
  lines.push(
    ...renderMetricsTable(
      `${subHeadingPrefix} By model and kind`,
      ['Model', 'Kind'],
      summary.byModelKind.map((row) => ({
        lead: [row.model, row.kind],
        metrics: row,
      })),
    ),
  );
  return lines;
}

/** Markdown output for `crewmill models`. */
export function renderModelsReport(report: MultiProjectModelReport): string {
  const windowLabel =
    report.window.since || report.window.until
      ? `${report.window.since ?? 'start'} to ${report.window.until ?? report.window.generatedAt}`
      : `all recorded sessions to ${report.window.generatedAt}`;
  const lines: string[] = [
    '# Builder model outcomes',
    '',
    `Window: ${windowLabel} (UTC).`,
    '',
  ];
  if (report.projects.length > 1) {
    lines.push('## Total (all projects)', '');
    lines.push(...renderSummarySections(report.total, '###'));
  }
  for (const project of report.projects) {
    lines.push(`## ${project.id} (${project.repo})`, '');
    lines.push(...renderSummarySections(project, '###'));
  }
  lines.push(
    'How this is measured: builder sessions come from recycle notes in `events.jsonl`, joined with `task-costs.json` and issue claims; revived sessions inherit their predecessor issue.',
    'Outcome rate counts issues landed while held by a model over all finished issues it worked (excluding in-flight issues); mixed issues are owned by the model with the most session hours.',
    'Builder dollars use list-price token estimates from `cost-snapshots.jsonl` (falling back to `task-costs.json` dollars or token list prices), divided by landed issues so unfinished work counts.',
    'G5 rounds and CHANGES share use finished code reviews in `review-sessions.json` and the review archive, excluding proof-plan reviews; escapes come from `collector:escapes` (`Caused by: #<PR>`) attributed to the PR builder model.',
    'Churn counts early closures and left-behind revivals per 10 session-hours; 8-hour hard stops are counted separately.',
  );
  return `${lines.join('\n')}\n`;
}

/** Weekly cost report section for one project (`weekReport` in `cost.ts`). */
export function renderWeeklyModelSection(summary: ModelSummary): string[] {
  return [
    '## Builder model outcomes',
    '',
    ...renderSummarySections(summary, '###'),
  ];
}

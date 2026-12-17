// Stop the line when full CI on main stays red (product issue 4874).
// Every full run on main (nightly, safety net, release) feeds one state,
// `main-health.json`: green, red or unknown. While red, the factory starts no
// new product task (task-runner.ts), one standing issue records the streak, and
// the watch tells the lead. Merges are not frozen. A project opts in with
// `mainHealth` in its `.factory/project.yml`.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { appendLines, ensureRoot, type Paths } from './log.ts';
import { eventProblem, stamp } from './schema.ts';

export const HEALTH_SUBJECT = 'ref:main-health';
export const MAIN_RED_LABEL = 'main-red';
export const STANDING_TITLE = 'Main full CI red';
export const STANDING_MARKER = '<!-- factory-main-health -->';

const HOUR = 3_600_000;
const POLL_MS = 10 * 60_000;
/** Issues filed during a streak are found within this, without a list on every tick. */
const SYNC_MS = 30 * 60_000;
/** No green full run for this long turns health red. */
export const RED_AFTER_H = 24;
/** The lead is told from this age on (watch-notify.ts repeats it daily). */
export const ALERT_AFTER_H = 12;
/**
 * A failure this recent marks its issues red: a streak can last weeks, and a
 * test that has not failed for two days of runs is not what keeps main red.
 */
const RECENT_MS = 48 * HOUR;
/** A test failing on this many commits since the last green run is not a one-off. */
const REPEAT_COMMITS = 2;
/** Bounds on one tick's reads and on what the state keeps. */
export const READS_PER_TICK = 40;
const KEPT_RUNS = 80;
const ROWS = 30;
/** Run links in one row: GitHub refuses a body over 65,536 characters. */
const LINKS = 3;
const ISSUES_SHOWN = 5;
/** A run whose jobs cannot be read holds the judgement for this long. */
const UNREAD_WAIT_MS = 2 * HOUR;

export type RunKind = 'safety net' | 'nightly' | 'release';

export interface FullRun {
  id: number;
  kind: RunKind;
  sha: string;
  created: string;
  updated: string;
  conclusion: string;
}

export interface FailedTest {
  suite: string;
  file: string;
  project?: string;
  title: string;
}

export interface FailedCheck {
  job: string;
  step: string;
}

export interface RunRecord extends FullRun {
  /** `skip`: a successful run that ran no suites, such as a duplicate nightly. */
  verdict: 'green' | 'red' | 'skip';
  tests: FailedTest[];
  checks: FailedCheck[];
  /** Every failure of the run is in `tests` or `checks`: none went unread. */
  whole?: boolean;
  /** The log or the report could not be read yet: read the run again. */
  unread?: boolean;
}

export interface Quarantined {
  file: string;
  project?: string;
  title?: string;
  /** The last day (UTC, YYYY-MM-DD) the entry holds. */
  expires: string;
}

export interface FailingTest extends FailedTest {
  runs: number[];
  /** When the last run it failed in started. */
  lastFailed: string;
  issues: number[];
}

export interface OpenIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

export interface Health {
  status: 'green' | 'red' | 'unknown';
  reasons: string[];
  /** When the current red streak began. */
  redSince?: string;
  lastGreen?: { id: number; sha: string; at: string };
  /** The last green run's end, or the oldest full run seen when none was green. */
  since?: string;
  /** The red runs after the last green one, oldest first. */
  streak: RunRecord[];
  failing: FailingTest[];
  checks: (FailedCheck & { runs: number[] })[];
}

export interface Standing {
  number: number;
  open: boolean;
  body: string;
}

interface Labelled {
  [issue: string]: string[];
}

export interface HealthState extends Health {
  checked: number;
  records: RunRecord[];
  oldest?: string;
  /** What the events log last said about pausing starts. */
  recorded?: boolean;
  standing?: Standing;
  /** The last quarantine list that could be read. */
  quarantine?: Quarantined[];
  /** The labels this job added, by issue number, so a clear removes only them. */
  labelled: Labelled;
  synced?: { at: number; key: string };
}

export interface HealthGitHub {
  /** The completed full runs on main, or null when the list cannot be read. */
  runs(): FullRun[] | null;
  /** One run's verdict and failures, or null to read it again later. */
  record(run: FullRun): RunRecord | null;
  quarantine(): Quarantined[] | null;
  /** The open issues that can track a red: flakes and bugs. */
  openIssues(): OpenIssue[] | null;
  addLabels(issue: number, labels: string[]): boolean;
  removeLabel(issue: number, label: string): boolean;
  /** The standing issue, null when there is none, undefined when unreadable. */
  findStanding(): Standing | null | undefined;
  createStanding(body: string): number | null;
  editStanding(number: number, body: string, open: boolean): boolean;
  comment(number: number, body: string): boolean;
  runUrl(id: number): string;
}

export interface HealthLabels {
  mainRed: string;
  trainPriority: string;
}

const stateFile = (root: string) => join(root, 'main-health.json');
const offFile = (root: string) => join(root, 'main-health.off');

const emptyState = (): HealthState => ({
  checked: 0,
  status: 'unknown',
  reasons: [],
  streak: [],
  failing: [],
  checks: [],
  records: [],
  labelled: {},
});

export function readHealth(root: string): HealthState | null {
  try {
    const value = JSON.parse(
      readFileSync(stateFile(root), 'utf8'),
    ) as HealthState;
    return Array.isArray(value.records) && Array.isArray(value.reasons)
      ? value
      : null;
  } catch {
    return null;
  }
}

export const testKey = ({ suite, file, project, title }: FailedTest) =>
  JSON.stringify([suite, file, project ?? '', title]);

/** The browser a failure ran in; unit suites have no engine. */
export function engineOf({ suite, project }: FailedTest): string {
  if (!project) return suite === 'browser' || suite === 'e2e' ? suite : 'unit';
  return /(firefox|webkit)/.exec(project)?.[1] ?? 'chromium';
}

export function quarantinedTest(
  test: FailedTest,
  list: readonly Quarantined[],
  now: Date,
): boolean {
  const today = now.toISOString().slice(0, 10);
  return list.some(
    (entry) =>
      entry.file === test.file &&
      entry.expires >= today &&
      (entry.project === undefined || entry.project === test.project) &&
      (entry.title === undefined ||
        entry.title === test.title ||
        test.title.endsWith(' › ' + entry.title)),
  );
}

export const hoursSince = (since: string | undefined, now: Date) =>
  since === undefined
    ? null
    : Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / HOUR));

/** Oldest first; a dispatch's commit is main's head at its creation. */
const byStart = (a: RunRecord, b: RunRecord) =>
  Date.parse(a.created) - Date.parse(b.created) || a.id - b.id;

/** The health the recorded runs show. Red holds until a later green full run. */
export function evaluate(
  records: readonly RunRecord[],
  oldest: string | undefined,
  quarantine: readonly Quarantined[],
  now: Date,
  previous: Pick<
    Health,
    'status' | 'reasons' | 'redSince' | 'lastGreen' | 'streak'
  >,
): Health {
  // A red run whose every failure was read, is quarantined and left no check
  // behind is as good as green: quarantining the culprit must unblock starts.
  const verdictOf = (run: RunRecord) =>
    run.verdict === 'red' &&
    run.whole === true &&
    run.tests.length > 0 &&
    run.checks.length === 0 &&
    run.tests.every((test) => quarantinedTest(test, quarantine, now))
      ? 'green'
      : run.verdict;
  const ordered = records
    .filter(({ verdict }) => verdict !== 'skip')
    .sort(byStart);
  const greenAt = ordered.map(verdictOf).lastIndexOf('green');
  const green = ordered[greenAt];
  const streak = ordered.slice(greenAt + 1);
  // Red holds until a green run that started no earlier than every run of the
  // red streak: an older run that passes late says nothing about main now.
  const cleared =
    green !== undefined &&
    green.id !== previous.lastGreen?.id &&
    previous.streak.every((run) => byStart(run, green) <= 0);
  const latched = previous.status === 'red' && !cleared;
  // A late green that did not clear is not the last green: the age and the
  // alert go on from the run before.
  const lastGreen =
    green && (!latched || !previous.lastGreen)
      ? { id: green.id, sha: green.sha, at: green.updated }
      : previous.lastGreen;
  const since = lastGreen?.at ?? oldest ?? ordered[0]?.created;

  const failing = new Map<string, FailingTest & { shas: Set<string> }>();
  const checks = new Map<string, FailedCheck & { runs: number[] }>();
  for (const run of streak) {
    for (const test of run.tests) {
      if (quarantinedTest(test, quarantine, now)) continue;
      const key = testKey(test);
      const entry = failing.get(key) ?? {
        ...test,
        runs: [],
        lastFailed: run.created,
        issues: [],
        shas: new Set<string>(),
      };
      // The streak is oldest first.
      entry.lastFailed = run.created;
      if (!entry.runs.includes(run.id)) entry.runs.push(run.id);
      entry.shas.add(run.sha);
      failing.set(key, entry);
    }
    for (const check of run.checks) {
      const key = JSON.stringify([check.job, check.step]);
      const entry = checks.get(key) ?? { ...check, runs: [] };
      if (!entry.runs.includes(run.id)) entry.runs.push(run.id);
      checks.set(key, entry);
    }
  }

  const reasons: string[] = [];
  const repeated = [...failing.values()].filter(
    ({ shas }) => shas.size >= REPEAT_COMMITS,
  ).length;
  if (repeated)
    reasons.push(
      `${repeated} test${repeated === 1 ? '' : 's'} failed in full runs on ${REPEAT_COMMITS} or more commits`,
    );
  if (checks.size)
    reasons.push(
      `budget or coverage check failed: ${[...new Set([...checks.values()].map(({ step }) => step))].join(', ')}`,
    );
  const hours = hoursSince(since, now);
  if (hours !== null && hours >= RED_AFTER_H)
    reasons.push(`no green full run for ${RED_AFTER_H} h or more`);

  const red = reasons.length > 0 || latched;
  return {
    status: red ? 'red' : lastGreen ? 'green' : 'unknown',
    reasons: red && !reasons.length ? previous.reasons : reasons,
    redSince: red
      ? ((latched ? previous.redSince : undefined) ??
        streak[0]?.created ??
        now.toISOString())
      : undefined,
    lastGreen,
    since,
    streak,
    // The latest failure first.
    failing: [...failing.values()]
      .sort((a, b) => b.lastFailed.localeCompare(a.lastFailed))
      .map(({ suite, file, project, title, runs, lastFailed, issues }) => ({
        suite,
        file,
        project,
        title,
        runs,
        lastFailed,
        issues,
      })),
    checks: [...checks.values()],
  };
}

const fileName = (file: string) => file.slice(file.lastIndexOf('/') + 1);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A name alone, not a longer name that ends the same way. */
function names(text: string, name: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_.-])${escape(name)}(?![A-Za-z0-9_-])`).test(
    text,
  );
}

/**
 * Whether the text names the spec: by its path when it gives one (the file
 * name alone is shared by many files), else by the file name.
 */
function namesFile(text: string, file: string): boolean {
  const name = fileName(file);
  const found = [
    ...text.matchAll(
      new RegExp(
        `(?<![A-Za-z0-9_.-])((?:[A-Za-z0-9_.@-]+/)*)${escape(name)}(?![A-Za-z0-9_-])`,
        'g',
      ),
    ),
  ].map((one) => one[1]!);
  const paths = found.filter(Boolean);
  if (!paths.length) return found.length > 0;
  // The path may be written in full or from a folder below the root.
  return paths.some((path) => {
    const named = path + name;
    return (
      named === file || file.endsWith('/' + named) || named.endsWith('/' + file)
    );
  });
}

/** The issues that track a failing spec: those naming it in the title, else in the body. */
export function issuesForTest(
  test: FailedTest,
  issues: readonly OpenIssue[],
): number[] {
  const titled = issues.filter((issue) => namesFile(issue.title, test.file));
  return (
    titled.length
      ? titled
      : issues.filter((issue) => namesFile(issue.body, test.file))
  ).map(({ number }) => number);
}

/** The issues whose title names a failed check's step or job. */
export function issuesForCheck(
  check: FailedCheck,
  issues: readonly OpenIssue[],
): number[] {
  return issues
    .filter(({ title }) =>
      [check.step, check.job].some((word) => names(title, word)),
    )
    .map(({ number }) => number);
}

/** The issues of a row: a common file name can match many. */
function issueCell(issues: readonly number[]): string {
  if (!issues.length)
    return 'none yet: file a flaky or bug issue that names the spec file';
  const shown = issues.slice(0, ISSUES_SHOWN).map((n) => '#' + n);
  return (
    shown.join(', ') +
    (issues.length > ISSUES_SHOWN
      ? ` and ${issues.length - ISSUES_SHOWN} more`
      : '')
  );
}

/** Test and job names come from the repository: shown as code, never as Markdown. */
const code = (text: string) =>
  '`' + text.replace(/[`|\r\n]+/g, ' ').slice(0, 160) + '`';

export function standingBody(
  health: Health,
  github: Pick<HealthGitHub, 'runUrl'>,
): string {
  const link = (id: number) => `[${id}](${github.runUrl(id)})`;
  /** The latest runs, and how many more there were. */
  const links = (ids: readonly number[]) =>
    ids.slice(-LINKS).map(link).join(', ') +
    (ids.length > LINKS ? ` and ${ids.length - LINKS} earlier` : '');
  const rows = <T>(all: readonly T[], row: (item: T) => string) => [
    ...all.slice(0, ROWS).map(row),
    ...(all.length > ROWS
      ? [`\n${all.length - ROWS} more are not shown.`]
      : []),
  ];
  return [
    STANDING_MARKER,
    'The factory keeps this issue: it records the current red streak of full CI on main, and one green full run closes it.',
    'While it is open the factory starts no new product task; fix, flake, test and CI tasks still start, and merges are not frozen.',
    '',
    `- Red since: ${health.redSince}`,
    health.lastGreen
      ? `- Last green full run: ${link(health.lastGreen.id)} at ${health.lastGreen.sha.slice(0, 8)}, finished ${health.lastGreen.at}`
      : `- Last green full run: none among the runs the factory has read, the oldest from ${health.since ?? 'an unknown time'}`,
    `- Why: ${health.reasons.join('; ')}`,
    '',
    '### Failing tests',
    '',
    ...(health.failing.length
      ? [
          '| Engine | Test | Failed runs | Issue |',
          '| --- | --- | --- | --- |',
          ...rows(
            health.failing,
            (test) =>
              `| ${engineOf(test)} | ${code(test.title ? `${test.file} › ${test.title}` : test.file)} | ${links(test.runs)} | ${issueCell(test.issues)} |`,
          ),
        ]
      : ['No failing test was read from these runs.']),
    ...(health.checks.length
      ? [
          '',
          '### Failed budget and coverage checks',
          '',
          ...rows(
            health.checks,
            (check) =>
              `- ${code(check.step)} in job ${code(check.job)}: ${links(check.runs)}`,
          ),
        ]
      : []),
    '',
    '### Red full runs since the last green one',
    '',
    '| Run | Kind | Commit | Started |',
    '| --- | --- | --- | --- |',
    ...rows(
      [...health.streak].reverse(),
      (run) =>
        `| ${link(run.id)} | ${run.kind} | ${run.sha.slice(0, 8)} | ${run.created} |`,
    ),
    '',
  ].join('\n');
}

/** Label the issues behind the red, and keep the one standing issue current. */
function syncIssues(
  state: HealthState,
  github: HealthGitHub,
  labels: HealthLabels,
  now: Date,
  save: () => void,
  out: (line: string) => void,
): void {
  const at = now.getTime();
  const red = state.status === 'red';
  const key = JSON.stringify([
    state.status,
    state.streak.map(({ id }) => id),
    state.failing.map(testKey),
  ]);
  if (state.synced?.key === key && (!red || at - state.synced.at < SYNC_MS))
    return;
  let done = true;
  if (red) {
    const open = github.openIssues();
    // Looked up every time: a person may have closed or deleted it.
    const standing = github.findStanding();
    // Without the lookup a second standing issue could be opened.
    if (!open || standing === undefined) {
      out('Main health could not read the issues; trying again later.');
      return;
    }
    state.standing = standing ?? undefined;
    const issues = open.filter(({ number }) => number !== standing?.number);
    for (const test of state.failing) test.issues = issuesForTest(test, issues);
    const recent = (test: FailingTest) =>
      at - Date.parse(test.lastFailed) <= RECENT_MS;
    const wanted = new Set([
      ...state.failing.filter(recent).flatMap((test) => test.issues),
      ...state.checks.flatMap((check) => issuesForCheck(check, issues)),
    ]);
    for (const number of wanted) {
      const has = issues.find((issue) => issue.number === number)!.labels;
      const missing = [labels.mainRed, labels.trainPriority].filter(
        (label) => !has.includes(label),
      );
      if (!missing.length) continue;
      if (github.addLabels(number, missing)) {
        state.labelled[number] = [
          ...new Set([...(state.labelled[number] ?? []), ...missing]),
        ];
        save();
      } else done = false;
    }
    const body = standingBody(state, github);
    if (!standing) {
      const number = github.createStanding(body);
      if (number === null) done = false;
      else state.standing = { number, open: true, body };
    } else if (!standing.open || standing.body !== body) {
      if (github.editStanding(standing.number, body, true))
        state.standing = { ...standing, open: true, body };
      else done = false;
    }
  } else {
    for (const [number, added] of Object.entries(state.labelled)) {
      const left = added.filter(
        (label) => !github.removeLabel(Number(number), label),
      );
      if (left.length) {
        state.labelled[number] = left;
        done = false;
      } else delete state.labelled[number];
      save();
    }
    const standing = github.findStanding();
    if (standing === undefined) {
      done = false;
      out('Main health could not read the issues; trying again later.');
    }
    state.standing = standing ?? undefined;
    if (standing?.open && state.status === 'green') {
      const green = state.lastGreen!;
      if (
        github.editStanding(standing.number, standing.body, false) &&
        github.comment(
          standing.number,
          `Cleared: full run [${green.id}](${github.runUrl(green.id)}) passed at ${green.sha.slice(0, 8)}.`,
        )
      )
        standing.open = false;
      else done = false;
    }
  }
  if (done) state.synced = { at, key };
  save();
}

/** Tell the events log, and so the task runner, when starts pause or resume. */
function recordPause(
  state: HealthState,
  paused: boolean,
  paths: Paths,
  now: Date,
): void {
  // A new state file knows nothing of the log: it says where it stands once.
  if (state.recorded === paused) return;
  const event = {
    v: 1,
    ts: stamp(now),
    by: 'collector:main-health',
    op: 'note',
    subject: HEALTH_SUBJECT,
    note: paused
      ? 'Full CI on main is red: new product task starts are paused.'
      : 'New product task starts are no longer paused for main health.',
    fields: { paused },
  };
  const problem = eventProblem(event);
  if (problem) throw new Error('Main health cannot be recorded: ' + problem);
  appendLines(paths, [JSON.stringify(event)]);
  state.recorded = paused;
}

/** Written aside and renamed, so a reader never sees half a file. */
function saveHealth(root: string, state: HealthState): void {
  const file = stateFile(root);
  writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 });
  renameSync(file + '.new', file);
}

/** Keep the newest runs, and always the latest green one. */
function trimmed(records: RunRecord[]): RunRecord[] {
  const ordered = [...records].sort(byStart);
  const green = ordered.filter(({ verdict }) => verdict === 'green').at(-1);
  const kept = ordered.slice(-KEPT_RUNS);
  return green && !kept.includes(green) ? [green, ...kept] : kept;
}

/** A project that no longer asks for main health must not stay paused. */
export function mainHealthDisabled(paths: Paths, now: Date): void {
  if (readHealth(paths.root)?.recorded !== true) return;
  withLock(join(paths.root, 'main-health.lock'), () => {
    const state = readHealth(paths.root);
    if (!state) return;
    recordPause(state, false, paths, now);
    saveHealth(paths.root, state);
  });
}

export function mainHealthTick({
  paths,
  now,
  github,
  labels,
  out,
}: {
  paths: Paths;
  now: Date;
  github: HealthGitHub;
  labels: HealthLabels;
  out: (line: string) => void;
}): void {
  ensureRoot(paths);
  withLock(join(paths.root, 'main-health.lock'), () => {
    const state = readHealth(paths.root) ?? emptyState();
    const at = now.getTime();
    const save = () => saveHealth(paths.root, state);
    // The kill switch resumes starts at once and leaves issues alone.
    if (existsSync(offFile(paths.root))) {
      recordPause(state, false, paths, now);
      save();
      return;
    }
    if (at - state.checked < POLL_MS) return;
    state.checked = at;
    save();

    const listed = github.runs();
    // Runs back to the last green one that this tick had no read left for.
    let partial = false;
    let unreadRecent = false;
    if (listed) {
      const known = new Map(state.records.map((record) => [record.id, record]));
      let reads = READS_PER_TICK;
      // Only as many as the state keeps: an older run would be read again on
      // every tick.
      const newest = [...listed]
        .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))
        .slice(0, KEPT_RUNS);
      for (const run of newest) {
        const had = known.get(run.id);
        if (had?.updated !== run.updated || had?.unread) {
          if (reads > 0) {
            reads--;
            const record = github.record(run);
            if (record) known.set(run.id, record);
            // A run, or a re-run, whose jobs cannot be read: it may be the
            // green that clears, so nothing is judged for now. A run read
            // before whose second read fails keeps its record and holds nothing.
            else if (
              (!had || had.updated !== run.updated) &&
              at - Date.parse(run.updated) < UNREAD_WAIT_MS
            )
              unreadRecent = true;
          } else partial = true;
        }
        // Nothing older than the newest green run can change the answer.
        if (known.get(run.id)?.verdict === 'green') break;
      }
      state.records = trimmed([...known.values()]);
      const first = [state.oldest, ...listed.map(({ created }) => created)]
        .filter((value): value is string => value !== undefined)
        .sort()[0];
      state.oldest = first;
    }
    // A green run may be among the unread ones, and red holds once said: judge
    // on the next tick, which goes on reading.
    if (partial) {
      state.checked = 0;
      save();
      return;
    }
    // Held until the next poll: at most UNREAD_WAIT_MS after the run ended.
    if (unreadRecent) {
      save();
      return;
    }
    const quarantine = github.quarantine();
    if (quarantine) state.quarantine = quarantine;
    else out('The quarantine list could not be read; using the last one.');
    const before = state.status;
    Object.assign(
      state,
      evaluate(state.records, state.oldest, state.quarantine ?? [], now, state),
    );
    if (before !== state.status)
      out(
        `Main health is ${state.status}${state.reasons.length ? ': ' + state.reasons.join('; ') : ''}.`,
      );
    recordPause(state, state.status === 'red', paths, now);
    save();
    syncIssues(state, github, labels, now, save, out);
  });
}

/** `crewmill status`: the health, the hours since green and whether starts are paused. */
export function mainHealthLine(root: string, now: Date): string {
  const state = readHealth(root);
  if (existsSync(offFile(root)))
    return 'Main health: off (main-health.off); new product task starts are not paused';
  if (!state) return 'Main health: unknown (not checked yet)';
  const hours = hoursSince(state.since, now);
  const green =
    hours === null
      ? 'no full run seen'
      : state.lastGreen
        ? `${hours} h since the last green full run`
        : `no green full run in the last ${hours} h`;
  return [
    `Main health: ${state.status}`,
    green,
    state.status === 'red'
      ? `new product task starts are paused (${state.reasons.join('; ')})`
      : 'new product task starts are not paused',
    ...(state.standing?.open ? [`issue #${state.standing.number}`] : []),
  ].join('; ');
}

/** The watch line for the lead from 12 h without a green full run; repeated daily. */
export function mainHealthAlerts(root: string, now: Date): string[] {
  if (existsSync(offFile(root))) return [];
  const state = readHealth(root);
  const hours = state && hoursSince(state.since, now);
  if (!state || hours === null || hours < ALERT_AFTER_H) return [];
  return [
    `ACTION main-green-overdue workflow:ci stale ${hours} hours without a green full run on main${state.standing?.open ? `; issue #${state.standing.number}` : ''}`,
  ];
}

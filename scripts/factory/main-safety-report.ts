// Tells who has to act what a red safety-net run showed: the suspect landing's
// builder and the red issues that name its tests, flaky issues for baseline
// failures, and the lead for whatever no builder was told (the project issue
// 4875). When automatic revert is enabled, attributed landings are queued for
// main-revert.ts.
import { ownerReadable } from './pr-owner-markers.ts';
import { appendLines, type Paths } from './log.ts';
import {
  SAFETY_REVERT_WAIT_MINUTES,
  type AttributedLanding,
} from './main-revert.ts';
import {
  between,
  sameTest,
  type Investigation,
} from './main-safety-attribution.ts';
import {
  isRunLevel,
  type Commit,
  type RedIssue,
  type SafetyGitHub,
  type Spec,
} from './main-safety-github.ts';
import { landingOwner } from './mergify-landed.ts';
import { ownerOf, PRODUCT } from './project.ts';
import { eventProblem, stamp, textProblem } from './schema.ts';

const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LISTED = 8;
const HEALTH_ISSUE = '<!-- factory-main-health -->';
const ISSUES_PER_TEST = 2;
const COMMENT_ATTEMPTS = 3;

export interface ReportDeps {
  paths: Paths;
  now: Date;
  github: SafetyGitHub;
  /** The role of a pull request's owner session (sessionOwner in mergify-landed.ts). */
  owner: (number: number, pull: object) => string | null;
  notify: (
    role: string,
    message: string,
    session?: string,
  ) => boolean | 'absent';
  out: (line: string) => void;
}

export interface Facts {
  history: Commit[];
  /** Whether a green full run after the red one covers this landing. */
  passedLater: (sha: string) => boolean;
  /** The lanes the queue left out for this landing. */
  skipped: (commit: Commit) => string[] | null;
  /** Whether automatic revert is enabled for attributed landings. */
  revertEnabled?: boolean;
  /** Queue an attributed landing for the automatic revert path. */
  queueRevert?: (landing: AttributedLanding) => void;
  save: () => void;
}

export const runUrl = (id: number) =>
  `https://github.com/${PRODUCT.repo}/actions/runs/${id}`;

const fileName = (spec: Spec) =>
  spec.file.slice(spec.file.lastIndexOf('/') + 1);
const engine = (spec: Spec) =>
  spec.project?.replace(/^local-/, '') ?? spec.suite;
// Titles are quoted into messages and Markdown: keep them short and inert.
const title = (spec: Spec) =>
  spec.test === undefined
    ? undefined
    : spec.test.replace(/`/g, "'").slice(0, 120);
const label = (spec: Spec) => {
  if (isRunLevel(spec)) return `the ${spec.suite} run`;
  const name = title(spec);
  return `${fileName(spec)} [${engine(spec)}]${name ? ` "${name}"` : ''}`;
};
const list = (items: string[]) =>
  items.length > LISTED
    ? `${items.slice(0, LISTED).join('; ')}; and ${items.length - LISTED} more`
    : items.join('; ');

/**
 * The open issues that name a failing test: those that quote its title, else
 * those that name its file, flaky reports before others.
 */
export function redIssues(spec: Spec, issues: RedIssue[]): number[] {
  const text = (issue: RedIssue) => `${issue.title}\n${issue.body}`;
  // The standing health issue lists failing files of every run; it is not the
  // report of any one test.
  const named = issues.filter(
    (issue) =>
      text(issue).includes(fileName(spec)) &&
      !issue.body.trimStart().startsWith(HEALTH_ISSUE),
  );
  const exact = named.filter(
    (issue) => spec.test !== undefined && text(issue).includes(spec.test),
  );
  const matches = exact.length ? exact : named;
  const flaky = matches.filter((issue) =>
    issue.labels.includes(PRODUCT.labels.flaky),
  );
  return (flaky.length ? flaky : matches)
    .map(({ number }) => number)
    .sort((a, b) => b - a)
    .slice(0, ISSUES_PER_TEST);
}

/** The newest open flaky issue naming a failing test, if any. */
export function flakyIssues(spec: Spec, issues: RedIssue[]): number[] {
  const flaky = issues.filter((issue) =>
    issue.labels.includes(PRODUCT.labels.flaky),
  );
  return redIssues(spec, flaky).slice(0, 1);
}

/** True once every notice is delivered; a false answer is retried whole. */
export function report(
  deps: ReportDeps,
  work: Investigation,
  facts: Facts,
): boolean {
  const { github } = deps;
  const run = work.run;
  const searched = new Map<string, RedIssue[] | null>();
  const issuesFor = (spec: Spec) => {
    const file = fileName(spec);
    if (!searched.has(file)) searched.set(file, github.openIssues(file));
    const found = searched.get(file)!;
    return found && redIssues(spec, found);
  };
  const once = (key: string, send: () => boolean) => {
    if (work.told.includes(key)) return true;
    if (!send()) return false;
    work.told.push(key);
    facts.save();
    return true;
  };

  const unverified: Investigation['unexplained'] = [];
  const traced: string[] = [];
  let delivered = true;
  let waiting = false;
  let commenting = false;
  let culprits = 0;
  for (const culprit of work.culprits) {
    const commit = between(facts.history, culprit.sha)?.[0];
    const pull = commit && github.pull(commit);
    if (!commit || !pull) {
      for (const spec of culprit.specs)
        unverified.push({
          spec,
          reason: `Replay traced it to ${culprit.sha}, a first-parent commit without a verified Mergify pull request.`,
        });
      continue;
    }
    const skipped = facts.skipped(commit);
    const suffix = culprits++ ? `-${pull.number}` : '';
    once(`event:${culprit.sha}`, () => {
      // A product test title is free text: one that the log's secret screen
      // refuses is left out of the record, so it can never stop the report.
      const recorded = culprit.specs.map((spec) => {
        const { test, ...identity } = spec;
        return test === undefined || textProblem('test', test)
          ? identity
          : spec;
      });
      const event = {
        v: 1,
        ts: stamp(deps.now),
        by: 'collector:main-safety',
        op: 'note',
        subject: skipped?.length
          ? `incident:ci-selection-miss-${run.id}${suffix}`
          : `incident:main-safety-attribution-${run.id}${suffix}`,
        sha: culprit.sha,
        note: skipped?.length
          ? 'Main CI caught a regression after a selective landing.'
          : 'Main CI traced a regression to this landing.',
        fields: {
          full_run: run.id,
          pull_request: pull.number,
          failing_specs: recorded,
          parent_sha: culprit.parent,
          ...(skipped?.length ? { skipped_lanes: skipped } : {}),
        },
        links: [`run:${run.id}`, `pr:${pull.number}`, `commit:${culprit.sha}`],
      };
      const problem = eventProblem(event);
      if (problem)
        throw new Error('Attribution cannot be recorded: ' + problem);
      appendLines(deps.paths, [JSON.stringify(event)]);
      return true;
    });
    const at = (work.attributedAt ??= {});
    if (at[culprit.sha] === undefined) {
      at[culprit.sha] = deps.now.getTime();
      facts.save();
    }
    // Starting the backstop is independent of delivery to the builder and
    // issue comments. A failed send must never postpone the deadline.
    const laterPassed = facts.passedLater(culprit.sha);
    if (facts.revertEnabled && !laterPassed) {
      once(`revert:${culprit.sha}`, () => {
        facts.queueRevert?.({
          runId: run.id,
          sha: culprit.sha,
          pull: pull.number,
          since: at[culprit.sha]!,
          redAt: Date.parse(run.created_at),
          tests: culprit.specs.map(label),
        });
        return true;
      });
    }

    // The issues are read once and kept, so a retry comments from the same
    // list even when GitHub's search fails then.
    const saved = (work.issues ??= {})[culprit.sha];
    const byIssue = new Map<number, Spec[]>(saved?.found);
    let unread = saved?.unread ?? false;
    if (!saved) {
      for (const spec of culprit.specs) {
        const issues = issuesFor(spec);
        if (!issues) unread = true;
        for (const issue of issues ?? [])
          byIssue.set(issue, [...(byIssue.get(issue) ?? []), spec]);
      }
      // An unread issue list is usually a rate limit: try again before
      // telling the builder, so the red issues are not left out for good.
      if (unread) {
        const attempts = (work.attempts ??= {});
        const key = `issues:${culprit.sha}`;
        attempts[key] = (attempts[key] ?? 0) + 1;
        facts.save();
        if (attempts[key] < COMMENT_ATTEMPTS) {
          waiting = true;
          continue;
        }
      }
      work.issues[culprit.sha] = { found: [...byIssue], unread };
      facts.save();
    }
    const action = facts.passedLater(culprit.sha)
      ? 'A later full run passed.'
      : `Investigate and open a fix or revert naming this commit within ${SAFETY_REVERT_WAIT_MINUTES} minutes.`;
    const map = skipped?.length
      ? ' The selection miss is in the factory events log. Fix the lane map and add a regression test.'
      : '';
    const tracked = byIssue.size
      ? ` Open issues naming them: ${[...byIssue.keys()].map((n) => `#${n}`).join(', ')}.${unread ? ' Some open issues could not be read.' : ''}`
      : unread
        ? ' Open issues could not be read.'
        : ' No open issue names them; file one.';
    const tests = culprit.specs.map((spec) =>
      culprit.added.some((added) => sameTest(added, spec))
        ? `${label(spec)} (did not run before this landing)`
        : label(spec),
    );
    const traceMethod = culprit.specChangeBase
      ? 'Base replay and spec-file history'
      : 'Targeted replay';
    const message = `INCIDENT: Main full CI run ${run.id} failed. ${traceMethod} traced it to Mergify landing #${pull.number} at ${culprit.sha}. ${action}${map} Tests: ${list(tests)}.${tracked} ${runUrl(run.id)}`;
    const told = once(`culprit:${culprit.sha}`, () => {
      const owner = landingOwner(pull, deps.owner(pull.number, pull));
      const session = ownerOf(ownerReadable(pull, PRODUCT.repo).body);
      const sent =
        owner && session && SESSION.test(session)
          ? deps.notify(owner, message, session)
          : 'absent';
      return (
        sent === true ||
        (sent === 'absent' && deps.notify('lead', message) === true)
      );
    });
    delivered &&= told;
    traced.push(
      `${list(culprit.specs.map(label))} to #${pull.number} at ${culprit.sha}`,
    );

    const revertNote =
      facts.revertEnabled && !laterPassed
        ? `An automatic revert will be opened after ${SAFETY_REVERT_WAIT_MINUTES} minutes unless a fix or revert PR exists.`
        : 'No revert is opened automatically.';
    for (const [issue, specs] of byIssue) {
      const key = `comment:${culprit.sha}:${issue}`;
      const commented = once(key, () => {
        const marker = `<!-- factory-main-safety: run ${run.id} ${culprit.sha} -->`;
        const evidence = culprit.specChangeBase
          ? culprit.replayConfirmed
            ? `Targeted replay confirmed #${pull.number} (\`${culprit.sha.slice(0, 12)}\`) against its parent \`${culprit.parent.slice(0, 12)}\`, and base replay at \`${culprit.specChangeBase.slice(0, 12)}\` with spec-file history attributed the spec it changed.`
            : `Base replay passed at \`${culprit.specChangeBase.slice(0, 12)}\`, and #${pull.number} (\`${culprit.sha.slice(0, 12)}\`) is the only landing in that range that changed the failing spec file.`
          : `Targeted replay, twice each: at its parent \`${culprit.parent.slice(0, 12)}\` they pass or do not exist yet, and at \`${culprit.sha.slice(0, 12)}\` they fail.`;
        const body = [
          marker,
          `The main full CI safety-net run [${run.id}](${runUrl(run.id)}) traced failures this issue names to #${pull.number} (\`${culprit.sha.slice(0, 12)}\`).`,
          `${evidence} ${revertNote}`,
          '',
          ...specs.map(
            (spec) =>
              `- \`${fileName(spec)}\` on ${engine(spec)}${title(spec) ? `: \`${title(spec)}\`` : ''}${culprit.added.some((added) => sameTest(added, spec)) ? ' (did not exist at its parent)' : ''}`,
          ),
        ].join('\n');
        const attempts = (work.attempts ??= {});
        // A refused post may have been accepted: look before posting again,
        // and post nothing when the look itself fails.
        const seen = attempts[key] ? github.hasComment(issue, marker) : false;
        if (seen === true) return true;
        if (seen === false && github.comment(issue, body)) return true;
        attempts[key] = (attempts[key] ?? 0) + 1;
        facts.save();
        if (attempts[key] < COMMENT_ATTEMPTS) return false;
        deps.out(
          `Main CI safety net gave up commenting run ${run.id} on issue ${issue}.`,
        );
        const gaveUp = (work.uncommented ??= []);
        if (!gaveUp.includes(issue)) gaveUp.push(issue);
        return true;
      });
      delivered &&= commented;
      commenting ||= !commented;
    }
  }

  // Tests that also fail at the baseline stay "already known": one comment on
  // their open flaky issue, and no revert.
  const knownSpecs = [
    ...work.known.map(({ spec }) => spec),
    ...(work.baselineFailed ?? []),
  ];
  if (knownSpecs.length) {
    const savedKnown = work.knownIssues;
    const byKnownIssue = new Map<number, Spec[]>(savedKnown?.found);
    let unreadKnown = savedKnown?.unread ?? false;
    let knownWaiting = false;
    if (!savedKnown) {
      for (const spec of knownSpecs) {
        const file = fileName(spec);
        if (!searched.has(file)) searched.set(file, github.openIssues(file));
        const found = searched.get(file)!;
        if (!found) {
          unreadKnown = true;
          continue;
        }
        for (const issue of flakyIssues(spec, found))
          byKnownIssue.set(issue, [...(byKnownIssue.get(issue) ?? []), spec]);
      }
      if (unreadKnown) {
        const attempts = (work.attempts ??= {});
        const key = 'issues:known';
        attempts[key] = (attempts[key] ?? 0) + 1;
        facts.save();
        if (attempts[key] < COMMENT_ATTEMPTS) {
          waiting = true;
          knownWaiting = true;
        }
      }
      if (!knownWaiting) {
        work.knownIssues = { found: [...byKnownIssue], unread: unreadKnown };
        facts.save();
      }
    }
    if (work.knownIssues) {
      for (const [issue, specs] of byKnownIssue) {
        const key = `known-comment:${issue}`;
        const commented = once(key, () => {
          const marker = `<!-- factory-main-safety: run ${run.id} known -->`;
          const body = [
            marker,
            `The main full CI safety-net run [${run.id}](${runUrl(run.id)}) saw failures this flaky issue names that also fail at the baseline (already known). No revert is opened.`,
            '',
            ...specs.map(
              (spec) =>
                `- \`${fileName(spec)}\` on ${engine(spec)}${title(spec) ? `: \`${title(spec)}\`` : ''}`,
            ),
          ].join('\n');
          const attempts = (work.attempts ??= {});
          const seen = attempts[key] ? github.hasComment(issue, marker) : false;
          if (seen === true) return true;
          if (seen === false && github.comment(issue, body)) return true;
          attempts[key] = (attempts[key] ?? 0) + 1;
          facts.save();
          if (attempts[key] < COMMENT_ATTEMPTS) return false;
          deps.out(
            `Main CI safety net gave up commenting run ${run.id} on issue ${issue}.`,
          );
          const gaveUp = (work.uncommented ??= []);
          if (!gaveUp.includes(issue)) gaveUp.push(issue);
          return true;
        });
        delivered &&= commented;
        commenting ||= !commented;
      }
    }
  }

  // The summary names the comments given up, so it waits for the last of them.
  if (waiting || commenting) return false;
  const unexplained = [...work.unexplained, ...unverified];
  // Every failure traced and told to its builder needs no word to the lead,
  // except a red issue that could not be told.
  if (work.known.length || unexplained.length || work.uncommented?.length) {
    // The summary lists the open issues of the known failures: read them again
    // a few times before sending it with some unread.
    if (
      !work.told.includes('lead') &&
      work.known.some(({ spec }) => issuesFor(spec) === null)
    ) {
      const attempts = (work.attempts ??= {});
      attempts['issues:lead'] = (attempts['issues:lead'] ?? 0) + 1;
      facts.save();
      if (attempts['issues:lead'] < COMMENT_ATTEMPTS) return false;
    }
    const summary = () => {
      const parts: string[] = [];
      if (traced.length) parts.push(`Traced: ${list(traced)}.`);
      if (work.known.length) {
        const since = [...new Set(work.known.map((item) => item.since))];
        parts.push(
          `Already failing in full run ${since.join(', ')}: ${list(
            work.known.map(({ spec }) => {
              const issues = issuesFor(spec);
              const tracked = !issues
                ? 'open issues unread'
                : issues.length
                  ? issues.map((n) => `#${n}`).join(', ')
                  : 'no open issue';
              return `${label(spec)} (${tracked})`;
            }),
          )}.`,
        );
      }
      if (work.uncommented?.length)
        parts.push(
          `Could not comment on ${list(work.uncommented.map((n) => `#${n}`))}.`,
        );
      const reasons = new Map<string, string[]>();
      for (const { spec, reason } of unexplained)
        reasons.set(reason, [...(reasons.get(reason) ?? []), label(spec)]);
      for (const [reason, tests] of reasons)
        parts.push(`Not attributed: ${list(tests)}. ${reason}`);
      return `INCIDENT: Main full CI safety-net run ${run.id} at ${run.head_sha} failed. ${parts.join(' ')} Review ${runUrl(run.id)}.`;
    };
    const told = once('lead', () => deps.notify('lead', summary()) === true);
    delivered &&= told;
  }
  return delivered;
}

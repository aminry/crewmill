import fs from 'node:fs';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { adoptableState } from './claims.ts';
import { latestLeadHandoff } from './desk-issues.ts';
import { issueFacts } from './collectors/backlog.ts';
import { refuseRealFactoryHome } from './log.ts';
import { PRODUCT } from './project.ts';
import { isBuilderRole } from './builders.ts';
import { issueDecisions } from './issue-decisions.ts';
import { withLock } from './lock.ts';
import type { Paths } from './log.ts';
import { current, record } from './state.ts';
import { parseCostBook, taskCostsPath } from './task-runner.ts';
import {
  issueBodyDependencyLines,
  type TaskStore,
} from './task-store/index.ts';
import type { Check } from './setup/step.ts';

export function normalizeDependencies(body: string) {
  return body
    .split(/(\r?\n)/)
    .map((line) => {
      if (!issueBodyDependencyLines(line).unread.length) return line;
      const list = line.replace(
        /^\s*(?:>\s*)*(?:(?:[-*+]|\d{1,3}[.)])\s+)?(?:\*\*|__)?Depends on(?::(?:\*\*|__)?|(?:\*\*|__):)\s*/i,
        '',
      );
      if (
        !/^(?:issue[: ]+#?|#)?[1-9]\d*(?:(?:\s*,\s*|\s+)(?:issue[: ]+#?|#)?[1-9]\d*)*\s*$/i.test(
          list,
        )
      )
        return line;
      return (
        'Depends on: ' +
        list
          .match(/\d+/g)!
          .map((id) => '#' + id)
          .join(', ')
      );
    })
    .join('');
}

export function workItemChecks(
  paths: Paths,
  store: TaskStore,
  write: () => TaskStore,
  inspect: (id: string) => {
    id?: string;
    archived?: boolean;
    createdAt?: string;
    cwd?: string;
  },
) {
  const checks: Check[] = [];
  const state = current(paths);
  const decisions = issueDecisions(state);
  const path = taskCostsPath(paths.root);
  const costs = () => parseCostBook(JSON.parse(readFileSync(path, 'utf8')));
  function failure(name: string, error: unknown) {
    checks.push({
      name,
      ok: false,
      lines: [],
      error: error instanceof Error ? error.message : String(error),
    });
  }
  let book = null;
  try {
    if (existsSync(path)) {
      book = costs();
      if (!book) throw new Error('invalid cost book');
    }
  } catch (error) {
    failure('task costs', error);
  }
  function read(source: TaskStore, id: string) {
    const task = source.get(id);
    if (!task) throw new Error('cannot read issue:' + id);
    return task;
  }
  function propose(name: string, preview: string, apply: () => void) {
    checks.push({
      name,
      ok: false,
      lines: [preview],
      repair: {
        access: 'lead-safe',
        preview,
        async apply() {
          apply();
        },
      },
    });
  }
  for (const [key, item] of Object.entries(state.subjects)) {
    try {
      const { fields, id } = item;
      if (item.kind === 'issue' && item.state === 'open') {
        const reason = fields.desk_handoff;
        const refs =
          typeof reason === 'string'
            ? [...reason.matchAll(/(?:#|issue[: ]+)([1-9]\d*)/gi)].map(
                (m) => m[1],
              )
            : [];
        if (
          typeof reason === 'string' &&
          refs.length &&
          !refs.includes(id) &&
          !/\bowner\b/i.test(reason)
        ) {
          propose(
            key + ' mismatched handoff',
            key + ' desk_handoff ' + JSON.stringify(reason) + ' -> null',
            () => {
              const result = record(paths, (s) =>
                s.subjects[key]?.state === 'open' &&
                s.subjects[key]?.fields.desk_handoff === reason
                  ? {
                      by: 'collector:doctor',
                      op: 'set',
                      subject: key,
                      fields: { desk_handoff: null },
                      note: reason,
                    }
                  : { refuse: 'handoff changed' },
              );
              if (!result.written) throw new Error(result.reason);
            },
          );
        }
        if (!fields.depends_on_unread && !fields.blocked_label) continue;
        const eligible = (now: typeof state) => {
          const target = now.subjects[key];
          return (
            target?.state === 'open' &&
            !target.fields.plan_id &&
            target.fields.backlog !== false
          );
        };
        if (!eligible(state)) continue;
        const task = read(store, id);
        if (
          task.state !== 'open' ||
          !task.body ||
          issueFacts(task).fields?.plan_id ||
          issueFacts(task).fields?.backlog === false
        )
          continue;
        const body = task.body;
        const normalized = normalizeDependencies(body);
        if (normalized !== body) {
          const changes = body
            .split(/\r?\n/)
            .filter((line) => normalizeDependencies(line) !== line)
            .map(
              (line) =>
                JSON.stringify(line) +
                ' -> ' +
                JSON.stringify(normalizeDependencies(line)),
            );
          propose(
            key + ' dependency syntax',
            key + ' ' + changes.join(', ').slice(0, 120),
            () => {
              const fresh = write();
              const latest = read(fresh, id);
              if (
                !eligible(current(paths)) ||
                latest.state !== 'open' ||
                latest.body !== body ||
                issueFacts(latest).fields?.plan_id ||
                issueFacts(latest).fields?.backlog === false
              )
                throw new Error('issue changed');
              fresh.update(id, { body: normalized });
            },
          );
          continue;
        }
        const deps = issueBodyDependencyLines(body);
        if (
          !fields.blocked_label ||
          fields.desk_label_owned ||
          reason ||
          decisions.has(id) ||
          deps.unread.length ||
          !deps.ids.length ||
          fields.plan_id
        )
          continue;
        const ready = (source: TaskStore) => {
          const latest = read(source, id);
          if (
            latest?.state !== 'open' ||
            latest.body !== body ||
            !latest.labels.includes(PRODUCT.labels.blocked) ||
            latest.commentCount === undefined ||
            issueFacts(latest).fields?.plan_id ||
            issueFacts(latest).fields?.backlog === false ||
            latestLeadHandoff(
              () => {
                throw new Error('unexpected runner');
              },
              id,
              latest.commentCount,
              source,
            )
          )
            return false;
          const blockers = source.blockers(latest);
          return (
            blockers.ids.every((n) => blockers.completed.get(n) === true) &&
            deps.ids.every((n) => {
              const dep = read(source, n);
              return dep?.state === 'closed' && dep.stateReason === 'completed';
            })
          );
        };
        if (ready(store))
          propose(
            key + ' completed dependencies',
            key + ' remove blocked after ' + deps.ids.join(', '),
            () => {
              const fresh = write();
              const now = current(paths);
              if (
                !eligible(now) ||
                !now.subjects[key]?.fields.blocked_label ||
                now.subjects[key]?.fields.desk_label_owned ||
                now.subjects[key]?.fields.desk_handoff ||
                issueDecisions(now).has(id) ||
                !ready(fresh)
              )
                throw new Error('block changed');
              fresh.update(id, { removeLabels: [PRODUCT.labels.blocked] });
            },
          );
      }
      if (
        item.kind !== 'pr' ||
        !adoptableState(item) ||
        !book ||
        fields.foreign_head !== false
      )
        continue;
      const owner = fields.owner;
      if (
        typeof owner !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(owner) ||
        book.hardStops?.[owner]
      )
        continue;
      const archived = book.finished[owner];
      const issues = fields.fixedIssues ?? fields.closes;
      if (
        !archived?.issue ||
        state.subjects['issue:' + archived.issue]?.state !== 'open' ||
        Date.now() - Date.parse(archived.at) > 24 * 60 * 60 * 1000 ||
        !isBuilderRole(archived.slot) ||
        fields.owner_role !== archived.slot ||
        !Array.isArray(issues) ||
        issues.length !== 1 ||
        String(issues[0]) !== archived.issue
      )
        continue;
      const archivedStart = () => {
        const old = inspect(owner);
        if (
          old.id !== owner ||
          old.archived !== true ||
          typeof old.cwd !== 'string' ||
          !old.cwd ||
          !old.createdAt ||
          !Number.isFinite(Date.parse(old.createdAt))
        )
          return null;
        return old.createdAt;
      };
      const startedAt = archivedStart();
      if (!startedAt) continue;
      const stop = {
        slot: archived.slot,
        issue: archived.issue,
        kind: 'left' as const,
        pull: key,
        startedAt,
        checkedAt: new Date().toISOString(),
        archivedAt: archived.at,
      };
      propose(
        key + ' archived owner',
        'task-costs.json hardStops[' +
          owner +
          '] absent -> ' +
          JSON.stringify(stop),
        () =>
          withLock(join(paths.root, 'recycle.lock'), () => {
            refuseRealFactoryHome(path);
            const latest = costs();
            const now = current(paths);
            const pull = now.subjects[key];
            if (
              now.subjects['issue:' + stop.issue]?.state !== 'open' ||
              archivedStart() !== startedAt ||
              !latest ||
              latest.hardStops?.[owner] ||
              JSON.stringify(latest.finished[owner]) !==
                JSON.stringify(archived) ||
              pull?.state !== item.state ||
              JSON.stringify(pull.fields) !== JSON.stringify(fields)
            )
              throw new Error('recovery target changed');
            (latest.hardStops ??= {})[owner] = stop;
            const dir = mkdtempSync(path + '.doctor.');
            try {
              const temp = join(dir, 'book');
              writeFileSync(temp, JSON.stringify(latest) + '\n', {
                flag: 'wx',
                mode: 0o600,
              });
              fs.renameSync(temp, path);
            } finally {
              rmSync(dir, { recursive: true, force: true });
            }
          }),
      );
    } catch (error) {
      failure(key, error);
    }
  }
  return checks;
}

import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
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
        /^\s*(?:>\s*)*(?:[-*+]\s+)?(?:\*\*|__)?Depends on(?::(?:\*\*|__)?|(?:\*\*|__):)\s*/i,
        '',
      );
      if (
        !/^(?:issue[: ]+|#)?[1-9]\d*(?:(?:\s*,\s*|\s+)(?:issue[: ]+|#)?[1-9]\d*)*\s*$/i.test(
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
) {
  const checks: Check[] = [];
  const state = current(paths);
  const decisions = issueDecisions(state);
  const path = taskCostsPath(paths.root);
  const costs = () => parseCostBook(JSON.parse(readFileSync(path, 'utf8')));
  const book = existsSync(path) ? costs() : null;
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
                    by: 'collector:recycle',
                    op: 'set',
                    subject: key,
                    fields: { desk_handoff: null },
                    note: 'Released mismatched handoff: ' + reason,
                  }
                : { refuse: 'handoff changed' },
            );
            if (!result.written) throw new Error('handoff changed');
          },
        );
      }
      if (!fields.depends_on_unread && !fields.blocked_label) continue;
      const task = store.get(id);
      if (task?.state !== 'open' || !task.body) continue;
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
          key + ' ' + changes.join(', '),
          () => {
            const fresh = write();
            const latest = fresh.get(id);
            if (latest?.state !== 'open' || latest.body !== body)
              throw new Error('issue changed');
            fresh.update(id, { body: normalized });
          },
        );
        continue;
      }
      const deps = issueBodyDependencyLines(body);
      if (
        !fields.blocked_label ||
        reason ||
        decisions.has(id) ||
        deps.unread.length ||
        !deps.ids.length ||
        fields.plan_id
      )
        continue;
      const ready = (source: TaskStore) => {
        const latest = source.get(id);
        if (
          latest?.state !== 'open' ||
          latest.body !== body ||
          !latest.labels.includes(PRODUCT.labels.blocked)
        )
          return false;
        const blockers = source.blockers(latest);
        return (
          blockers.ids.every((n) => blockers.completed.get(n) === true) &&
          deps.ids.every((n) => {
            const dep = source.get(n);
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
      ['closed', 'landed', 'merged'].includes(item.state ?? '') ||
      !book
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
    if (
      !archived?.issue ||
      state.subjects['issue:' + archived.issue]?.state !== 'open' ||
      Date.now() - Date.parse(archived.at) > 24 * 60 * 60 * 1000 ||
      !isBuilderRole(archived.slot) ||
      fields.owner_role !== archived.slot ||
      !Array.isArray(fields.fixedIssues) ||
      fields.fixedIssues.length !== 1 ||
      String(fields.fixedIssues[0]) !== archived.issue
    )
      continue;
    const stop = {
      slot: archived.slot,
      issue: archived.issue,
      kind: 'left' as const,
      pull: key,
      startedAt: new Date(
        Date.parse(archived.at) - (archived.elapsedMs ?? 0),
      ).toISOString(),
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
          const latest = costs();
          const pull = current(paths).subjects[key];
          if (
            !latest ||
            latest.hardStops?.[owner] ||
            JSON.stringify(latest.finished[owner]) !==
              JSON.stringify(archived) ||
            pull?.state !== item.state ||
            JSON.stringify(pull.fields) !== JSON.stringify(fields)
          )
            throw new Error('recovery target changed');
          (latest.hardStops ??= {})[owner] = stop;
          const temp = path + '.doctor.' + process.pid;
          writeFileSync(temp, JSON.stringify(latest) + '\n', {
            flag: 'wx',
            mode: 0o600,
          });
          renameSync(temp, path);
        }),
    );
  }
  return checks;
}

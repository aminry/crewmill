import { useState } from 'preact/hooks';
import { age } from '../src/format.ts';
import type { AgentRow, ViewData } from './data.ts';
import { PageHead, useClock } from './parts.tsx';

const filters = {
  project: 'Project',
  role: 'Role',
  provider: 'Provider',
  status: 'State',
};

type Filter = keyof typeof filters;
type Session = AgentRow & { project: string };

export function AgentsView({ views }: { views: ViewData }) {
  const { now } = useClock();
  const [selected, select] = useState<Partial<Record<Filter, string>>>({});
  const projects = views.projects ?? [
    {
      id: '',
      agents: views.agents,
      status: views.status,
      hostSlots: views.hostSlots,
    },
  ];
  const hostSlots =
    views.hostSlots ?? projects.find((p) => p.hostSlots)?.hostSlots;
  const sessions: Session[] = projects.flatMap(({ id, agents }) =>
    (agents ?? []).map((agent) => ({ ...agent, project: id })),
  );
  const keys = (Object.keys(filters) as Filter[]).filter(
    (key) => key !== 'project' || projects.length > 1,
  );
  const visible = sessions.filter((row) =>
    keys.every((key) => !selected[key] || selected[key] === row[key]),
  );
  return (
    <div class="agents">
      <PageHead title="Agents">
        <span role="status">
          {visible.length} of {sessions.length} sessions
        </span>
      </PageHead>
      {hostSlots && <p>{hostSlots.join(' · ')}</p>}
      <div class="agent-filters">
        {keys.map((key) => {
          const choices = new Set(
            key === 'project'
              ? projects.map((project) => project.id)
              : sessions
                  .map((row) => row[key])
                  .filter((value): value is string => !!value),
          );
          // A live update may remove the last match. Keep the filter visible.
          const value = selected[key] ?? '';
          if (value) choices.add(value);
          return (
            <label key={key}>
              {filters[key]}
              <select
                value={value}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  select((previous) => ({ ...previous, [key]: next }));
                }}
              >
                <option value="">All</option>
                {[...choices].sort().map((choice) => (
                  <option key={choice} value={choice}>
                    {choice}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
        {Object.values(selected).some(Boolean) && (
          <button type="button" onClick={() => select({})}>
            Clear filters
          </button>
        )}
      </div>
      {projects.map(
        (project) =>
          project.status &&
          project.status !== 'ok' && (
            <p key={project.id}>{project.id} has no readable snapshot.</p>
          ),
      )}
      <ul class="sheet">
        {visible.map((row) => (
          <li key={row.project + ':' + row.id}>
            <div>
              <strong>{row.role}</strong> · {row.status}
              <div class="muted">
                {row.project && row.project + ' · '}
                {row.id.slice(0, 8)} · {row.host ?? 'local'}
              </div>
            </div>
            <div>{row.task ?? 'No assigned task'}</div>
            <div>
              {row.provider ?? 'Unknown provider'} ·{' '}
              {row.model ?? 'Unknown model'}
              <div class="muted">Account {row.account ?? 'unknown'}</div>
            </div>
            <div>
              Age {(row.createdAt && age(row.createdAt, now)) || 'unknown'}
              <div class="muted">
                Cost{' '}
                {row.cost == null ? 'unavailable' : '$' + row.cost.toFixed(2)}
              </div>
            </div>
          </li>
        ))}
        {!visible.length && (
          <li class="empty">
            {sessions.length ? 'No matching sessions.' : 'No sessions listed.'}
          </li>
        )}
      </ul>
    </div>
  );
}

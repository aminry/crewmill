import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ViewData } from './data.ts';
import type { Check, Landing } from '../src/analytics.ts';
import { analytics, analyticsWindow } from './analytics.ts';
import { Dialog } from './dialog.tsx';
import { PageHead } from './parts.tsx';
import { TimelineBody, useTimeline } from './timeline.tsx';

type Report = ReturnType<typeof analytics>;
type Measures = Report['models'][number];
interface EvidenceQuery {
  from: string;
  until: string;
  project: string;
  model: string;
}
interface Detail {
  report: Report;
  query: EvidenceQuery;
}
const columns = {
  landed: 'Landed',
  leadMs: 'Median lead time',
  rounds: 'Median rounds',
  usd: 'Cost per PR',
};
type Column = keyof typeof columns;
const keys = Object.keys(columns) as Column[];
const day = 86400000;
const date = (at: string) => at.slice(0, 10);
const next = (at: string) => new Date(Date.parse(at) + day).toISOString();
const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 4,
});

function format(value: number | null, key: Column) {
  if (key === 'landed') return String(value);
  if (value === null) return 'Unavailable';
  if (key === 'usd') return dollars.format(value);
  if (key === 'rounds') return String(value);
  const seconds = value / 1000;
  return seconds < 60
    ? seconds + 's'
    : seconds < 3600
      ? (seconds / 60).toFixed(1) + ' min'
      : (seconds / 3600).toFixed(2) + ' h';
}

function Values({ row }: { row: Omit<Measures, 'model'> }) {
  return (
    <>
      {keys.map((key) => (
        <span key={key}>
          <small class="compact">{columns[key]}</small>
          {format(key === 'landed' ? row.landed : row[key].value, key)}
          <small>
            {key === 'landed'
              ? 'PRs'
              : `${row[key].count}/${row[key].total} PRs`}
          </small>
        </span>
      ))}
    </>
  );
}

function Evidence({
  report,
  query,
  close,
}: {
  report: Report;
  query: EvidenceQuery;
  close: () => void;
}) {
  const [pull, setPull] = useState<Pick<Landing, 'project' | 'number'> | null>(
    null,
  );
  const needsFetch = report.checks.length === 0 && report.retry.total > 0;
  const [fetched, setFetched] = useState<{
    checks: Check[];
    total: number;
    truncated: boolean;
  } | null>(null);
  const [checksError, setChecksError] = useState<string | null>(null);
  useEffect(() => {
    if (!needsFetch) {
      setFetched(null);
      setChecksError(null);
      return;
    }
    const controller = new AbortController();
    setFetched(null);
    setChecksError(null);
    const params = new URLSearchParams({
      from: query.from,
      until: query.until,
    });
    if (query.project) params.set('project', query.project);
    if (query.model) params.set('model', query.model);
    fetch(`/api/analytics/checks?${params.toString()}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as {
          checks?: Check[];
          total?: number;
          truncated?: boolean;
        };
        setFetched({
          checks: Array.isArray(body.checks) ? body.checks : [],
          total: typeof body.total === 'number' ? body.total : 0,
          truncated: Boolean(body.truncated),
        });
      })
      .catch((error: unknown) => {
        if ((error as Error)?.name === 'AbortError') return;
        setChecksError('Checks could not be loaded.');
      });
    return () => controller.abort();
  }, [needsFetch, query.from, query.until, query.project, query.model]);
  const checks = needsFetch ? (fetched?.checks ?? []) : report.checks;
  const { timeline, error } = useTimeline(
    pull ? `pr:${pull.number}` : null,
    pull?.project,
  );
  return (
    <>
      <div class="panel-head">
        <h2>
          {pull ? `${pull.project} #${pull.number}` : 'Contributing work'}
        </h2>
        <button onClick={() => (pull ? setPull(null) : close())}>Back</button>
      </div>
      <div class="panel-body evidence" hidden={!!pull}>
        {report.landings.map((l) => (
          <article key={l.repo + l.number}>
            <button onClick={() => setPull(l)}>
              {l.project || l.repo} · PR #{l.number} · Timeline
            </button>
            <p>
              {l.repo} · {l.model} · {l.at}
            </p>
            <p>
              {(['leadMs', 'rounds', 'usd'] as const)
                .map((k) => columns[k] + ' ' + format(l[k], k))
                .join(' · ')}
            </p>
          </article>
        ))}
        {needsFetch && !fetched && !checksError && <p>Loading checks…</p>}
        {checksError && <p role="alert">{checksError}</p>}
        {fetched?.truncated && (
          <p>
            Showing {fetched.checks.length} of {fetched.total} checks.
          </p>
        )}
        {checks.map((c) => (
          <article
            key={JSON.stringify([
              c.repo,
              c.number,
              c.head,
              c.first.id,
              c.job,
              c.workflow,
            ])}
          >
            <button onClick={() => setPull(c)}>
              {c.project || c.repo} · PR #{c.number} · Timeline
            </button>
            <p>
              {c.repo} · {c.workflow} / {c.job} · {c.head.slice(0, 8)}
            </p>
            <a target="_blank" rel="noopener noreferrer" href={c.first.url}>
              First run · {c.first.result}
            </a>
            {c.retry && (
              <a target="_blank" rel="noopener noreferrer" href={c.retry.url}>
                Retry · {c.retry.result}
              </a>
            )}
          </article>
        ))}
      </div>
      {pull && (
        <div class="panel-body">
          {timeline ? (
            <TimelineBody timeline={timeline} chat={false} />
          ) : (
            error || 'Loading timeline…'
          )}
        </div>
      )}
    </>
  );
}

export function AnalyticsView({
  views,
  current,
  connected,
}: {
  views: ViewData;
  current?: string;
  connected: boolean;
}) {
  const [project, setProject] = useState(current ?? '');
  const [model, setModel] = useState('');
  const [range, setRange] = useState(() =>
    analyticsWindow(new Date(views.now)),
  );
  const [detail, setDetail] = useState<Detail | null>(null);
  const [sort, setSort] = useState<{
    key: Column | 'model';
    ascending: boolean;
  }>({ key: 'landed', ascending: false });
  const available = useMemo(
    () =>
      (
        views.analyticsProjects ?? (views.analytics ? [views.analytics] : [])
      ).filter(
        (s) =>
          (!project || s.project === project) &&
          !s.unavailable.includes('repository'),
      ),
    [views.analytics, views.analyticsProjects, project],
  );
  const ids = views.projects?.map((p) => p.id) ?? [
    current ?? views.analytics?.project ?? '',
  ];
  const models = new Set(
    available.flatMap((s) => s.landings.map((l) => l.model)),
  );
  if (model) models.add(model);
  const valid = !!range.from && !!range.until && range.from < range.until;
  const report = useMemo(
    () => analytics(available, { ...range, model }),
    [available, range, model],
  );
  const [page, setPage] = useState(0);
  const lastPage = Math.max(
    0,
    Math.ceil((Date.parse(range.until) - Date.parse(range.from)) / (31 * day)) -
      1,
  );
  const offset = Math.min(page, lastPage);
  const daily = useMemo(() => {
    const rows = [];
    if (valid)
      for (
        let until = new Date(
          Date.parse(range.until) - offset * 31 * day,
        ).toISOString();
        until > range.from && rows.length < 31;
      ) {
        const from = new Date(Date.parse(until) - day).toISOString();
        rows.push({ from, ...analytics(available, { from, until, model }) });
        until = from;
      }
    return rows;
  }, [available, range, model, valid, offset]);
  const ranked = [...report.models].sort((a, b) => {
    const key = sort.key;
    if (key === 'model')
      return a.model.localeCompare(b.model) * (sort.ascending ? 1 : -1);
    const left = key === 'landed' ? a.landed : a[key].value;
    const right = key === 'landed' ? b.landed : b[key].value;
    if (left === null || right === null)
      return Number(left === null) - Number(right === null);
    return (
      (left - right) * (sort.ascending ? 1 : -1) ||
      a.model.localeCompare(b.model)
    );
  });
  const expected = project ? [project] : ids;
  const missing = expected.filter(
    (id) => !available.some((s) => s.project === id),
  );
  function heading(label: string) {
    return (
      <div class="measure-row headings">
        <strong>{label}</strong>
        {keys.map((key) => (
          <span>{columns[key]}</span>
        ))}
        <span>{report.retry.label}</span>
      </div>
    );
  }
  function retry(row: Report) {
    return (
      <span>
        <small class="compact">{row.retry.label}</small>
        {row.retry.value === null
          ? 'Unavailable'
          : (100 * row.retry.value).toFixed(2) + '%'}
        <small>
          {row.retry.count}/{row.retry.total} checks
        </small>
      </span>
    );
  }
  return (
    <section class="view-analytics">
      <PageHead title="Analytics" />
      <div class="measure-filters">
        {views.projects?.length ? (
          <label>
            Project
            <select
              value={project}
              onChange={(e) => {
                setProject(e.currentTarget.value);
                setModel('');
              }}
            >
              <option value="">All projects</option>
              {ids.map((id) => (
                <option value={id}>{id}</option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          From (UTC)
          <input
            type="date"
            value={date(range.from)}
            onChange={(e) =>
              setRange({
                ...range,
                from: e.currentTarget.valueAsDate?.toISOString() ?? '',
              })
            }
          />
        </label>
        <label>
          Through (UTC)
          <input
            type="date"
            value={
              range.until
                ? date(new Date(Date.parse(range.until) - day).toISOString())
                : ''
            }
            onChange={(e) =>
              setRange({
                ...range,
                until: e.currentTarget.value ? next(e.currentTarget.value) : '',
              })
            }
          />
        </label>
        <label>
          Builder model
          <select
            value={model}
            onChange={(e) => setModel(e.currentTarget.value)}
          >
            <option value="">All models</option>
            {[...models].sort().map((m) => (
              <option value={m}>{m}</option>
            ))}
          </select>
        </label>
      </div>
      <p aria-live="polite">
        {available.length}/{expected.length} projects · {report.landed} landed ·{' '}
        {report.retry.total} checks{!connected ? ' · Disconnected' : ''}
      </p>
      {missing.map((id) => (
        <p>{id || 'Project'} unavailable</p>
      ))}
      {available.map((s) => (
        <details key={s.project}>
          <summary>
            {s.project || s.repo} · {s.stale || !connected ? 'Stale · ' : ''}As
            of {s.asOf}
            {s.unavailable.length
              ? ' · Unavailable: ' + s.unavailable.join(', ')
              : ''}
          </summary>
          Reviews from {s.reviewsFrom ?? 'unknown'} · Costs from{' '}
          {s.costsFrom ?? 'unknown'} · Checks from {s.checksFrom ?? 'unknown'}
        </details>
      ))}
      {!valid ? (
        <p role="alert">Choose a valid UTC date range.</p>
      ) : (
        <>
          {heading('Period')}
          <button
            class="measure-row"
            disabled={!report.landed && !report.retry.total}
            onClick={() =>
              setDetail({
                report,
                query: { from: range.from, until: range.until, project, model },
              })
            }
          >
            <strong>Selected period</strong>
            <Values row={report} />
            {retry(report)}
          </button>
          <h2>Daily trends</h2>
          {lastPage > 0 && (
            <div class="measure-filters">
              <button
                disabled={offset >= lastPage}
                onClick={() => setPage(offset + 1)}
              >
                Earlier days
              </button>
              <button disabled={!offset} onClick={() => setPage(offset - 1)}>
                Later days
              </button>
            </div>
          )}
          {daily.map((row) => (
            <button
              key={row.from}
              class="measure-row"
              disabled={!row.landed && !row.retry.total}
              onClick={() =>
                setDetail({
                  report: row,
                  query: {
                    from: row.from,
                    until: next(row.from),
                    project,
                    model,
                  },
                })
              }
            >
              <strong>{date(row.from)}</strong>
              <Values row={row} />
              {retry(row)}
            </button>
          ))}
          <h2>Model leaderboard</h2>
          <div class="measure-row sorting">
            {(['model', ...keys] as const).map((key) => (
              <button
                aria-label={
                  'Sort by ' + (key === 'model' ? 'model' : columns[key])
                }
                onClick={() =>
                  setSort({
                    key,
                    ascending:
                      sort.key === key ? !sort.ascending : key !== 'landed',
                  })
                }
              >
                {key === 'model' ? 'Model' : columns[key]}
                {sort.key === key ? (sort.ascending ? ' ↑' : ' ↓') : ''}
              </button>
            ))}
          </div>
          {ranked.length === 0 && <p>No landings in this period.</p>}
          {ranked.map((row) => (
            <details key={row.model}>
              <summary class="measure-row">
                <strong>{row.model}</strong>
                <Values row={row} />
              </summary>
              <button
                onClick={() =>
                  setDetail({
                    report: analytics(available, {
                      ...range,
                      model: row.model,
                    }),
                    query: {
                      from: range.from,
                      until: range.until,
                      project,
                      model: row.model,
                    },
                  })
                }
              >
                View {row.landed} {row.landed === 1 ? 'landing' : 'landings'}{' '}
                and checks
              </button>
            </details>
          ))}
        </>
      )}
      <Dialog
        open={!!detail}
        onClose={() => setDetail(null)}
        class="panel"
        label="Contributing work"
      >
        {detail && (
          <Evidence
            report={detail.report}
            query={detail.query}
            close={() => setDetail(null)}
          />
        )}
      </Dialog>
    </section>
  );
}

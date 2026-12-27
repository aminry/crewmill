/**
 * The Plan: the waves as a Gantt chart (a bar per wave from its start to its
 * target, filled by its progress, with weekly date ticks, the targets and
 * "now"), each wave's summary, and every open wave's epics. Every bar has a
 * tooltip with its exact numbers.
 */
import type { ComponentChildren } from 'preact';
import { shortDate, type Clock } from '../src/format.ts';
import type { Counts, Model, WaveView } from '../src/model.ts';
import type { ViewData } from './data.ts';
import type { TaskNode } from '../../goal/graph.ts';
import { useState } from 'preact/hooks';
import { TimelineBody, useTimeline } from './timeline.tsx';
import {
  taskMark,
  Mark,
  Empty,
  Meter,
  PageHead,
  Section,
  StaleNote,
  useClock,
} from './parts.tsx';

const DAY = 86_400_000;
const dayOf = (date: string | undefined) =>
  date
    ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00:00Z` : date)
    : NaN;

const WAVE_STATE: Record<string, string> = {
  running: 'Running',
  next: 'Next',
  'not-started': 'Not started',
  done: 'Done',
};

/**
 * `plan 49/50 · follow-ups 3 open, 2 done` (leaving out `, n done` when none
 * are closed); empty where there is no follow-up, so a count from the plan
 * alone reads as before.
 */
export function split(counts: Counts) {
  const { plan, followUps } = counts;
  if (!followUps.open && !followUps.closed) return '';
  const follow = followUps.closed
    ? `follow-ups ${followUps.open} open, ${followUps.closed} done`
    : `follow-ups ${followUps.open} open`;
  return plan ? `plan ${plan.done}/${plan.total} · ${follow}` : follow;
}

function SplitLine({ counts }: { counts: Counts }) {
  const text = split(counts);
  return text ? <p class="counts">{text}</p> : null;
}

const percent = (done: number, total: number) =>
  total ? Math.round((Math.min(done, total) / total) * 100) : 0;

/** A chart mark with a tooltip of its exact numbers, on hover and on focus. */
export function Tip({
  label,
  lines,
  class: className,
  style,
  align = 'center',
  children,
}: {
  label: string;
  lines: string[];
  class?: string;
  style?: Record<string, string>;
  /** Which edge of the bar the box lines up with, so it stays on screen. */
  align?: 'start' | 'center' | 'end';
  children?: ComponentChildren;
}) {
  return (
    <span
      class={`tip${className ? ` ${className}` : ''}${align === 'center' ? '' : ` tip-${align}`}`}
      style={style}
      tabIndex={0}
      role="img"
      aria-label={label}
    >
      {children}
      <span class="tip-box" aria-hidden="true">
        {lines.map((line) => (
          <span>{line}</span>
        ))}
      </span>
    </span>
  );
}

export function WaveSummary({ wave }: { wave: WaveView }) {
  const clock = useClock();
  const only = wave.epics.length === 1 ? wave.epics[0] : undefined;
  const sameProgress =
    wave.state !== 'done' &&
    only &&
    only.done === wave.done &&
    only.total === wave.total;
  return (
    <div class={`wave ${wave.state}`}>
      <div class="top">
        <b>{wave.title}</b>
        <span class="muted">
          {wave.done}/{wave.total}
        </span>
      </div>
      {sameProgress ? null : (
        <Meter done={wave.done} total={wave.total} state={wave.state} />
      )}
      <SplitLine counts={wave} />
      <div class="top sub">
        <span>{WAVE_STATE[wave.state] ?? wave.state}</span>
        {wave.target ? (
          <span>Target {shortDate(wave.target, clock)}</span>
        ) : null}
      </div>
    </div>
  );
}

interface Span {
  wave: WaveView;
  start: number;
  end: number;
}

/** Each wave's bar: only real dates are drawn. */
function spans(waves: WaveView[], clock: Clock): Span[] {
  // A wave's bar runs from its start (its own, or the target of the dated wave
  // before it) to its target if it has one, else its finish if the collector
  // records it, else, while it is running, to now. A wave without those keeps
  // its row and says what it knows.
  let previousTarget = NaN;
  return waves.map((wave) => {
    const target = dayOf(wave.target);
    // A wave that exists only as a label has no dates to borrow either.
    const start = Number.isFinite(dayOf(wave.started))
      ? dayOf(wave.started)
      : wave.plan
        ? previousTarget
        : NaN;
    if (Number.isFinite(target)) previousTarget = target;
    const end = Number.isFinite(target)
      ? target
      : Number.isFinite(dayOf(wave.finished))
        ? dayOf(wave.finished)
        : wave.state === 'running'
          ? clock.now
          : NaN;
    return Number.isFinite(end) && Number.isFinite(start)
      ? { wave, start, end: Math.max(end, start + DAY) }
      : { wave, start: NaN, end: NaN };
  });
}

/** The plan as a Gantt: a bar per wave, dotted targets, the "now" line. */
export function Gantt({ waves }: { waves: WaveView[] }) {
  const clock = useClock();
  const rows = spans(waves, clock);
  const dated = rows.filter((span) => Number.isFinite(span.start));
  if (!dated.length) return null;
  const first = Math.min(...dated.map((span) => span.start), clock.now);
  const last = Math.max(...dated.map((span) => span.end), clock.now + DAY);
  // Weekly ticks from the first day, with a margin on each side that keeps
  // the first week's label clear of the edge.
  const pad = Math.max(DAY, (last - first) * 0.1);
  const from = first - pad;
  const to = last + pad;
  const x = (t: number) => (((t - from) / (to - from)) * 100).toFixed(2);
  const ticks: number[] = [];
  for (let t = first; t <= to; t += 7 * DAY) ticks.push(t);
  // A label is centred on its week line; one too near an edge is left out.
  const labelled = ticks.filter((t) => Number(x(t)) >= 8 && Number(x(t)) <= 92);
  const date = (t: number) => shortDate(new Date(t).toISOString(), clock);
  const hasTarget = rows.some(({ wave }) =>
    Number.isFinite(dayOf(wave.target)),
  );
  return (
    <figure class="sheet gantt" aria-label="Waves over time">
      <div class="chart-head">
        <span class="label" />
        <div class="axis" aria-hidden="true">
          {labelled.map((t) => (
            <span style={{ left: `${x(t)}%` }}>{date(t)}</span>
          ))}
        </div>
      </div>
      <ol class="gantt-rows">
        {rows.map(({ wave, start, end }) => {
          // "tasks" only where the count is the plan's alone.
          const label = `${wave.title}: ${wave.done} of ${wave.total} ${split(wave) ? '' : 'tasks '}done${wave.target ? `, target ${shortDate(wave.target, clock)}` : ''}`;
          // On a phone the label keeps only "Wave 2a"; the rest is for wider screens.
          const [short, ...rest] = wave.title.split(/ · |: /);
          const share = wave.total ? Math.min(1, wave.done / wave.total) : 0;
          const tip = [
            wave.title,
            `${wave.done} of ${wave.total} done (${percent(wave.done, wave.total)}%)`,
            ...(split(wave) ? [split(wave)] : []),
            ...(Number.isFinite(start) ? [`From ${date(start)}`] : []),
            ...(wave.target ? [`Target ${shortDate(wave.target, clock)}`] : []),
            ...(wave.finished
              ? [`Finished ${shortDate(wave.finished, clock)}`]
              : []),
            WAVE_STATE[wave.state] ?? wave.state,
          ];
          return (
            <li class={`gantt-row ${wave.state}`} key={wave.key}>
              <div class="label">
                <b>
                  {short}
                  {rest.length ? (
                    <span class="rest"> · {rest.join(' · ')}</span>
                  ) : null}
                </b>
                <small>
                  {wave.done}/{wave.total}
                </small>
              </div>
              <div class="track">
                {ticks.map((t) => (
                  <i class="tick" style={{ left: `${x(t)}%` }} />
                ))}
                {Number.isFinite(start) ? (
                  <Tip
                    class="span"
                    label={label}
                    lines={tip}
                    // A bar near either edge keeps its box inside the chart.
                    align={
                      (Number(x(start)) + Number(x(end))) / 2 < 35
                        ? 'start'
                        : (Number(x(start)) + Number(x(end))) / 2 > 65
                          ? 'end'
                          : 'center'
                    }
                    style={{
                      left: `${x(start)}%`,
                      width: `calc(${x(end)}% - ${x(start)}%)`,
                    }}
                  >
                    <i style={{ width: `${(share * 100).toFixed(2)}%` }} />
                  </Tip>
                ) : (
                  <span
                    class="undated"
                    role="img"
                    aria-label={label}
                    style={
                      Number.isFinite(dayOf(wave.started))
                        ? { left: `${x(dayOf(wave.started))}%` }
                        : undefined
                    }
                  >
                    {Number.isFinite(dayOf(wave.started))
                      ? `Started ${shortDate(wave.started, clock)}`
                      : 'No dates in the plan'}
                  </span>
                )}
                {Number.isFinite(dayOf(wave.target)) ? (
                  <i
                    class="target"
                    style={{ left: `${x(dayOf(wave.target))}%` }}
                  />
                ) : null}
                <i class="now" style={{ left: `${x(clock.now)}%` }} />
              </div>
            </li>
          );
        })}
      </ol>
      <figcaption class="legend">
        {hasTarget ? (
          <span>
            <span class="key target" />
            Target
          </span>
        ) : null}
        <span>
          <span class="key now" />
          Now
        </span>
        <span>
          <span class="key done" />
          Done
        </span>
        {dated.some(({ wave }) => wave.state === 'done') ? (
          <span>
            <span class="key finished" />
            Finished
          </span>
        ) : null}
      </figcaption>
    </figure>
  );
}

function Epics({ model }: { model: Model }) {
  const waves = model.waves.filter(
    (wave) => wave.state !== 'done' && wave.epics.length,
  );
  if (!waves.length) return null;
  return (
    <Section id="epics" title="By epic">
      <div class="epic-grid">
        {waves.map((wave) => {
          // A single-epic card whose wave breakdown matches its sole epic says the
          // count once, on the epic row, rather than repeating it under the heading.
          const waveSplit =
            wave.epics.length === 1 &&
            split(wave) === split(wave.epics[0]!) ? null : (
              <SplitLine counts={wave} />
            );
          return (
            <div class="sheet epics" key={wave.key}>
              <h3>{wave.title}</h3>
              {waveSplit}
              <ul>
                {wave.epics.map((epic) => (
                  <li class="epic" key={epic.id}>
                    <div class="top">
                      <span>
                        <b>{epic.id}</b>{' '}
                        {epic.title === epic.id ? '' : epic.title}
                      </span>
                      <span class="muted">
                        {epic.done}/{epic.total}
                      </span>
                    </div>
                    <Meter
                      done={epic.done}
                      total={epic.total}
                      state={epic.done === epic.total ? 'done' : wave.state}
                      label={`${epic.id}: ${epic.done} of ${epic.total} done`}
                    />
                    <SplitLine counts={epic} />
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function GoalTask({
  task,
  goal,
  index,
  critical,
}: {
  task: TaskNode;
  goal: string;
  index: number;
  critical: string[];
}) {
  const [expanded, setExpanded] = useState(false);
  const { timeline, error } = useTimeline(
    expanded && task.pr ? 'pr:' + task.pr : null,
  );
  const path = critical[index] === task.key;
  const label = (
    <>
      <Mark kind={taskMark(task.state)} /> <strong>{task.title}</strong>
      <small>
        {task.key} · {task.role} · {task.size} · {task.state}
        {task.pr ? ' · PR #' + task.pr : ''}
      </small>
    </>
  );
  return (
    <div
      class={path ? 'goal-task critical' : 'goal-task'}
      id={'plan/goal-' + goal + '-' + task.key}
    >
      {task.depends.length > 0 && (
        <div class="depends" aria-label="Depends on">
          {task.depends.map((key) => (
            <a
              key={key}
              href={'#plan/goal-' + goal + '-' + key}
              class={path && critical[index - 1] === key ? 'critical-edge' : ''}
            >
              ↑ {key}
            </a>
          ))}
        </div>
      )}
      {task.pr ? (
        <details
          open={expanded}
          onToggle={(e) => setExpanded(e.currentTarget.open)}
        >
          <summary>{label}</summary>
          {expanded &&
            (timeline ? (
              <TimelineBody timeline={timeline} chat={false} />
            ) : (
              <p>{error || 'Loading the timeline…'}</p>
            ))}
        </details>
      ) : (
        <div>{label}</div>
      )}
    </div>
  );
}

function Goals({ model }: { model: Model }) {
  return (
    <>
      {model.goals.map(({ id, title, plan }) => (
        <article key={id} class="sheet goal">
          <h3>
            {title} #{id}
          </h3>
          {'error' in plan ? (
            <p class="goal-error">
              <Mark kind="wrong" /> {plan.error}
            </p>
          ) : (
            <>
              <p>{'Critical path · ' + plan.critical.join(' → ')}</p>
              <ol>
                {plan.steps.map((layer, index) => (
                  <li key={index}>
                    <h4>
                      {'Step ' + (index + 1) + ' · Width ' + layer.length}
                    </h4>
                    <div class="goal-layer">
                      {layer.map((task) => (
                        <GoalTask
                          key={task.key}
                          task={task}
                          goal={id}
                          index={index}
                          critical={plan.critical}
                        />
                      ))}
                    </div>
                  </li>
                ))}
              </ol>
            </>
          )}
        </article>
      ))}
    </>
  );
}

export function PlanView({ views }: { views: ViewData }) {
  const model = views.model!;
  const open = model.waves.filter((wave) => wave.state !== 'done');
  const clock = useClock();
  if (!model.waves.length)
    return (
      <div class="view-plan">
        <PageHead title="Plan" />
        <StaleNote text={views.stale.plan} />
        {model.goals.length ? (
          <Goals model={model} />
        ) : (
          <div class="sheet">
            <Empty>No plan data yet. The plan collector fills this in.</Empty>
          </div>
        )}
      </div>
    );
  const dated = spans(model.waves, clock).some((span) =>
    Number.isFinite(span.start),
  );
  return (
    <div class="view-plan">
      <PageHead title="Plan" />
      <StaleNote text={views.stale.plan} />
      {dated && open.length ? (
        <div class="wave-cards">
          {open.map((wave) => (
            <div class="sheet" key={wave.key}>
              <WaveSummary wave={wave} />
            </div>
          ))}
        </div>
      ) : null}
      <Section
        id="timeline"
        title="Waves"
        aside={dated ? '' : 'No dates in the plan yet'}
      >
        {dated ? (
          <Gantt waves={model.waves} />
        ) : (
          <div class="sheet waves">
            {model.waves.map((wave) => (
              <WaveSummary wave={wave} />
            ))}
          </div>
        )}
      </Section>
      <Goals model={model} />
      <Epics model={model} />
    </div>
  );
}

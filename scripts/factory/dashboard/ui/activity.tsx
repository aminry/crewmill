/**
 * Activity: the factory's log, newest first (what lands, deploys, breaks or
 * asks), and the incidents of the last day.
 */
import { clockTime } from '../src/format.ts';
import type { IncidentView } from '../src/model.ts';
import type { LogLine, ViewData } from './data.ts';
import type { OpenTask } from './control.tsx';
import { At, Mark, PageHead, Section, useClock } from './parts.tsx';

/** Whether a summary only says its title again (a collector often sets both). */
export function repeats(summary: string, title: string) {
  const plain = (text: string) =>
    text
      .toLowerCase()
      .replace(/[\s.,;:!]+/g, ' ')
      .trim();
  const a = plain(summary);
  const b = plain(title);
  return a === b || b.startsWith(a) || a.startsWith(b);
}

export function Incidents({ incidents }: { incidents: IncidentView[] }) {
  if (!incidents.length)
    return (
      <div class="sheet incidents">
        <p class="empty">No incidents in the last day.</p>
      </div>
    );
  return (
    <ul class="sheet incidents">
      {incidents.map((incident) => {
        const fixed = incident.state === 'resolved';
        const fixes = incident.fix.length
          ? ` in ${incident.fix.map((n) => `#${n}`).join(', ')}`
          : '';
        return (
          <li class="incident" key={incident.key} data-key={incident.key}>
            <Mark kind={fixed ? 'done' : 'wrong'} />
            <div>
              <h3>{incident.title}</h3>
              {incident.summary &&
              !repeats(incident.summary, incident.title) ? (
                <p>{incident.summary}</p>
              ) : null}
              <div class={`note${fixed ? '' : ' pen'}`}>
                {fixed ? (
                  <>
                    Fixed{fixes}
                    {incident.resolvedAt ? (
                      <>
                        {' · '}
                        <At iso={incident.resolvedAt} />
                      </>
                    ) : null}
                  </>
                ) : (
                  `${incident.state === 'mitigated' ? 'Mitigated, fixing' : 'Open'}${fixes}`
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Line({ line, open }: { line: LogLine; open: OpenTask }) {
  const clock = useClock();
  const title = line.highlight ? (
    <span class="hl">{line.title}</span>
  ) : (
    line.title
  );
  const text = (
    <>
      {line.lead ? `${line.lead} ` : ''}
      {title}
      {line.word ? (
        <>
          {' '}
          <span
            class={`state${line.kind === 'wrong' || line.kind === 'blocked' ? ' pen' : ''}`}
          >
            {line.word}
          </span>
        </>
      ) : null}
    </>
  );
  return (
    <li class="ev" data-key={line.key}>
      <time dateTime={line.ts} class="when">
        {clockTime(line.ts, clock)}
      </time>
      <Mark kind={line.kind} />
      <div class="what">
        {line.subject ? (
          <button
            type="button"
            class="link"
            onClick={() => open(line.subject!)}
          >
            {text}
          </button>
        ) : (
          <div>{text}</div>
        )}
        {line.note ? <p>{line.note}</p> : null}
        {line.by ? <small>{line.by}</small> : null}
      </div>
    </li>
  );
}

export function ActivityView({
  views,
  open,
}: {
  views: ViewData;
  open: OpenTask;
}) {
  return (
    <div class="view-activity">
      <PageHead title="Activity" />
      <div class="split">
        <Section id="stream" title="Live" aside="newest first">
          <ol class="sheet stream" aria-live="polite">
            {views.log.length ? (
              views.log.map((line) => (
                <Line key={line.key} line={line} open={open} />
              ))
            ) : (
              <li class="empty">No events yet.</li>
            )}
          </ol>
        </Section>
        <Section id="incidents" title="Incidents" aside="last day">
          <Incidents incidents={views.model!.incidents} />
        </Section>
      </div>
    </div>
  );
}

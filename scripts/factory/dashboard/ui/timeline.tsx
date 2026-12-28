/**
 * A pull request's timeline, opened from a Control room card or a log line:
 * its issues, each change of state, every review round with its findings, CI
 * runs, the queue, the trains that carried it and its landing, then the live
 * output of the session that works on it.
 */
import { useEffect, useState } from 'preact/hooks';
import { ArrowUpRight } from './icons.ts';
import type { TaskTimeline, TimelineEntry } from './data.ts';
import { withProject } from './api.ts';
import { ChatLog, useChat } from './chat.tsx';
import { At, Ago, Mark } from './parts.tsx';

export function TimelineEntries({ entries }: { entries: TimelineEntry[] }) {
  if (!entries.length) return <p class="empty">Nothing recorded on it yet.</p>;
  return (
    <ol class="timeline">
      {entries.map((entry) => (
        <li class={`tl ${entry.kind}`}>
          <Mark kind={entry.mark} />
          <div class="tl-body">
            <div class="tl-head">
              <b>{entry.title}</b>
              <span class="muted">
                <At iso={entry.at} /> · <Ago iso={entry.at} />
              </span>
            </div>
            {entry.detail ? <p>{entry.detail}</p> : null}
            {entry.findings ? (
              <p class="findings">
                Findings: {entry.findings.new} new, {entry.findings.repeat}{' '}
                repeated, {entry.findings.missed} missed before
              </p>
            ) : null}
            {entry.text ? <pre class="tl-text">{entry.text}</pre> : null}
            {entry.url ? (
              <a href={entry.url} target="_blank" rel="noopener noreferrer">
                {entry.urlLabel ?? 'Open'}
                <ArrowUpRight aria-hidden="true" />
              </a>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** The live output of the role's session, read every few seconds. */
function LiveOutput({ role }: { role: string }) {
  const { data, error } = useChat(role, true);
  return (
    <div class="chat-log live-output" aria-live="polite">
      {data ? (
        <ChatLog view={data} />
      ) : (
        <p class="chat-empty">{error || 'Loading…'}</p>
      )}
    </div>
  );
}

export function TimelineBody({
  timeline,
  chat,
}: {
  timeline: TaskTimeline;
  /** The project's chat routes exist, so the session's output can be read. */
  chat: boolean;
}) {
  return (
    <>
      <div class="tl-summary">
        {timeline.state ? <span class="chip">{timeline.state}</span> : null}
        {timeline.role ? <span class="chip">{timeline.role}</span> : null}
        {timeline.url ? (
          <a href={timeline.url} target="_blank" rel="noopener noreferrer">
            Pull request #{timeline.n}
            <ArrowUpRight aria-hidden="true" />
          </a>
        ) : null}
        {timeline.issues.map((issue) =>
          issue.url ? (
            <a href={issue.url} target="_blank" rel="noopener noreferrer">
              Issue #{issue.n}
              <ArrowUpRight aria-hidden="true" />
            </a>
          ) : (
            <span>Issue #{issue.n}</span>
          ),
        )}
      </div>
      <h3 class="tl-section">What happened</h3>
      <TimelineEntries entries={timeline.entries} />
      <h3 class="tl-section">
        Live output{timeline.role ? ` of ${timeline.role}` : ''}
      </h3>
      {timeline.role && chat ? (
        <LiveOutput role={timeline.role} />
      ) : (
        <p class="empty">
          {timeline.role
            ? 'This project has no session output to read here.'
            : 'No session is named on this pull request.'}
        </p>
      )}
    </>
  );
}

/** Loads a pull request's timeline. */
export function useTimeline(subject: string | null, project?: string) {
  const [timeline, setTimeline] = useState<TaskTimeline | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setTimeline(null);
    setError('');
    if (!subject) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          project
            ? `/api/task?subject=${encodeURIComponent(subject)}&project=${encodeURIComponent(project)}`
            : withProject(`/api/task?subject=${encodeURIComponent(subject)}`),
          { cache: 'no-store', signal: controller.signal },
        );
        const body = (await response.json()) as TaskTimeline & {
          error?: string;
        };
        if (controller.signal.aborted) return;
        if (!response.ok)
          setError(body.error ?? 'The timeline could not be read.');
        else setTimeline(body);
      } catch {
        if (!controller.signal.aborted)
          setError('The timeline could not be read.');
      }
    })();
    return () => {
      controller.abort();
    };
  }, [subject, project]);
  return { timeline, error };
}

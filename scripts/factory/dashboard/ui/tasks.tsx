import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Dialog } from './dialog.tsx';
import { ChatLog, useChat } from './chat.tsx';
import type {
  IssueCard,
  IssueHistory,
  PageConfig,
  TaskLink,
  ViewData,
} from './data.ts';
import { Ago, PageHead, useClock } from './parts.tsx';
import { TimelineEntries } from './timeline.tsx';

const lanes = [
  'Stuck',
  'Landing',
  'In review',
  'Working',
  'Planning',
  'Done',
] as const;
type Lane = IssueCard['lane'];
const day = 86400000;
const keyOf = (row: TaskLink) => encodeURIComponent(row.project) + '/' + row.n;
const address = (row: TaskLink) =>
  '/' + (row.project ? '?project=' + encodeURIComponent(row.project) : '');

export function RoomLinks({ tasks }: { tasks: boolean }) {
  return (
    <nav class="room-links" aria-label="Control room">
      <a href="#control" aria-current={!tasks ? 'page' : undefined}>
        Delivery
      </a>
      <a href="#tasks" aria-current={tasks ? 'page' : undefined}>
        Tasks
      </a>
    </nav>
  );
}

function Summary({ row }: { row: IssueCard }) {
  return (
    <>
      <span class="muted">
        {row.project || row.repository || 'Issue'} #{row.n}
      </span>
      <strong>{row.title}</strong>
      <span>
        {[row.role || 'Unassigned', row.model].filter(Boolean).join(' · ')}
      </span>
      <span class="muted">
        {row.since ? <Ago iso={row.since} /> : 'Time unknown'} ·{' '}
        {row.spend
          ? (row.spend.incomplete ? 'At least ' : '') +
            '$' +
            row.spend.total.toFixed(2)
          : 'Cost unknown'}
        {row.sharedPr ? ' shared on PR #' + row.sharedPr : ''}
      </span>
      <span class="task-reason">{row.reason}</span>
    </>
  );
}

export function Tasks({
  views,
  config,
  connected,
  issue,
}: {
  views: ViewData;
  config: PageConfig;
  connected: boolean;
  issue?: { project: string; n: number };
}) {
  const { now } = useClock();
  const current = config.project ?? views.tasks?.project ?? '';
  // Returning from another project's Delivery page can rebuild this document.
  const saved = history.state?.board;
  const [all, setAll] = useState<boolean>(
    saved?.all ?? Boolean(issue && issue.project !== current),
  );
  // An empty string is the rolling day. null includes undated completions.
  const [date, setDate] = useState<string | null>(saved ? saved.date : '');
  const [choice, setChoice] = useState<Lane | undefined>(saved?.lane);

  const snapshots =
    views.taskProjects ??
    (views.tasks ? [{ ...views.tasks, version: views.version }] : []);
  const projects = views.projects?.map((p) => p.id) ?? [current];
  const scope = all ? projects : [current];
  const sources = snapshots.filter((p) => scope.includes(p.project));
  const rows = sources.flatMap((p) => p.rows);
  const cutoff = now - day;
  const localDate = date
    ? new Intl.DateTimeFormat('sv-SE', {
        timeZone: views.timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
    : null;
  const visible = rows.filter(
    (row) =>
      row.lane !== 'Done' ||
      date === null ||
      (localDate && date
        ? Boolean(
            row.since &&
            Number.isFinite(Date.parse(row.since)) &&
            localDate.format(Date.parse(row.since)) >= date,
          )
        : Date.parse(row.since ?? '') >= cutoff),
  );
  const groups = lanes.map((lane) => ({
    lane,
    cards: visible.filter((row) => row.lane === lane),
  }));
  const selected = issue
    ? snapshots.find((p) => encodeURIComponent(p.project) === issue.project)
    : undefined;
  const card = selected?.rows.find((r) => r.n === issue?.n);

  const laneNow =
    choice ?? card?.lane ?? groups.find((g) => g.cards.length)?.lane ?? 'Stuck';
  // A lane change moves the card to a different parent. Restore focus after
  // the new lane is visible, including when Escape returns from the panel.
  const focused = useRef<string>();
  const previous = useRef<string>();
  const board = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!saved || !board.current) return;
    board.current.scrollTop = saved.top;
    board.current.scrollLeft = saved.left;
    focused.current = saved.focus;
  }, []);
  const detail = issue ? issue.project + '/' + issue.n : undefined;
  useLayoutEffect(() => {
    const closing = previous.current;
    const key = closing ?? focused.current;
    previous.current = detail;
    if (detail || !key) return;
    focused.current = key;
    if (
      !closing &&
      document.activeElement?.id === 'issue-' + key &&
      document.activeElement.getClientRects().length
    )
      return;
    const moved = visible.find((row) => keyOf(row) === key);
    if (!moved) {
      if (rows.some((r) => keyOf(r) === key)) setDate(null);
      else document.querySelector<HTMLElement>('.task-filters input')?.focus();
      return;
    }
    if (
      !closing &&
      document.activeElement !== document.body &&
      document.activeElement?.id !== 'issue-' + key
    )
      return;
    setChoice(moved.lane);
    // The lane selector uses display:none for the other lanes on phones.
    // Apply it before restoring the keyboard target.
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById('issue-' + key);
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [views, detail, date]);
  const back = () => {
    if (history.state?.fromBoard) history.back();
    else {
      history.replaceState(null, '', '#tasks');
      dispatchEvent(new HashChangeEvent('hashchange'));
    }
  };
  return (
    <>
      <RoomLinks tasks />
      <PageHead title="Tasks">
        <span class="aside">
          {date === null
            ? 'All dates'
            : date
              ? 'Open work and completions since ' + date
              : 'Open work and completions in the last 24 hours'}
        </span>
      </PageHead>
      <div
        class="task-filters"
        onFocusIn={() => {
          focused.current = undefined;
        }}
      >
        {projects.length > 1 ? (
          <select
            aria-label="Task scope"
            onChange={(e) => {
              setAll(e.currentTarget.value === 'all');
              setChoice(undefined);
            }}
          >
            <option value="one" selected={!all}>
              {current}
            </option>
            <option value="all" selected={all}>
              All projects
            </option>
          </select>
        ) : null}
        <label>
          Done since{' '}
          <input
            type="date"
            value={date ?? ''}
            onInput={(e) => setDate(e.currentTarget.value)}
          />
        </label>
        {date !== '' || rows.length > visible.length ? (
          <button onClick={() => setDate(date !== '' ? '' : null)}>
            {date !== '' ? 'Last 24 hours' : 'Show all dates'}
          </button>
        ) : null}
        <select
          class="task-selector"
          aria-label="Lane"
          onChange={(e) => setChoice(e.currentTarget.value as Lane)}
        >
          {groups.map(({ lane, cards }) => (
            <option value={lane} selected={lane === laneNow}>
              {lane} ({cards.length})
            </option>
          ))}
        </select>
        <span role="status" class="muted">
          {sources.filter((s) => connected && !s.stale).length} live of{' '}
          {scope.length} projects · {visible.length} tasks
          <span class="sr-only">
            {groups.map((g) => g.lane + ' ' + g.cards.length).join(', ')}
          </span>
        </span>
      </div>
      {scope.map((id) => {
        const source = sources.find((p) => p.project === id);
        return (
          <span key={id} class="task-age">
            {id || source?.repository || 'Project'} ·{' '}
            {!source ? (
              'Unavailable'
            ) : (
              <>
                {!connected || source.stale ? 'Stale · ' : ''}
                {source.generatedAt ? (
                  <Ago iso={source.generatedAt} />
                ) : (
                  'Age unknown'
                )}
              </>
            )}
          </span>
        );
      })}
      <div class="task-board" ref={board}>
        {groups.map(({ lane, cards }) => (
          <section
            key={lane}
            class={'task-lane' + (lane === laneNow ? ' selected' : '')}
            aria-label={lane}
          >
            <h2>
              {lane} <span>{cards.length}</span>
            </h2>
            {cards.map((row) => (
              <a
                class="issue-card"
                onFocus={() => {
                  focused.current = keyOf(row);
                }}
                key={keyOf(row)}
                id={'issue-' + keyOf(row)}
                href={'#tasks/' + keyOf(row)}
                onClick={(e) => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  const boardState = {
                    all,
                    date,
                    lane: row.lane,
                    focus: keyOf(row),
                    top: board.current!.scrollTop,
                    left: board.current!.scrollLeft,
                  };
                  history.replaceState({ board: boardState }, '');
                  history.pushState(
                    { fromBoard: true, board: boardState },
                    '',
                    e.currentTarget.href,
                  );
                  dispatchEvent(new HashChangeEvent('hashchange'));
                }}
              >
                <Summary row={row} />
              </a>
            ))}
            {!cards.length ? <p class="empty">No tasks</p> : null}
          </section>
        ))}
      </div>
      <Dialog
        open={!!issue}
        onClose={back}
        class="panel issue-panel"
        label="Issue timeline"
      >
        {card ? (
          <Inspector
            key={keyOf(card)}
            row={card}
            config={config}
            revision={selected!.version}
            connected={connected}
            back={back}
          />
        ) : (
          <div class="panel-head">
            <button onClick={back}>Back</button>Issue unavailable
          </div>
        )}
      </Dialog>
    </>
  );
}

function Output({ row }: { row: IssueCard }) {
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [paused, setPaused] = useState(false);
  const { data, error } = useChat(row.role!, !paused, {
    project: row.project,
    session: row.session!,
  });
  useEffect(() => {
    if (data && data.session?.id !== row.session) setPaused(true);
  }, [data, row.session]);
  useLayoutEffect(() => {
    const el = log.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [data]);
  return (
    <div
      class="chat-log live-output"
      ref={log}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current =
          el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
    >
      {data && data.session?.id === row.session && !error ? (
        <ChatLog view={data} />
      ) : (
        <p>{error || data?.problem || 'Output unavailable'}</p>
      )}
    </div>
  );
}

function Inspector({
  row,
  config,
  revision,
  connected,
  back,
}: {
  row: IssueCard;
  config: PageConfig;
  revision: number;
  connected: boolean;
  back: () => void;
}) {
  const [history, setHistory] = useState<IssueHistory>();
  const [error, setError] = useState('');
  const [output, setOutput] = useState(false);
  const [session] = useState(row.session);
  const [role] = useState(row.role);
  const reassigned = useRef(false);
  if (session !== row.session || role !== row.role) reassigned.current = true;
  const atEnd = useRef(false);
  const [jump, setJump] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const target = new URLSearchParams({
    subject: row.subject,
    project: row.project,
  }).toString();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/api/issue?' + target, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const next: IssueHistory = await response.json();
        if (controller.signal.aborted) return;
        if (
          next.project !== row.project ||
          next.subject !== row.subject ||
          next.repository !== row.repository
        )
          throw new Error();
        setHistory(next);
        setError('');
      } catch {
        if (!controller.signal.aborted) setError('History unavailable.');
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [target, revision, connected, row.repository]);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !history) return;
    if (atEnd.current) el.scrollTop = el.scrollHeight;
    setJump(el.scrollHeight - el.scrollTop - el.clientHeight > 48);
  }, [history]);
  const chat = address(row) + '#chat/issue-' + row.n;
  const entries = history?.entries.map((entry) => ({
    ...entry,
    title: [
      entry.link.subject.replace('issue:', 'Issue #').replace('pr:', 'PR #'),
      entry.title,
      entry.gate,
      entry.round && 'round ' + entry.round,
      entry.head,
      entry.run && 'run ' + entry.run,
      entry.train,
    ]
      .filter(Boolean)
      .join(' · '),
  }));
  return (
    <>
      <div class="panel-head">
        <button onClick={back}>Back</button>
        <h2>
          {row.project || row.repository || 'Issue'} #{row.n}
        </h2>
      </div>
      <div
        class="panel-body issue-body"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current =
            el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
          setJump(!atEnd.current);
        }}
      >
        <h2>{row.title}</h2>
        <p>
          {row.lane} · {row.reason}
        </p>
        <p class="muted">{[row.role, row.model].filter(Boolean).join(' · ')}</p>
        <div class="issue-links">
          {row.repository ? (
            <a
              href={'https://github.com/' + row.repository + '/issues/' + row.n}
            >
              Issue #{row.n}
            </a>
          ) : null}
          {(history?.pulls ?? row.pulls).map((pr) => (
            <a key={pr.subject} href={address(pr) + '#pr-' + pr.n}>
              Delivery · PR #{pr.n}
            </a>
          ))}
        </div>
        <div class="issue-record">
          <section>
            <h3>Events</h3>
            {error ? <p role="status">{error}</p> : null}
            {history?.gap ? <p>Some history is missing.</p> : null}
            {entries ? (
              <TimelineEntries entries={entries} />
            ) : !error ? (
              <p>Loading history…</p>
            ) : null}
          </section>
          <details onToggle={(e) => setOutput(e.currentTarget.open)}>
            <summary>Output</summary>
            {output && session && role && !reassigned.current ? (
              <Output row={row} />
            ) : (
              <p>Output unavailable for this session.</p>
            )}
          </details>
        </div>
      </div>
      <div class="issue-actions">
        {jump ? (
          <button
            onClick={() => {
              const el = body.current!;
              el.scrollTop = el.scrollHeight;
            }}
          >
            Jump to latest
          </button>
        ) : null}
        {config.chat ||
        config.tailnetOrigin ||
        row.project !== (config.project ?? '') ? (
          <a
            class="button primary"
            href={
              (config.listener === 'local' && config.tailnetOrigin
                ? config.tailnetOrigin
                : '') + chat
            }
          >
            Lead chat
          </a>
        ) : null}
      </div>
    </>
  );
}

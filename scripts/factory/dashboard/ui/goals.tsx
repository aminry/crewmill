import { useEffect, useRef, useState } from 'preact/hooks';
import type { GoalAction } from '../src/goals.ts';
import type { DesignCheck } from '../../goal/goal.ts';
import type { PlanTask, PlanError } from '../../goal/plan.ts';
import type { IssueHistory, ViewData, PageConfig } from './data.ts';
import { AskCardView } from './inbox.tsx';
import {
  withProject,
  projectQuery,
  postJson,
  requestAssertion,
  refreshViews,
  type Challenge,
} from './api.ts';

type Task = Omit<PlanTask, 'line'>;
type Issue = { id: string; title: string; state: string | null };
interface Detail {
  repo: string;
  roles: string[];
  checkedAt: string;
  goal: Issue;
  choices: number[];
  pull: number;
  design?: DesignCheck;
  approved: boolean;
  issues: (Issue & { key: string })[];
  ask?: { slug: string; state: string | null };
}

export function columns(tasks: Task[]) {
  const done = new Set<string>();
  const result: Task[][] = [];
  let pending = tasks;
  while (pending.length) {
    const next = pending.filter((t) => t.depends.every((k) => done.has(k)));
    if (!next.length) {
      result.push(pending);
      break;
    }
    result.push(next);
    for (const t of next) done.add(t.key);
    pending = pending.filter((t) => !done.has(t.key));
  }
  return result;
}

/** Use the rendered card positions, including wrapped titles and expanded histories. */
function Dependencies({
  tasks,
  selected,
}: {
  tasks: Task[];
  selected?: string;
}) {
  const layer = useRef<SVGSVGElement>(null);
  const [edges, draw] = useState<{ path: string; related: boolean }[]>([]);
  useEffect(() => {
    const svg = layer.current!;
    const map = svg.parentElement!;
    const nodes = new Map(
      Array.from(
        map.querySelectorAll<HTMLButtonElement>(
          '.goal-node > button:first-child',
        ),
      ).map((node) => [node.id.slice(5), node]),
    );
    function update() {
      const origin = svg.getBoundingClientRect();
      draw(
        tasks.flatMap((t) =>
          t.depends.flatMap((key) => {
            const a = nodes.get(key)?.getBoundingClientRect();
            const b = nodes.get(t.key)?.getBoundingClientRect();
            if (!a || !b || a.right >= b.left) return [];
            const x = a.right - origin.left,
              y = (a.top + a.bottom) / 2 - origin.top;
            const end = b.left - origin.left,
              target = (b.top + b.bottom) / 2 - origin.top;
            const path = [
              'M',
              x,
              y,
              'C',
              x + 12,
              y,
              end - 12,
              target,
              end,
              target,
              'm-5 -4 5 4 -5 4',
            ].join(' ');
            return [{ path, related: key === selected || t.key === selected }];
          }),
        ),
      );
    }
    const observer = new ResizeObserver(update);
    for (const node of nodes.values()) observer.observe(node.parentElement!);
    observer.observe(map);
    update();
    return () => observer.disconnect();
  }, [tasks, selected]);
  return (
    <svg ref={layer} class="goal-edges" aria-hidden="true">
      {edges.map((edge) => (
        <path d={edge.path} class={edge.related ? 'highlight' : ''} />
      ))}
    </svg>
  );
}
function changes(before: Task[], after: Task[]) {
  const old = new Map(before.map((t) => [t.key, t]));
  const current = new Map(after.map((t) => [t.key, t]));
  return [...new Set([...old.keys(), ...current.keys()])].map((key) => {
    const from = old.get(key),
      to = current.get(key);
    if (JSON.stringify(from) === JSON.stringify(to)) return null;
    return (
      <section key={key}>
        <strong>{key}</strong>
        {from && <pre>Before {JSON.stringify(from, null, 2)}</pre>}
        {to && <pre>After {JSON.stringify(to, null, 2)}</pre>}
      </section>
    );
  });
}

function Request({
  action,
  text,
  done,
  close,
}: {
  action: GoalAction;
  text: string;
  done: (issue?: string) => void;
  close: () => void;
}) {
  const [challenge, setChallenge] = useState<
    Challenge & { preview: unknown }
  >();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const active = useRef(true);
  useEffect(
    () => () => {
      active.current = false;
    },
    [],
  );
  async function submit() {
    const payload = { role: 'lead', goal: action, text };
    setBusy(true);
    let sending = false;
    try {
      if (!challenge) {
        const reply = await postJson<
          Challenge & { preview: unknown; errors?: PlanError[] }
        >(withProject('/api/chat/challenge'), payload);
        if (!reply.ok) {
          setMessage(
            [
              reply.data.error || 'Could not check request.',
              ...(reply.data.errors?.map(
                (e) => 'Line ' + e.line + ' · ' + e.message,
              ) ?? []),
            ].join('\n'),
          );
          return;
        }
        setChallenge(reply.data);
        setMessage('');
        return;
      }
      const assertion = await requestAssertion(challenge);
      if (!active.current) return;
      sending = true;
      const reply = await postJson<{ issue?: string }>(
        withProject('/api/chat/send'),
        { ...payload, nonce: challenge.nonce, assertion },
      );
      if (reply.ok) {
        refreshViews();
        done(reply.data.issue);
        return;
      }
      if (reply.status >= 500) refreshViews();
      setChallenge(undefined);
      setUncertain(reply.status >= 500 && !reply.data.issue);
      setMessage(reply.data.error || 'Reload and check delivery.');
    } catch {
      setChallenge(undefined);
      setUncertain(sending);
      if (sending) refreshViews();
      setMessage(
        sending
          ? 'Delivery uncertain. Check goals and lead chat before retrying.'
          : 'Confirmation cancelled or unavailable. Your draft is here.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="goal-request">
      {challenge && (
        <details open>
          <summary>Review before signing</summary>
          <pre>
            {typeof challenge.preview === 'string'
              ? challenge.preview
              : JSON.stringify(challenge.preview, null, 2)}
          </pre>
        </details>
      )}
      <p role="status">{message}</p>
      {uncertain ? (
        <a href="#chat">Check lead chat</a>
      ) : (
        <button type="button" disabled={busy || !text.trim()} onClick={submit}>
          {challenge
            ? 'Confirm with passkey'
            : action.kind === 'create'
              ? 'Preview goal'
              : action.kind === 'revise'
                ? 'Check and preview revision'
                : 'Request approval'}
        </button>
      )}
      <button type="button" disabled={busy} onClick={close}>
        Cancel
      </button>
    </div>
  );
}

function tasksOf(design: DesignCheck) {
  return (
    design.check?.tasks.map(
      ({ key, title, role, size, acceptance, depends }) => ({
        key,
        title,
        role,
        size,
        acceptance,
        depends,
      }),
    ) ?? []
  );
}

function Editor({
  data,
  views,
  open,
  reload,
  requested,
  remember,
}: {
  data: Detail;
  views: ViewData;
  open: (subject: string) => void;
  reload: () => void;
  requested?: { head: string; tasks: Task[] };
  remember: (tasks: Task[]) => void;
}) {
  const { design, goal, pull, repo, roles, ask } = data;
  const base = tasksOf(design!);
  const head = design!.head;
  const [draft, setDraft] = useState(base);
  const [editing, setEditing] = useState(false);
  const inspector = useRef<HTMLElement>(null);
  const [selected, select] = useState(base[0]?.key);
  const [list, setList] = useState(matchMedia('(max-width: 1100px)').matches);
  const [key, setKey] = useState('');
  const [reviewed, review] = useState(false);
  const [sent, setSent] = useState(false);
  const [preview, setPreview] = useState(false);
  const dirty = JSON.stringify(base) !== JSON.stringify(draft);
  const task = draft.find((t) => t.key === selected);
  const successors = draft.filter((t) => t.depends.includes(selected ?? ''));
  const askCard = views.asks.find((a) => a.slug === ask?.slug);
  const waiting = requested?.head === head;
  const action = { goal: goal.id, pull, head };
  function edit(change: Partial<Task>) {
    setDraft(draft.map((t) => (t === task ? { ...t, ...change } : t)));
    review(false);
  }
  function jump(id: string) {
    select(id);
    document.getElementById('node-' + id)?.focus();
  }
  return (
    <>
      <h3>
        <a href={'https://github.com/' + repo + '/pull/' + pull}>
          Design #{pull}
        </a>{' '}
        · {base.length} tasks ·{' '}
        {design!.estimate?.dollars == null
          ? 'Estimate unavailable'
          : '$' + design!.estimate.dollars.toFixed(2)}
      </h3>
      <code>{head}</code>
      <p>Checked {new Date(data.checkedAt).toLocaleString()}</p>
      {design!.problems.map((problem) => (
        <p>{problem}</p>
      ))}
      {design!.check?.errors.map((e) => (
        <p>
          Line {e.line} · {e.message}
        </p>
      ))}
      {requested &&
        (waiting ? (
          <p>Waiting for the lead to revise this head.</p>
        ) : (
          <details open>
            <summary>
              {JSON.stringify(requested.tasks) === JSON.stringify(base)
                ? 'Revision matches'
                : 'Requested revision differs from this head'}
            </summary>
            {changes(requested.tasks, base)}
          </details>
        ))}
      <div class="goal-toolbar">
        {['Graph', 'List'].map((label, i) => (
          <button
            aria-pressed={list === Boolean(i)}
            onClick={() => setList(Boolean(i))}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        class="goal-work"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && editing) {
            e.stopPropagation();
            setEditing(false);
            if (selected) requestAnimationFrame(() => jump(selected));
          }
        }}
      >
        <div class={list ? 'goal-list' : 'goal-map'}>
          {!list && <Dependencies tasks={draft} selected={selected} />}
          {columns(draft).map((group, i) => (
            <section key={i}>
              <h4>Step {i + 1}</h4>
              {group.map((t) => {
                const issue = data.issues.find((row) => row.key === t.key);
                const row = views.tasks?.rows.find(
                  (r) => r.repository === repo && r.n === Number(issue?.id),
                );
                return (
                  <div key={t.key} class="goal-node">
                    <button
                      id={'node-' + t.key}
                      aria-pressed={selected === t.key}
                      class={
                        task?.depends.includes(t.key) || successors.includes(t)
                          ? 'related'
                          : ''
                      }
                      onFocus={() => select(t.key)}
                      onClick={() => {
                        select(t.key);
                        setEditing(true);
                        if (matchMedia('(max-width: 1100px)').matches)
                          requestAnimationFrame(() =>
                            inspector.current?.focus(),
                          );
                      }}
                    >
                      <small>
                        {t.key} · {t.role} · {t.size}
                      </small>
                      <strong>{t.title}</strong>
                      {issue
                        ? '#' +
                          issue.id +
                          ' · ' +
                          (row?.lane ?? issue.state ?? 'Filed')
                        : 'Pending'}
                      {t.depends.length > 0 && (
                        <small>← {t.depends.join(', ')}</small>
                      )}
                    </button>
                    {issue && (
                      <IssueTrail id={issue.id} repo={repo} open={open} />
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </div>
        <aside
          ref={inspector}
          aria-label="Task editor"
          tabIndex={-1}
          class={editing ? 'editing' : ''}
        >
          {editing && (
            <button
              class="goal-return"
              onClick={() => {
                setEditing(false);
                if (selected) requestAnimationFrame(() => jump(selected));
              }}
            >
              ← Tasks · {repo}
            </button>
          )}
          {task && (
            <fieldset
              disabled={
                preview || waiting || data.approved || !views.interactive
              }
            >
              <legend>{task.key}</legend>
              <label>
                Title
                <input
                  value={task.title}
                  onInput={(e) => edit({ title: e.currentTarget.value })}
                />
              </label>
              <label>
                Role
                <select
                  value={task.role}
                  onChange={(e) => edit({ role: e.currentTarget.value })}
                >
                  {roles.map((role) => (
                    <option>{role}</option>
                  ))}
                </select>
              </label>
              <label>
                Size
                <select
                  value={task.size}
                  onChange={(e) =>
                    edit({ size: e.currentTarget.value as Task['size'] })
                  }
                >
                  {['S', 'M', 'L'].map((size) => (
                    <option>{size}</option>
                  ))}
                </select>
              </label>
              <label>
                Acceptance, one per line
                <textarea
                  rows={4}
                  value={task.acceptance.join('\n')}
                  onInput={(e) =>
                    edit({ acceptance: e.currentTarget.value.split('\n') })
                  }
                />
              </label>
              <details open>
                <summary>Prerequisites</summary>
                {draft
                  .filter((t) => t !== task)
                  .map((t) => (
                    <label>
                      <input
                        type="checkbox"
                        checked={task.depends.includes(t.key)}
                        onChange={(e) =>
                          edit({
                            depends: e.currentTarget.checked
                              ? [...task.depends, t.key]
                              : task.depends.filter((k) => k !== t.key),
                          })
                        }
                      />
                      {t.key}
                    </label>
                  ))}
              </details>
              <button
                disabled={
                  !!successors.length ||
                  data.issues.some((issue) => issue.key === task.key)
                }
                onClick={() => {
                  const next = draft.filter((t) => t !== task);
                  setDraft(next);
                  select(next[0]?.key);
                }}
              >
                Delete task
              </button>
            </fieldset>
          )}
          {task && (
            <nav>
              Requires{' '}
              {task.depends.map((k) => (
                <button
                  onClick={() => {
                    setEditing(false);
                    requestAnimationFrame(() => jump(k));
                  }}
                >
                  {k}
                </button>
              ))}
              <br />
              Unlocks{' '}
              {successors.map((t) => (
                <button
                  onClick={() => {
                    setEditing(false);
                    requestAnimationFrame(() => jump(t.key));
                  }}
                >
                  {t.key}
                </button>
              ))}
            </nav>
          )}
          {views.interactive && !preview && !waiting && !data.approved && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setDraft([
                  ...draft,
                  {
                    key,
                    title: '',
                    role: roles[0]!,
                    size: 'M',
                    depends: [],
                    acceptance: [''],
                  },
                ]);
                select(key);
                setKey('');
                setEditing(false);
              }}
            >
              <label>
                New task key
                <input
                  required
                  pattern="[a-z][a-z0-9-]{0,39}"
                  value={key}
                  onInput={(e) => setKey(e.currentTarget.value)}
                />
              </label>
              <button disabled={!key || draft.some((t) => t.key === key)}>
                Add task
              </button>
            </form>
          )}
        </aside>
      </div>
      {dirty ? (
        <>
          <h3>Proposed changes</h3>
          {changes(base, draft)}
          <button
            onClick={() => {
              setDraft(base);
              setPreview(false);
              select(base[0]?.key);
            }}
          >
            Discard changes
          </button>
          {preview ? (
            <Request
              action={{ kind: 'revise', ...action }}
              text={JSON.stringify(draft)}
              close={() => setPreview(false)}
              done={() => {
                remember(draft);
                setDraft(base);
                setPreview(false);
                reload();
              }}
            />
          ) : (
            <button onClick={() => setPreview(true)}>Request revision</button>
          )}
        </>
      ) : data.approved ? (
        <p>
          Approved · {data.issues.length} filed ·{' '}
          {
            base.filter((t) => !data.issues.some((row) => row.key === t.key))
              .length
          }{' '}
          pending
        </p>
      ) : waiting || !ask ? null : sent || ask.state === 'resolved' ? (
        <p>Waiting for lead</p>
      ) : (
        <>
          <a href={'https://github.com/' + repo + '/pull/' + pull + '/files'}>
            Design diff
          </a>
          <label>
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => review(e.currentTarget.checked)}
            />
            I reviewed this head
          </label>
          {reviewed &&
            (askCard ? (
              <AskCardView
                key={head}
                ask={askCard}
                interactive={views.interactive}
              />
            ) : ask.state === null && views.interactive ? (
              <Request
                action={{ kind: 'request-approval', ...action }}
                text="Request approval"
                done={() => setSent(true)}
                close={() => review(false)}
              />
            ) : (
              <p>Waiting for lead</p>
            ))}
        </>
      )}
    </>
  );
}

export function GoalsPage({
  views,
  open,
  config,
}: {
  config: PageConfig;
  views: ViewData;
  open: (subject: string) => void;
}) {
  const [goal, choose] = useState('');
  const [pull, pick] = useState<number>();
  const [outcome, write] = useState('');
  const [rows, setRows] = useState<Issue[]>([]);
  const [data, setData] = useState<Detail>();
  const [error, setError] = useState('');
  const [notice, tell] = useState('');
  const [version, bump] = useState(0);
  const [requests, save] = useState<
    Record<string, { head: string; tasks: Task[] }>
  >({});
  const trigger = useRef<HTMLElement | null>(null);
  const reload = () => bump((v) => v + 1);
  function enter(id: string) {
    setData(undefined);
    setError('');
    pick(undefined);
    choose(id);
    if (id)
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLButtonElement>('.goals-page button')
          ?.focus(),
      );
    if (!id)
      requestAnimationFrame(() =>
        document.getElementById(trigger.current?.id ?? '')?.focus(),
      );
  }
  useEffect(() => {
    if (goal === 'new') return;
    const controller = new AbortController();
    const query = goal ? '?goal=' + goal + (pull ? '&pull=' + pull : '') : '';
    fetch(withProject('/api/goals' + query), {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        const body = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          if (body.choices) setData(body);
          throw new Error(body.error || 'Goal read unavailable.');
        }
        if (goal) {
          setData(body);
          if (body.design) tell('');
        } else setRows(body.goals);
        setError('');
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [goal, pull, version, views.version]);
  const [now, tick] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const requestId = goal + '/' + data?.pull;
  return (
    <div
      class="goals-page"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && goal) {
          e.stopPropagation();
          enter('');
        }
      }}
    >
      <div class="goal-toolbar">
        {goal ? (
          <button onClick={() => enter('')}>
            ← Goals · {data?.repo ?? views.tasks?.repository}
          </button>
        ) : views.interactive ? (
          <button
            id="goal-new"
            onClick={(e) => {
              trigger.current = e.currentTarget;
              enter('new');
            }}
          >
            New goal
          </button>
        ) : (
          <a
            href={
              config.tailnetOrigin
                ? config.tailnetOrigin +
                  '/' +
                  projectQuery(config) +
                  '#plan/goals'
                : undefined
            }
          >
            Open authenticated page
          </a>
        )}
        <button onClick={reload}>Refresh</button>
      </div>
      <p role="status">{error || notice}</p>
      {data && (
        <small>
          Read{' '}
          {Math.max(0, Math.floor((now - Date.parse(data.checkedAt)) / 60000))}{' '}
          min ago{views.tasks?.stale ? ' · Task states may be stale' : ''}
        </small>
      )}
      {goal === 'new' ? (
        <section class="sheet">
          <label>
            Outcome for {views.tasks?.repository ?? config.project}
            <textarea
              rows={6}
              value={outcome}
              onInput={(e) => write(e.currentTarget.value)}
            />
          </label>
          <Request
            key={outcome}
            text={outcome}
            action={{ kind: 'create' }}
            done={(id) => {
              write('');
              tell('Planning');
              enter(id ?? '');
              reload();
            }}
            close={() => enter('')}
          />
        </section>
      ) : !goal ? (
        <div class="sheet">
          {rows.length === 0 && <p>No open goals</p>}
          {rows.map((row) => (
            <button
              id={'goal-row-' + row.id}
              class="goal-row"
              key={row.id}
              onClick={(e) => {
                trigger.current = e.currentTarget;
                enter(row.id);
              }}
            >
              <strong>
                #{row.id} · {row.title}
              </strong>
              {views.model?.goals.some((g) => String(g.id) === row.id)
                ? 'Design available'
                : 'Planning'}
            </button>
          ))}
        </div>
      ) : data ? (
        <article class="sheet">
          <h2>
            #{goal} · {data.goal.title}
          </h2>
          {!data.choices.length && <p>Planning</p>}
          {data.choices.length > 1 &&
            data.choices.map((n) => (
              <button
                aria-pressed={data.pull === n}
                onClick={() => {
                  setData(undefined);
                  pick(n);
                }}
              >
                Design #{n}
              </button>
            ))}
          {!error && data.design && (
            <Editor
              key={requestId + data.design.head}
              data={data}
              views={views}
              open={open}
              reload={reload}
              requested={requests[requestId]}
              remember={(tasks) =>
                save({
                  ...requests,
                  [requestId]: { tasks, head: data.design!.head },
                })
              }
            />
          )}
        </article>
      ) : (
        <p>Checking goal…</p>
      )}
    </div>
  );
}

function IssueTrail({
  id,
  repo,
  open,
}: {
  id: string;
  repo: string;
  open: (subject: string) => void;
}) {
  const [active, setActive] = useState(false);
  const [history, setHistory] = useState<IssueHistory>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setError(false);
    fetch(withProject('/api/issue?subject=issue:' + id), {
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        const result: IssueHistory = await r.json();
        if (result.repository !== repo || result.n !== Number(id))
          throw new Error();
        if (!controller.signal.aborted) setHistory(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [active, id, repo]);
  return (
    <details onToggle={(e) => setActive(e.currentTarget.open)}>
      <summary>Timeline #{id}</summary>
      <a href={'https://github.com/' + repo + '/issues/' + id}>Issue #{id}</a>
      {error ? (
        'History unavailable'
      ) : history ? (
        <>
          {history.gap && <p>History incomplete</p>}
          {history.pulls.map((pr) => (
            <button onClick={() => open(pr.subject)}>Pull #{pr.n}</button>
          ))}
          <ol>
            {history.entries.map((entry) => (
              <li>
                <time>{new Date(entry.at).toLocaleString()}</time> {entry.title}
              </li>
            ))}
          </ol>
        </>
      ) : (
        'Loading history…'
      )}
    </details>
  );
}

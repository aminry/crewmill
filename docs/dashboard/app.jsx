import { render } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import {
  Inbox,
  PanelsTopLeft,
  Users,
  GitFork,
  ChartColumn,
  Command,
  Moon,
  Sun,
  MessagesSquare,
  X,
  ArrowUpRight,
  Fingerprint,
  Check,
  Layers,
  Clock,
  ChevronRight,
  Search,
} from 'lucide-preact';
const views = ['Inbox', 'Control room', 'Agents', 'Plan', 'Analytics'];
const icons = [Inbox, PanelsTopLeft, Users, GitFork, ChartColumn];
const projects = ['Atlas', 'Grove', 'Prism'];
const states = ['Planning', 'Working', 'In review', 'Landing', 'Done', 'Stuck'];
const names =
  'Mira Jules Theo Ada Lin Kai Eve Sol Max Leo Bea Sam Ivy Eli Ren'.split(' ');
const models = [
  'OpenAI / GPT-5',
  'Anthropic / Sonnet 4',
  'Google / Gemini 2.5',
];
const tasks =
  'Define export schema|Map account roles|Scope history sync|Plan batch edits|Draft retry policy|Build export worker|Add invite form|Index revisions|Stream previews|Cache thumbnails|Validate export rows|Check login redirects|Review restore flow|Test keyboard shortcuts|Audit job retries|Ship export API|Publish team settings|Release diff viewer|Deploy file picker|Enable scheduled runs|Store export metadata|Add role badges|Record edit events|Fix focus order|Deduplicate jobs|Resolve storage quota|Recover expired invites|Repair missing snapshots|Unblock file uploads|Restore queue access'
    .split('|')
    .map((title, i) => ({
      title,
      id: 210 + i,
      project: projects[i % 3],
      agent: names[i % 15],
      model: models[Math.floor(i / 3) % 3],
      state: states[Math.floor(i / 5)],
      age: 12 + i * 3,
      cost: (1.23 + i * 0.38).toFixed(2),
    }));
const questions = [
  [
    'Should we ship exports in stages?',
    'Start with CSV',
    'Ship both formats',
    'CSV covers 86% of requests. The spreadsheet writer still needs memory tests on large reports.',
    5,
  ],
  [
    'How long should expired invites stay visible?',
    'Keep for 30 days',
    'Hide immediately',
    'Support can trace failed onboarding without keeping old invitations in the active list.',
    26,
  ],
  [
    'Which history should we index first?',
    'Last 90 days',
    'All revisions',
    'Recent changes cover most searches and fit the current storage budget.',
    2,
  ],
];
function Project({ task }) {
  return (
    <span class="project">
      <i
        style={{
          background: ['#7960df', '#169675', '#dd7950'][
            projects.indexOf(task.project)
          ],
        }}
      />
      {task.project} <small>#{task.id}</small>
    </span>
  );
}
function Avatar({ name }) {
  return (
    <b
      class="avatar"
      style={{
        background: ['#dedaff', '#ffdfc7', '#bfebdc', '#ffdaeb'][
          names.indexOf(name) % 4
        ],
      }}
    >
      {name.slice(0, 2)}
    </b>
  );
}
function Chat({ name }) {
  const [lines, set] = useState([]);
  return (
    <>
      <h2>Message {name}</h2>
      {lines.map((line) => (
        <p>{line}</p>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          set([...lines, e.target.message.value]);
          e.target.reset();
        }}
      >
        <input required name="message" placeholder="Write a message" />
        <button class="primary">Send</button>
      </form>
      <p>Simulated conversation · local only</p>
    </>
  );
}
function App() {
  const [view, go] = useState(0),
    [dark, theme] = useState(false),
    [panel, show] = useState(null),
    [mode, setMode] = useState('Pending'),
    [answered, answer] = useState({}),
    [filters, filter] = useState({}),
    [sort, order] = useState('agent'),
    [released, release] = useState([]),
    [query, search] = useState(''),
    [tick, time] = useState(0);
  const dialog = useRef();
  useEffect(() => {
    const key = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        search('');
        show({ palette: true });
      }
      if (
        ['ArrowDown', 'ArrowUp'].includes(e.key) &&
        !['SELECT', 'TEXTAREA'].includes(e.target.tagName)
      ) {
        const list = [
          ...document.querySelectorAll((panel ? 'dialog' : 'main') + ' button'),
        ];
        if (list.length) {
          e.preventDefault();
          list[
            (list.indexOf(document.activeElement) +
              (e.key === 'ArrowDown' ? 1 : -1) +
              list.length) %
              list.length
          ].focus();
        }
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [panel]);
  useEffect(() => {
    if (panel) dialog.current.showModal();
    else dialog.current.close();
  }, [panel]);
  useEffect(() => {
    if (panel?.task?.state !== 'Working') return;
    const timer = setInterval(() => time((t) => t + 1), 2000);
    return () => clearInterval(timer);
  }, [panel]);
  function navigate(i) {
    go(i);
    show(null);
    filter({});
    window.scrollTo(0, 0);
  }
  const pending = questions.map((q, i) => i).filter((i) => !answered[i]);
  const visible = tasks.filter((t) =>
    Object.entries(filters).every(([k, v]) => !v || t[k].startsWith(v)),
  );
  const agents = visible
    .filter((t) => tasks.indexOf(t) < 15 && !released.includes(t.agent))
    .sort((a, b) =>
      String(a[sort]).localeCompare(String(b[sort]), 'en', { numeric: true }),
    );
  const task = panel?.task;
  const select = (key, values) => (
    <select
      aria-label={key}
      value={filters[key] || ''}
      onChange={(e) => filter({ ...filters, [key]: e.target.value })}
    >
      <option value="">All {key === 'model' ? 'providers' : key + 's'}</option>
      {values.map((v) => (
        <option>{v}</option>
      ))}
    </select>
  );
  return (
    <div class={dark ? 'dark' : ''}>
      <header>
        <strong>
          <Layers /> Crewmill
        </strong>
        <nav>
          {views.map((v, i) => {
            const Icon = icons[i];
            return (
              <button
                class={view === i ? 'active' : ''}
                onClick={() => navigate(i)}
              >
                <Icon />
                {v}
                {!i && <em>{pending.length}</em>}
              </button>
            );
          })}
        </nav>
        <button
          aria-label="Commands"
          onClick={() => {
            search('');
            show({ palette: true });
          }}
        >
          <Command /> K
        </button>
        <button aria-label="Theme" onClick={() => theme(!dark)}>
          {dark ? <Sun /> : <Moon />}
        </button>
        <button class="primary" onClick={() => show({ chat: 'lead' })}>
          <MessagesSquare />
          Lead chat
        </button>
      </header>
      <main>
        <div class="row">
          <h1>{views[view]}</h1>
          <small>
            <i /> Live preview
          </small>
        </div>
        {view === 0 ? (
          <>
            <div class="row">
              <h3>{pending.length} decisions waiting</h3>
              <select
                aria-label="Preview state"
                onChange={(e) => setMode(e.target.value)}
              >
                {['Pending', 'Empty', 'Loading', 'Offline'].map((m) => (
                  <option>{m}</option>
                ))}
              </select>
            </div>
            {mode !== 'Pending' || !pending.length ? (
              <article>
                {mode === 'Loading'
                  ? 'Loading decisions…'
                  : mode === 'Offline'
                    ? 'Offline · reconnect to answer'
                    : 'All caught up'}
              </article>
            ) : (
              pending.map((i) => {
                const [title, a, b, why, index] = questions[i],
                  t = tasks[index];
                return (
                  <article key={i}>
                    <div class="row">
                      <Project task={t} />
                      <small>
                        {t.agent} · {t.age}m ago
                      </small>
                    </div>
                    <h2>{title}</h2>
                    <section>
                      <b>Lead recommends · {a}</b>
                      <p>{why}</p>
                    </section>
                    <footer>
                      {[a, b].map((option, j) => (
                        <button
                          class={j ? '' : 'primary'}
                          onClick={() => show({ option, i })}
                        >
                          {!j && <Check />}
                          {option}
                        </button>
                      ))}
                      <button onClick={() => show({ task: t })}>
                        Issue #{t.id}
                        <ArrowUpRight />
                      </button>
                    </footer>
                  </article>
                );
              })
            )}
          </>
        ) : null}
        {(view === 1 || view === 2) && (
          <>
            <footer>
              {select('project', projects)}
              {select(
                'model',
                models.map((m) => m.split(' ')[0]),
              )}
              {select('state', states)}
              {view === 2 && (
                <select
                  aria-label="Sort by"
                  onChange={(e) => order(e.target.value)}
                >
                  {[
                    'agent',
                    'age',
                    'cost',
                    'state',
                    'model',
                    'title',
                    'project',
                  ].map((k) => (
                    <option value={k}>Sort by {k}</option>
                  ))}
                </select>
              )}
            </footer>
            {view === 1 ? (
              <div class="board">
                {states.map((s, j) => {
                  const group = visible.filter((t) => t.state === s);
                  return (
                    <div>
                      <h3>
                        <i
                          style={{
                            background: [
                              '#929baa',
                              '#477de0',
                              '#9563de',
                              '#df9c35',
                              '#199875',
                              '#e56463',
                            ][j],
                          }}
                        />
                        {s} · {group.length}
                      </h3>
                      {group.map((t) => (
                        <button
                          key={t.id}
                          class="card"
                          onClick={() => show({ task: t })}
                        >
                          <Project task={t} />
                          <b>{t.title}</b>
                          <span>
                            <Avatar name={t.agent} />
                            {t.agent}
                          </span>
                          <small>{t.model}</small>
                          <small>
                            <Clock /> {t.age}m · ${t.cost}
                          </small>
                        </button>
                      ))}
                    </div>
                  );
                })}
              </div>
            ) : (
              <article>
                {agents.map((t) => (
                  <div key={t.agent} class="agent">
                    <button onClick={() => show({ task: t })}>
                      <Avatar name={t.agent} />
                      {t.agent}
                    </button>
                    <span>
                      {t.title}
                      <small>
                        {t.project} · #{t.id}
                      </small>
                    </span>
                    <span>
                      {t.model}
                      <small>Pool {1 + (t.id % 4)}</small>
                    </span>
                    <span>
                      {t.state}
                      <small>
                        {t.age}m turn · ${t.cost}
                      </small>
                    </span>
                    <button onClick={() => show({ chat: t.agent })}>
                      Message
                    </button>
                    <button onClick={() => show({ release: t.agent })}>
                      Release
                    </button>
                  </div>
                ))}
                {!agents.length && 'No matching sessions'}
              </article>
            )}
          </>
        )}
        {view === 3 && (
          <article>
            <h2>Atlas / Export launch</h2>
            <p>1 of 5 complete · Purple marks the critical path</p>
            {[20, 5, 10, 15].map((id, j) => (
              <>
                <div class="nodes">
                  {(j === 1 ? [id, 0] : [id]).map((n) => (
                    <button
                      class={n ? 'path' : ''}
                      onClick={() => show({ task: tasks[n] })}
                    >
                      {j === 0 && <Check />}
                      {tasks[n].title}
                      <small>{tasks[n].state}</small>
                    </button>
                  ))}
                </div>
                {j < 3 && (
                  <div class="connector">
                    {j === 0 ? '↙　↘' : j === 1 ? '↘　↙' : '↓'}
                  </div>
                )}
              </>
            ))}
          </article>
        )}
        {view === 4 && (
          <div class="charts">
            {[
              'Lead time',
              'Review rounds',
              'Cost per landed PR',
              'Flake rate',
              'First-pass approvals by model',
            ].map((label, j) => (
              <article>
                <h3>{label}</h3>
                <h2>{['3h 18m', '1.4', '$12.80', '2.1%', '74%'][j]}</h2>
                <div class="bars">
                  {[
                    [75, 45, 68, 55, 39, 48, 42],
                    [42, 64, 53, 85, 60, 42, 38],
                    [52, 72, 49, 63, 85, 47, 61],
                    [85, 43, 62, 32, 59, 40, 21],
                    [82, 74, 66],
                  ][j].map((v, k) => (
                    <div style={{ height: v + '%' }} title={String(v)}>
                      <small>
                        {j === 4
                          ? models[k].split(' / ')[1] + ' ' + v + '%'
                          : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][
                              k
                            ]}
                      </small>
                    </div>
                  ))}
                </div>
              </article>
            ))}
          </div>
        )}
      </main>
      <dialog ref={dialog} onCancel={() => show(null)}>
        <button
          aria-label="Close"
          style="float:right"
          onClick={() => show(null)}
        >
          <X />
        </button>
        {panel?.palette && (
          <>
            <h2>Commands</h2>
            <input
              autoFocus
              placeholder="Find a view or task"
              value={query}
              onInput={(e) => search(e.target.value)}
            />
            {[...views, ...tasks.map((t) => t.title)].map(
              (v, i) =>
                v.toLowerCase().includes(query.toLowerCase()) && (
                  <button
                    class="command"
                    onClick={() =>
                      i < 5 ? navigate(i) : show({ task: tasks[i - 5] })
                    }
                  >
                    {v}
                    <ChevronRight />
                  </button>
                ),
            )}
          </>
        )}
        {panel?.chat && <Chat name={panel.chat} />}
        {panel?.option && (
          <>
            <Fingerprint />
            <h2>{panel.option}</h2>
            <p>{questions[panel.i][0]}</p>
            <button
              class="primary"
              onClick={() => {
                answer({ ...answered, [panel.i]: panel.option });
                show(null);
              }}
            >
              Simulate passkey confirmation
            </button>
          </>
        )}
        {panel?.release && (
          <>
            <h2>Release {panel.release}?</h2>
            <button
              onClick={() => {
                release([...released, panel.release]);
                show(null);
              }}
            >
              Confirm release
            </button>
          </>
        )}
        {task && (
          <>
            <Project task={task} />
            <h2>{task.title}</h2>
            {[
              'Issue opened',
              'Branch started',
              'Pull request #' + (task.id + 80),
              'Review 1 · Missing retry coverage',
              'CI #112 · Passed',
              'Review 2 · Retry case verified',
              'Queue admitted',
              'Landed',
            ]
              .slice(0, [1, 2, 4, 7, 8, 5][states.indexOf(task.state)])
              .map((line) => (
                <p>●　{line}</p>
              ))}
            <h3>{task.agent} / Output</h3>
            <pre>
              {task.state === 'Working'
                ? 'Running batch ' + (tick + 1) + '…'
                : task.state}
            </pre>
          </>
        )}
      </dialog>
    </div>
  );
}
render(<App />, document.getElementById('app'));

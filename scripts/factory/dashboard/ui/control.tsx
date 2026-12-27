/**
 * The Control room: every pull request and train on its way to production as
 * lanes (review, approved, checks, in a train, main, staging, production),
 * what lands next and when, what landed in the last day, and what production
 * runs. A pull request's card opens its timeline.
 */
import type { ComponentChildren } from 'preact';
import { Clock3, GitPullRequest, Server } from './icons.ts';
import { age } from '../src/format.ts';
import type { Model, PrView, Ticket, TrainView } from '../src/model.ts';
import { trainName } from '../../train-name.ts';
import type { ViewData } from './data.ts';
import {
  Ago,
  At,
  Chip,
  ClockOnly,
  Empty,
  Mark,
  PageHead,
  Section,
  StaleNote,
  Until,
  plural,
  sha8,
  useClock,
} from './parts.tsx';
import { stateWord } from './words.ts';

/** Opens a pull request's timeline. */
export type OpenTask = (subject: string) => void;

/**
 * A train by its title up to the colon (the collector's titles end with the
 * member list, which the row shows on its own): "Hand Train 244", or, when
 * the title names no train, "Train 231 · UI batch 6".
 */
export function trainLabel(train: { n: string; title: string }) {
  // A pull request's own landing: its number, then its whole title.
  if (train.n.startsWith('pr-'))
    return `${trainName(train.n)} · ${train.title.replace(/\s*\(#\d+\)$/, '')}`;
  const label = train.title.replace(/:.*$/s, '').trim();
  return /\bTrain\s+\d+/i.test(label) ? label : `Train ${train.n} · ${label}`;
}

const members = (list: number[]) => list.map((n) => `#${n}`).join(' ');
/** How many PR numbers a phone Landed row shows before counting the rest. */
const PHONE_MEMBERS_SHOWN = 4;

/** Full member list on wide views; first four plus "+N" on narrow phone rows. */
export function LandedMembers({ list }: { list: number[] }) {
  if (list.length <= PHONE_MEMBERS_SHOWN) return <>{members(list)}</>;
  return (
    <>
      {members(list.slice(0, PHONE_MEMBERS_SHOWN))}
      <span class="members-rest">
        {' '}
        {members(list.slice(PHONE_MEMBERS_SHOWN))}
      </span>
      <span class="members-more"> +{list.length - PHONE_MEMBERS_SHOWN}</span>
    </>
  );
}

const prTitle = (pr: PrView) => `#${pr.n} ${pr.title}`;
export const trainTitle = (train: TrainView) =>
  `${trainName(train.n)}${train.members.length ? ` · ${plural(train.members.length, 'PR')}` : ''}`;

/** What a red train says it is: its class once the RM set one, else which jobs failed. */
export function redWord(train: TrainView) {
  if (train.failureClass) return train.failureClass;
  const jobs = (train.failedJobs ?? '').split(',').filter(Boolean);
  return jobs.length
    ? `Failed: ${jobs.map((job) => job.replace(/_/g, ' ')).join(', ')}`
    : 'Failed';
}

const GATE_WORDS: Record<string, string> = {
  running: 'running',
  passed: 'passed',
  failed: 'failed',
  'blocked-budget': 'stopped on budget',
};
const GATE_WRONG = new Set(['failed', 'blocked-budget']);

/**
 * A gate's result in words; a run that never reached the gate says so, and so
 * does one that is no release gate (the release command would refuse it).
 */
function gateWord(gate: {
  state: string;
  confirmed?: boolean;
  ordinary?: boolean;
}) {
  if (gate.ordinary && gate.state !== 'running')
    return `${gate.state === 'passed' ? 'hosted tests passed' : 'failed'}, not a release gate`;
  if (gate.state === 'failed' && gate.confirmed === false)
    return 'failed before the gate ran';
  return GATE_WORDS[gate.state] ?? gate.state;
}

function Row({
  rowKey,
  cls,
  when,
  sub,
  mark,
  title,
  detail,
  tail,
  open,
}: {
  rowKey: string;
  cls?: string;
  when: ComponentChildren;
  sub: ComponentChildren;
  mark: Parameters<typeof Mark>[0]['kind'];
  title: ComponentChildren;
  detail?: ComponentChildren;
  tail?: ComponentChildren;
  open?: () => void;
}) {
  const what = (
    <div class="what">
      <b>{title}</b>
      {detail ? <span>{detail}</span> : null}
    </div>
  );
  return (
    <li class={`row${cls ? ` ${cls}` : ''}`} data-key={rowKey}>
      <div class="when">
        {when}
        <small>{sub}</small>
      </div>
      <Mark kind={mark} />
      {open ? (
        <button type="button" class="what-button" onClick={open}>
          {what}
        </button>
      ) : (
        what
      )}
      {tail ? <div class="tail">{tail}</div> : null}
    </li>
  );
}

function TrainRow({ train }: { train: TrainView }) {
  const clock = useClock();
  if (train.state === 'red')
    return (
      <Row
        rowKey={train.key}
        cls="red"
        when="Red"
        sub={<Ago iso={train.since} />}
        mark="wrong"
        title={trainTitle(train)}
        detail={
          <>
            <span class="pen">
              {redWord(train)}
              {train.fix ? ` · fix ${train.fix}` : ''}
            </span>
            {train.membersError ? (
              <span class="pen"> {train.membersError}</span>
            ) : null}
          </>
        }
      />
    );
  return (
    <Row
      rowKey={train.key}
      when={train.eta ? <ClockOnly iso={train.eta} /> : '-'}
      sub={train.eta ? <Until iso={train.eta} /> : stateWord(train.state)}
      mark="running"
      title={trainTitle(train)}
      detail={
        train.membersError ? (
          <span class="pen">{train.membersError}</span>
        ) : (
          members(train.members)
        )
      }
      tail={
        <Chip>
          {stateWord(train.state)} {age(train.since, clock.now)}
        </Chip>
      }
    />
  );
}

/** What lands next and when: open trains, timed pull requests, the held. */
export function LandingNext({ model, open }: { model: Model; open: OpenTask }) {
  const rows = [
    ...model.openTrains.map((train) => (
      <TrainRow key={train.key} train={train} />
    )),
    // A blocked PR is listed once, under Held, even if it has a landing time.
    ...model.queue
      .filter((pr) => pr.eta && pr.state !== 'blocked')
      .map((pr) => (
        <Row
          key={pr.key}
          rowKey={pr.key}
          when={<ClockOnly iso={pr.eta} />}
          sub={<Until iso={pr.eta} />}
          mark="next"
          title={prTitle(pr)}
          detail={pr.role}
          tail={<Chip>{stateWord(pr.state)}</Chip>}
          open={() => open(pr.key)}
        />
      )),
    ...model.blocked.map((pr) => (
      <Row
        key={pr.key}
        rowKey={pr.key}
        cls="held"
        when="Held"
        sub={<Ago iso={pr.since} />}
        mark="blocked"
        title={prTitle(pr)}
        detail={<span class="pen">{pr.reason ?? 'Blocked'}</span>}
        tail={pr.role ? <Chip>{pr.role}</Chip> : null}
        open={() => open(pr.key)}
      />
    )),
  ];
  return (
    <ul class="sheet rows">
      {rows.length ? (
        rows
      ) : (
        <li class="empty">Nothing is on its way right now.</li>
      )}
    </ul>
  );
}

/** How many landed trains the list shows before it counts the rest. */
const LANDED_SHOWN = 12;

function Landed({ model }: { model: Model }) {
  if (!model.landed.length)
    return (
      <div class="sheet">
        <Empty>Nothing landed in the last day.</Empty>
      </div>
    );
  // A busy day lands dozens of trains: the newest are listed and the rest
  // counted, so the list stays a screen or two long on a phone.
  const hidden = Math.max(0, model.landed.length - LANDED_SHOWN);
  return (
    <ul class="sheet rows">
      {model.landed.slice(0, LANDED_SHOWN).map((train) => (
        <Row
          key={train.key}
          rowKey={train.key}
          cls="landed"
          when={<ClockOnly iso={train.since} />}
          sub={<Ago iso={train.since} />}
          mark="done"
          title={trainLabel(train)}
          // A pull request's own landing already says its number.
          detail={
            train.n.startsWith('pr-') ? undefined : (
              <LandedMembers list={train.members} />
            )
          }
          tail={train.sha ? <Chip class="mono">{sha8(train.sha)}</Chip> : null}
        />
      ))}
      {hidden ? (
        <li class="rest muted">+{hidden} more landed in the last day</li>
      ) : null}
    </ul>
  );
}

/** The production smoke: the latest run, else the deploy's own result. */
function SmokeLine({ model }: { model: Model }) {
  const smoke = model.smoke;
  if (smoke)
    return (
      <>
        <span class={smoke.state !== 'passed' ? 'pen' : ''}>
          Smoke {smoke.state}
        </span>{' '}
        <Ago iso={smoke.at} />
      </>
    );
  const prod = model.production;
  if (prod?.smoke)
    return <span class={prod.smokeOk ? '' : 'pen'}>Smoke {prod.smoke}</span>;
  return model.environments.smoke ? <>Smoke not reported</> : null;
}

export function ProductionCard({ model }: { model: Model }) {
  const prod = model.production;
  const previous = model.previousDeploys.slice(0, 2);
  const staging = model.staging;
  if (!prod && !staging)
    return (
      <div class="sheet prod">
        <Empty>No deploy recorded yet.</Empty>
      </div>
    );
  const smoke = <SmokeLine model={model} />;
  const hasSmoke = Boolean(
    model.smoke || prod?.smoke || model.environments.smoke,
  );
  const trains = prod?.trains.length
    ? `${prod.trains.length === 1 ? 'train' : 'trains'} ${prod.trains.join(', ')}`
    : '';
  return (
    <div class="sheet prod">
      {prod ? (
        <>
          <div class="kicker">
            Deploy {prod.id} · <Ago iso={prod.at} />
          </div>
          <div class="sha mono">{sha8(prod.sha)}</div>
          {hasSmoke || trains ? (
            <div class="muted">
              {hasSmoke ? smoke : null}
              {hasSmoke && trains ? ' · ' : ''}
              {trains}
            </div>
          ) : null}
        </>
      ) : model.environments.production ? (
        <Empty>No production deploy recorded yet.</Empty>
      ) : null}
      {previous.length || staging ? (
        <ul>
          {previous.map((deploy) => (
            <li key={deploy.key}>
              <span>
                <span class="mono">{sha8(deploy.sha)}</span>
                {deploy.trains.length
                  ? ` · ${deploy.trains.map((n) => `T${n}`).join(', ')}`
                  : ''}
              </span>
              <span class="muted">
                <At iso={deploy.at} />
              </span>
            </li>
          ))}
          {staging ? (
            <li>
              <span>
                Staging <span class="mono">{sha8(staging.sha)}</span>
              </span>
              <span class="muted">
                deployed <At iso={staging.at} />
              </span>
            </li>
          ) : null}
          {staging && model.environments.gate ? (
            <li class="gate">
              <span>
                Gate on <span class="mono">{sha8(staging.sha)}</span>
              </span>
              {staging.gate ? (
                <span
                  class={GATE_WRONG.has(staging.gate.state) ? 'pen' : 'muted'}
                >
                  {gateWord(staging.gate)}
                </span>
              ) : (
                <span class="muted">none yet</span>
              )}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

function TicketCard({ item, open }: { item: Ticket; open: OpenTask }) {
  const clock = useClock();
  switch (item.type) {
    case 'pr': {
      const { pr } = item;
      const blocked = pr.state === 'blocked';
      const note = blocked
        ? (pr.reason ?? 'Blocked')
        : pr.g5 === 'CHANGES'
          ? 'G5 asked for changes'
          : '';
      return (
        <li class={`ticket${blocked ? ' blocked' : ''}`} data-key={pr.key}>
          <button
            type="button"
            class="ticket-open"
            aria-label={`Open the timeline of #${pr.n}`}
            onClick={() => open(pr.key)}
          />
          <div class="top">
            <GitPullRequest aria-hidden="true" class="ref" />
            {pr.draft ? (
              <span class="badge">draft</span>
            ) : pr.queue ? (
              <span class="badge">{pr.queue}</span>
            ) : null}
          </div>
          <b class="name">
            <span class="ref">#{pr.n}</span> {pr.title}
          </b>
          <div class="meta">
            <span class="role">{pr.role}</span>
            {pr.eta && !blocked ? (
              <strong>
                <At iso={pr.eta} />
              </strong>
            ) : (
              <span>
                <Clock3 aria-hidden="true" />
                <Ago iso={pr.since} />
              </span>
            )}
          </div>
          {note ? <p class="reason">{note}</p> : null}
        </li>
      );
    }
    case 'train': {
      const { train } = item;
      const shown = train.members.slice(0, 4);
      const more = train.members.length - shown.length;
      const landed = train.state === 'landed';
      return (
        <li
          class={`ticket train${train.state === 'red' ? ' blocked' : landed ? '' : ' current'}`}
          data-key={train.key}
        >
          <b class="name">{landed ? trainLabel(train) : trainTitle(train)}</b>
          <div class="meta">
            {landed ? (
              <>
                <span>Landed</span>
                <span>
                  <At iso={train.since} />
                </span>
              </>
            ) : (
              <>
                <span>
                  {stateWord(train.state)} {age(train.since, clock.now)}
                </span>
                {train.eta ? (
                  <strong>
                    <At iso={train.eta} />
                  </strong>
                ) : null}
              </>
            )}
          </div>
          {!landed && shown.length ? (
            <div class="members">
              {shown.map((n, i) => {
                const member = (
                  <button
                    type="button"
                    class="member"
                    key={n}
                    onClick={() => open(`pr:${n}`)}
                  >
                    #{n}
                  </button>
                );
                // The count stays beside the last member shown: one flex
                // item, so it never wraps onto a line of its own.
                return more > 0 && i === shown.length - 1 ? (
                  <span class="last" key={n}>
                    {member}
                    <Chip>+{more}</Chip>
                  </span>
                ) : (
                  member
                );
              })}
            </div>
          ) : null}
          {train.state === 'red' ? (
            <p class="reason">{redWord(train)}</p>
          ) : null}
        </li>
      );
    }
    case 'gate': {
      const { gate } = item;
      const failed = gate.state === 'failed' || gate.state === 'blocked-budget';
      const early = gate.state === 'failed' && gate.confirmed === false;
      // The reason line carries what the word would otherwise say at length.
      const word = gate.ordinary
        ? (GATE_WORDS[gate.state] ?? gate.state)
        : early
          ? 'failed'
          : gateWord(gate);
      const reason = gate.ordinary
        ? 'not a release gate'
        : early
          ? 'before the gate ran'
          : '';
      return (
        <li class={`ticket${failed ? ' blocked' : ''}`} data-key={gate.key}>
          <b class="name">
            {gate.ordinary ? 'Staging run on' : 'Gate on'}{' '}
            <span class="mono">{sha8(gate.sha)}</span>
          </b>
          <div class="meta">
            <span>{word}</span>
            <span>
              <Ago iso={gate.since} />
            </span>
          </div>
          {reason ? <p class="reason">{reason}</p> : null}
        </li>
      );
    }
    case 'build':
      return (
        <li class="ticket current" data-key={`build:${item.sha ?? ''}`}>
          <b class="name mono">{sha8(item.sha)}</b>
          <div class="meta">
            <span>Deployed</span>
            <span>
              <At iso={item.at} />
            </span>
          </div>
        </li>
      );
    case 'more':
      return (
        <li class="more" data-key="more:main">
          <span class="muted">+{item.count} more not in production</span>
        </li>
      );
    case 'head':
      return (
        <li class="ticket current" data-key={`main:${item.sha ?? ''}`}>
          <b class="name">
            Head <span class="mono">{sha8(item.sha)}</span>
          </b>
          <div class="meta">
            <span>{item.train ? trainName(item.train) : 'main'}</span>
            <span>
              <At iso={item.at} />
            </span>
          </div>
        </li>
      );
    case 'deploy': {
      const { deploy, current } = item;
      return (
        <li
          class={`ticket deploy${current ? ' current' : ''}${deploy.smokeOk === false ? ' blocked' : ''}`}
          data-key={deploy.key}
        >
          <b class="name mono">{sha8(deploy.sha)}</b>
          <div class="meta">
            <span>
              {deploy.id === 'production'
                ? 'Not in the ledger'
                : `Deploy ${deploy.id}`}
            </span>
            <span>
              <At iso={deploy.at} />
            </span>
          </div>
          {current && deploy.smoke ? (
            <div class="meta">
              <span class={deploy.smokeOk === false ? 'pen' : ''}>
                Smoke {deploy.smoke}
              </span>
            </div>
          ) : null}
        </li>
      );
    }
  }
}

/** A station's count: its tickets, and what its "+N more" stands for. */
const stationCount = (tickets: Ticket[]) =>
  tickets.reduce(
    (sum, item) => sum + (item.type === 'more' ? item.count : 1),
    0,
  );

export function Lanes({ model, open }: { model: Model; open: OpenTask }) {
  return (
    <ol class="lanes" style={{ '--lanes': String(model.rail.length) }}>
      {model.rail.map((station) => (
        <li class={`lane ${station.station}`} key={station.station}>
          <h3>
            <i class="dot" aria-hidden="true" />
            {station.label}
            <small>{stationCount(station.tickets)}</small>
          </h3>
          {station.tickets.length ? (
            <ul class="tickets">
              {station.tickets.map((item) => (
                <TicketCard item={item} open={open} />
              ))}
            </ul>
          ) : (
            <p class="none">None</p>
          )}
        </li>
      ))}
    </ol>
  );
}

export function ControlView({
  views,
  open,
}: {
  views: ViewData;
  open: OpenTask;
}) {
  const model = views.model!;
  const next = model.openTrains.find(
    (train) => train.eta && train.state !== 'red',
  );
  return (
    <div class="view-control">
      <PageHead title="Control room">
        {next ? (
          <span class="aside">
            Next landing <At iso={next.eta} /> · <Until iso={next.eta} />
          </span>
        ) : null}
      </PageHead>
      <Section
        id="line"
        title="On the line"
        aside={
          model.slots ? (
            <>
              <Server aria-hidden="true" />
              Heavy slots: {model.slots.held} of {model.slots.total} in use
            </>
          ) : null
        }
      >
        <StaleNote text={views.stale.landing} />
        <Lanes model={model} open={open} />
      </Section>
      <div class="split">
        <div>
          <Section id="next" title="Landing next" aside="Times are yours">
            <LandingNext model={model} open={open} />
          </Section>
          <Section id="landed" title="Landed" aside="last day">
            <Landed model={model} />
          </Section>
        </div>
        {model.environments.production || model.environments.staging ? (
          <Section
            id="prod"
            title={model.environments.production ? 'In production' : 'Staging'}
          >
            <StaleNote text={views.stale.production} />
            <ProductionCard model={model} />
          </Section>
        ) : null}
      </div>
    </div>
  );
}

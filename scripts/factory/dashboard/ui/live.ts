/**
 * The page's live data. Updates come as server-sent events; while the stream
 * is down (a phone asleep, the Mac restarting) the page asks every 30
 * seconds instead. The clock moves on by itself between updates, so relative
 * times stay current.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { withProject } from './api.ts';
import type { ViewData } from './data.ts';

const POLL_MS = 30_000;
const CLOCK_MS = 30_000;

export interface Live {
  views: ViewData;
  /** The server's clock, moved on by the page's own since the last update. */
  now: number;
  connected: boolean;
}

/** Whether a message is views data this page can use. */
function usable(value: unknown): value is ViewData {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ViewData).version === 'number' &&
    typeof (value as ViewData).now === 'number'
  );
}

/** O(1)-per-project equality check for analyticsProjects without JSON.stringify. */
export function sameAnalyticsProjects(
  before: ViewData['analyticsProjects'],
  next: ViewData['analyticsProjects'],
): boolean {
  if (before === next) return true;
  if (!before || !next || before.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const a = before[i]!;
    const b = next[i]!;
    if (
      a.project !== b.project ||
      a.repo !== b.repo ||
      a.version !== b.version ||
      a.asOf !== b.asOf ||
      a.stale !== b.stale ||
      a.reviewsFrom !== b.reviewsFrom ||
      a.costsFrom !== b.costsFrom ||
      a.checksFrom !== b.checksFrom ||
      a.landings.length !== b.landings.length ||
      (a.checkBuckets?.length ?? 0) !== (b.checkBuckets?.length ?? 0) ||
      (a.checks?.length ?? 0) !== (b.checks?.length ?? 0) ||
      a.unavailable.length !== b.unavailable.length ||
      a.unavailable.some((item, index) => item !== b.unavailable[index])
    )
      return false;
  }
  return true;
}

export function useLive(initial: ViewData): Live {
  const [views, setViews] = useState(initial);
  const [connected, setConnected] = useState(true);
  const [, setTick] = useState(0);
  const received = useRef({ server: initial.now, local: Date.now() });

  useEffect(() => {
    let stream: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    function apply(next: unknown) {
      if (!usable(next)) return;
      received.current = { server: next.now, local: Date.now() };
      // The projects can change while this project's own version has not.
      setViews((before) =>
        before.version === next.version &&
        sameAnalyticsProjects(
          before.analyticsProjects,
          next.analyticsProjects,
        ) &&
        before.taskProjects?.length === next.taskProjects?.length &&
        !next.taskProjects?.some((snapshot, index) => {
          const last = before.taskProjects?.[index];
          return (
            snapshot.project !== last?.project ||
            snapshot.version !== last.version ||
            snapshot.generatedAt !== last.generatedAt ||
            snapshot.stale !== last.stale
          );
        }) &&
        JSON.stringify(before.projects) === JSON.stringify(next.projects) &&
        before.fresh.text === next.fresh.text
          ? before
          : next,
      );
    }

    async function poll() {
      try {
        const response = await fetch(withProject('/api/views'), {
          cache: 'no-store',
        });
        if (!response.ok) throw new Error(String(response.status));
        apply(await response.json());
        return true;
      } catch {
        return false;
      }
    }

    function connect() {
      if (closed) return;
      stream?.close();
      stream = new EventSource(withProject('/api/stream'));
      stream.addEventListener('views', (event) => {
        setConnected(true);
        try {
          apply(JSON.parse((event as MessageEvent<string>).data));
        } catch {
          // A malformed message is skipped; the next one or the poll recovers.
        }
      });
      stream.addEventListener('open', () => setConnected(true));
      stream.addEventListener('error', () => {
        setConnected(false);
        // The browser retries an interrupted stream by itself; one it closed
        // (a refused or failed response) is reopened here.
        if (stream?.readyState === EventSource.CLOSED)
          retry = setTimeout(connect, 5000);
      });
    }

    const pollTimer = setInterval(() => {
      if (stream?.readyState !== EventSource.OPEN) void poll();
    }, POLL_MS);
    const clockTimer = setInterval(() => setTick((n) => n + 1), CLOCK_MS);
    const visible = () => {
      if (document.visibilityState !== 'visible') return;
      setTick((n) => n + 1);
      void poll();
      if (!stream || stream.readyState === EventSource.CLOSED) connect();
    };
    const refresh = () => void poll();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('factory:refresh', refresh);
    connect();
    return () => {
      closed = true;
      stream?.close();
      clearTimeout(retry);
      clearInterval(pollTimer);
      clearInterval(clockTimer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('factory:refresh', refresh);
    };
  }, []);

  return {
    views,
    now: received.current.server + (Date.now() - received.current.local),
    connected,
  };
}

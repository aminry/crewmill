// What `crewmill doctor` says about the standalone runtime's sessions and
// their hosts (docs/plans/remote-runtime.md, "Setup and the doctor"): each
// session placed on a host installation-settings.json no longer lists (the
// supervisor runs no turn of it there), each session whose turns are held
// because its last turn was lost (a host unreachable past the turn's deadline
// and grace), and each lost turn whose stop still waits for its host. It
// reads the session records and changes nothing.
import { existsSync } from 'node:fs';
import { printable } from '../printable.ts';
import { hostOf, LOCAL_HOST } from '../runtime/runtime.ts';
import { INSTALLATION_SETTINGS_FILE } from '../runtime/settings.ts';
import {
  createSessionStore,
  type SessionRecord,
} from '../runtime/standalone/store.ts';
import type { Check } from './step.ts';

export const REMOTE_SESSIONS_CHECK = 'remote sessions';

const named = (record: SessionRecord) =>
  `session ${record.id} (${printable(
    [record.role, record.title].filter(Boolean).join(', ').slice(0, 120),
  )})`;

/**
 * The doctor's check of the sessions' placements, or undefined when the
 * installation lists no remote host and no session needs a word: an
 * installation that never placed one sees nothing new.
 */
export function remoteSessionsCheck(
  home: string,
  listed: readonly string[],
  env: NodeJS.ProcessEnv,
): Check | undefined {
  const store = createSessionStore({ home, env });
  if (!existsSync(store.root) && !listed.length) return undefined;
  const unlisted: string[] = [];
  const lost: string[] = [];
  const stops: string[] = [];
  const unreadable: string[] = [];
  for (const id of store.ids()) {
    let record: SessionRecord;
    try {
      record = store.read(id);
    } catch (error) {
      unreadable.push(`session ${id}: ${printable((error as Error).message)}`);
      continue;
    }
    const host = hostOf(record);
    const remote = host !== LOCAL_HOST;
    if (record.pendingStop)
      stops.push(
        `${named(record)}: its lost turn ${record.pendingStop} may still run on ${host}, which the supervisor stops once ${host} answers`,
      );
    if (record.status === 'archived') continue;
    if (remote && !listed.includes(host))
      unlisted.push(
        `${named(record)} is placed on ${host}, which ${INSTALLATION_SETTINGS_FILE} no longer lists: no turn of it runs there`,
      );
    if (record.held && record.lastTurn?.outcome === 'lost')
      lost.push(
        `${named(record)}${remote ? ` on ${host}` : ''} holds turn ${record.lastTurn.n} as lost since ${record.lastTurn.endedAt}: ${printable(record.held.slice(0, 200))}`,
      );
  }
  const failing = unlisted.length + lost.length + unreadable.length;
  if (!listed.length && !failing && !stops.length) return undefined;
  const fixes = [
    ...(unlisted.length
      ? ['list each host again until its sessions end, or archive them']
      : []),
    ...(lost.length
      ? [
          'resume each session held as lost that should go on (its messages are back in its inbox) once its host answers, or archive it',
        ]
      : []),
    ...(unreadable.length
      ? [
          'repair or remove each session record that cannot be read, since the supervisor runs no turn for it',
        ]
      : []),
  ];
  return {
    name: REMOTE_SESSIONS_CHECK,
    ok: failing === 0,
    lines: [
      ...(failing
        ? []
        : [
            'remote sessions: none placed on an unlisted host, no turn held as lost, and every session record read',
          ]),
      ...unlisted,
      ...lost,
      ...stops,
      ...unreadable,
    ],
    ...(fixes.length ? { fix: fixes.join('; ') } : {}),
  };
}

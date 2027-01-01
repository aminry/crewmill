import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['send'],
  usage: [
    'crewmill send [--interrupt] <role> "<message>"  a message to the live session of a role (rm, g5, g6, lead, backend-a ...): can wake a verified unloaded session for ordinary messages',
  ],
  async run(rest) {
    const { REVIEW_ROLES } = await import('../project.ts');
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { commandRole, sendToRole } = await import('../send.ts');
    const { reviewsEnabled, readReviews } =
      await import('../review-request.ts');
    const { current } = await import('../state.ts');
    const { decisionsSinceTurn } = await import('../decision-context.ts');

    const paths = await commandPaths();
    // `--interrupt` (before the role or right after it) replaces the session's
    // running turn: for a stop order, which would else wait for the turn's end.
    // One flag only: a second is a usage error, not a silent repeat.
    const flags = rest.slice(0, 2).filter((word) => word === '--interrupt');
    const interrupt = flags.length === 1;
    const [target, ...words] = interrupt
      ? [
          ...rest.slice(0, 2).filter((word) => word !== '--interrupt'),
          ...rest.slice(2),
        ]
      : rest;
    const [role, reply, ...extra] = target?.split('@') ?? [];
    if (
      flags.length > 1 ||
      !role ||
      words.length === 0 ||
      extra.length ||
      (reply !== undefined && (!reply || interrupt))
    ) {
      process.stderr.write(
        'usage: crewmill send [--interrupt] <role> "<message>"\n',
      );
      return 2;
    }
    const roster = readRoster();
    const key = commandRole(role);
    const gate =
      Object.values(REVIEW_ROLES).some((entry) => entry.role === key) &&
      reviewsEnabled(paths);
    if (reply) {
      // A review gate may have several live sessions and no roster row.
      // A reply must never wake its successor or stand in for a review request.
      const { leadOrOwner } = await import('../lead-check.ts');
      if (
        !roster ||
        !key ||
        key === 'lead' ||
        !leadOrOwner(process.env, () => roster.lead)
      ) {
        process.stderr.write(
          'A session reply is for the lead or owner to a named worker.\n',
        );
        return 1;
      }
      const current = gate
        ? readReviews(paths).some(
            (row) =>
              row.status === 'active' &&
              !row.archivedAt &&
              row.agent === reply &&
              REVIEW_ROLES[row.reviewer].role === key,
          )
        : roster[key] === reply;
      if (!current) {
        process.stderr.write('The asking session no longer owns this work.\n');
        return 1;
      }
      roster[key] = reply;
    } else if (gate) {
      process.stderr.write(
        'Review requests use crewmill review <owner/repo>#<pr> --head <sha>, once on the final head; the proof plan at the top of the body gets no review of its own.\n',
      );
      return 2;
    }
    const message = words.join(' ');
    return routeMessage(
      paths,
      role,
      message,
      process.env,
      console.error,
      (body, skipUnloaded) =>
        sendToRole(
          {
            run: realRunner,
            roster,
            env: process.env,
            out: (line) => process.stdout.write(`${line}\n`),
            deskContext: (id) =>
              decisionsSinceTurn(realRunner, id, () => current(paths)),
            interrupt,
            skipUnloaded: !!reply || skipUnloaded,
          },
          role,
          body,
        ),
    );
  },
} satisfies Command;

export async function routeMessage(
  paths: import('../log.ts').Paths,
  role: string,
  message: string,
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void,
  deliver: (
    body: string,
    skipUnloaded?: boolean,
  ) => { code: number; unavailable?: boolean },
) {
  const { commandRole } = await import('../send.ts');
  const { callerSessionId } = await import('../runtime/index.ts');
  if (
    commandRole(role) !== 'lead' ||
    !/^OWNER:\s*\S/.test(message.trim()) ||
    !env.FACTORY_AGENT_ROLE ||
    !callerSessionId(env)
  )
    return deliver(message).code;
  const { ROLES } = await import('../schema.ts');
  if (!ROLES.some((role) => role === env.FACTORY_AGENT_ROLE))
    return deliver(message).code;
  const { randomUUID } = await import('node:crypto');
  const slug = 'owner-msg-' + randomUUID();
  const sent = deliver(
    [
      message,
      'Answer the sender with crewmill send ' +
        env.FACTORY_AGENT_ROLE +
        ' "<answer>" or forward with crewmill-task decision ' +
        slug +
        ' --for owner --question "<question>" --summary "<why it matters>"' +
        ' --option "<id>: <label>" --option "<second-id>: <label>"' +
        ' [--recommend "<id>" --why "<reason>"]. Omit the options for a free-text question.',
    ].join('\n'),
    true,
  );
  if (!sent.unavailable) return sent.code;
  return (await recordOwnerMessage(paths, message.trim(), env, warn, slug))
    ? 0
    : 1;
}

export async function recordOwnerMessage(
  paths: import('../log.ts').Paths,
  message: string,
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void,
  slug?: string,
) {
  const { callerSessionId } = await import('../runtime/index.ts');
  if (!env.FACTORY_AGENT_ROLE || !callerSessionId(env)) return false;
  try {
    const { MAX_TEXT } = await import('../schema.ts');
    const { randomUUID } = await import('node:crypto');
    const { run } = await import('../task-main.ts');
    const code = run(
      [
        'decision',
        slug ?? 'owner-msg-' + randomUUID(),
        '--for',
        'owner',
        '--question',
        message.slice(0, MAX_TEXT),
        '--summary',
        'The lead is unavailable. Reply directly to the asking session.',
      ],
      { paths, env, out: console.log, err: () => {} },
    );
    if (code === 0) return true;
  } catch {
    // Report a failed fallback through the same exit path as a refusal.
  }
  warn(
    'Lead unavailable and recording the owner question failed. Retry the message.',
  );
  return false;
}

// The registry caps that hold a project below its own session limits (issue
// 266). An installation with several projects has two caps in its registry
// (projects.ts): the project's (`crewmill project cap <id> <n>`), which counts
// this project's builder sessions, and the installation's (`crewmill project
// cap <n>`), which counts the builder and review sessions of every project
// (start-room.ts roomRefusal, review-runner.ts). Either one, set below what the
// project's operating settings allow, binds without a word but the task
// runner's `not started:` line, so `crewmill config apply`, `config show`,
// `crewmill status` and `crewmill project cap` say so with these lines.

/** The session limits a project's settings give (`crewmill config show`). */
export interface SessionLimits {
  /** task.maxBuilderSessions, after the operating settings. */
  maxBuilderSessions: number;
  /** The most fresh review sessions per gate (reviewSessions). */
  reviewSessions: { g5: number; g6: number };
}

/** The registry's caps on the project, as projectCapsOf reads them. */
export interface RegistryCaps {
  project?: number;
  installation?: number;
}

/**
 * One sentence for each registry cap below the project's limits, naming both
 * values and the command that raises the cap; none when the caps leave room.
 * `id` is the project's registry id (FACTORY_PROJECT_ID), `<id>` when unknown.
 */
export function capWarnings(
  id: string | undefined,
  limits: SessionLimits,
  caps: RegistryCaps,
): string[] {
  const lines: string[] = [];
  const builders = limits.maxBuilderSessions;
  const { g5, g6 } = limits.reviewSessions;
  if (caps.project !== undefined && caps.project < builders)
    lines.push(
      `this project's cap in the installation registry is ${caps.project} builder sessions, below its maxBuilderSessions ${builders}, so at most ${caps.project} builders run at once; raise it with \`crewmill project cap ${id ?? '<id>'} ${builders}\``,
    );
  const sessions = builders + g5 + g6;
  if (caps.installation !== undefined && caps.installation < sessions)
    lines.push(
      `the installation's cap is ${caps.installation} builder and review sessions across all projects, below this project's maxBuilderSessions ${builders} plus its review session limits (G5 ${g5}, G6 ${g6}), ${sessions} in all; raise it with \`crewmill project cap ${sessions}\``,
    );
  return lines;
}

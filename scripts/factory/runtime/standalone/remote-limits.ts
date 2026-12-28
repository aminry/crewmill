// What the installation accepts from a turn on a remote host, and how long it
// waits for one (docs/plans/remote-runtime.md, "Bounds on a remote turn").
// A host's answers are untrusted: a runner could answer that a turn still
// runs, or hand over full chunks of output, for ever. These bounds keep such a
// turn from holding a slot or filling the installation's disk, and are wide
// enough that a real turn never meets them.

export interface RemoteTurnLimits {
  /** Bytes of a turn's `output.jsonl` the installation keeps. */
  outputBytes: number;
  /** Bytes of a turn's `stderr.log` the installation keeps. */
  stderrBytes: number;
  /** Raw bytes one poll of a host asks for, shared between its turns' two streams. */
  pollBytes: number;
  /** The least one stream is asked for in a poll, however many turns share it. */
  chunkMinBytes: number;
  /** The most one stream is asked for in a poll, and the most a runner serves. */
  chunkMaxBytes: number;
  /** Minimum time a CLI that has ended gets to hand over the rest of its output. */
  drainGraceMs: number;
  /** How long a turn may still run after SIGKILL before the supervisor stops waiting for it. */
  killGraceMs: number;
}

const MIB = 1024 * 1024;

export const REMOTE_TURN_LIMITS: Readonly<RemoteTurnLimits> = Object.freeze({
  // The largest whole Claude Code session transcript on the factory's Mac,
  // many turns of a long builder session, was 278 MB (2026-12-26); one turn
  // writes less than its session's transcript.
  outputBytes: 512 * MIB,
  // The CLIs write next to nothing on standard error.
  stderrBytes: 16 * MIB,
  // About 2.7 MiB of base64 per poll answer, well inside the SSH call's
  // 10-second limit on a slow link and its 32 MiB output buffer.
  pollBytes: 2 * MIB,
  chunkMinBytes: 64 * 1024,
  chunkMaxBytes: MIB,
  // Leave at least this long for an outage near the CLI's exit.
  drainGraceMs: 15 * 60_000,
  // SIGKILL cannot be ignored on the runner's host: a turn that still runs a
  // minute later is one the runner cannot stop or will not admit stopped.
  killGraceMs: 60_000,
});

/** How many bytes each stream of `turns` turns is asked for in one poll. */
export function chunkBytes(limits: RemoteTurnLimits, turns: number): number {
  const share = Math.floor(limits.pollBytes / (2 * Math.max(1, turns)));
  return Math.min(limits.chunkMaxBytes, Math.max(limits.chunkMinBytes, share));
}

/** A byte count as people read it: `512 MiB`, `64 KiB`, `10 bytes`. */
export function formatBytes(bytes: number): string {
  if (bytes >= MIB && bytes % MIB === 0) return `${bytes / MIB} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} bytes`;
}

/** The desk waits this long for a stopped builder to resume. */
export const BUILDER_RESUME_WAIT_MS = 2 * 3_600_000;

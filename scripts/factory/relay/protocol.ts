// The relay's wire protocol (server.ts, client.ts): one connection per
// request, each message one JSON line. The relay greets with
// `{"relay":1,"ready":true}` (or `{"draining":true}`), the client sends its
// request, and the relay answers once and closes.
import { createHash } from 'node:crypto';
import type { RelayCommand } from './policy.ts';

/** The relay protocol's version, in every request and greeting. */
export const RELAY_PROTOCOL = 1;

/** Git forwards the helper's stderr but replaces its exit code. */
export const GIT_REFUSAL = 'crewmill relay refused: ';

/** A client that sent nothing: no relay answered, or it was draining. */
export const EXIT_UNAVAILABLE = 75;
/** A client that sent its request and lost the answer: it may have run. */
export const EXIT_UNKNOWN = 76;
/** The relay refused the request; nothing ran. */
export const EXIT_REFUSED = 77;
/** The command passed the relay's time limit and was stopped. */
export const EXIT_TIMED_OUT = 124;

/** The most a request line may hold: its arguments, standard input and files. */
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** The most a request's standard input or one file argument may hold. */
export const MAX_FILE_BYTES = 1024 * 1024;
/** The most file arguments one request may carry. */
export const MAX_FILES = 4;
/** The most of a command's standard output or error the answer carries. */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface RelayRequest {
  version: typeof RELAY_PROTOCOL;
  /** The turn's `CREWMILL_RELAY_TOKEN`. */
  token: string;
  command: RelayCommand;
  args: string[];
  /** Standard input, base64, when an argument reads it (`-`). */
  stdin?: string;
  /** The content of each file argument, base64, by its argument index. */
  files?: { arg: number; data: string }[];
}

export type RelayAnswer =
  | { draining: true }
  | { refused: string }
  | {
      exit: number;
      stdout: string;
      stderr: string;
      timedOut?: true;
    };

/** The hash of a relay token, as a running turn's record holds it. */
export const relayTokenHash = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * The shape of Platform's `state.json` v1 and `events.jsonl` lines, as agreed
 * in `.superpowers/program/factory/step1-design.md` sections 2 and 9. The
 * dashboard only reads these; it never folds the log itself.
 *
 * Every field is optional where a collector may not have written it yet: the
 * views must render a partial state without throwing.
 */

import type { AskBodyEntry } from '../../ask-links.ts';

export interface Subject {
  kind: string;
  id: string;
  title?: string;
  state?: string;
  /** The `ts` of the event that set the current `state`. */
  since?: string;
  /** The `ts` of the subject's last event of any kind. */
  updated?: string;
  sha?: string;
  role?: string;
  eta?: string;
  eta_by?: string;
  fields?: Record<string, unknown>;
  links?: string[];
  askIssue?: string | null;
  notes?: number;
}

export interface EnvBlock {
  deploy?: string;
  sha?: string;
  at?: string;
}

export interface CollectorHealth {
  ts?: string;
  ok?: boolean;
  error?: string;
}

export interface FactoryState {
  deploymentSettings?: import('../../fold.ts').DeploymentSettings;
  repository?: string;
  ask_bodies?: Record<string, AskBodyEntry>;
  v: number;
  generated_at?: string;
  log_offset?: number;
  log_id?: string;
  production?: EnvBlock;
  staging?: EnvBlock;
  /** Main's head, when the collector records it. */
  main?: {
    sha?: string;
    at?: string;
    train?: string;
    /** Trains on main that production does not run yet. */
    unreleased?: string[];
  };
  collectors?: Record<string, CollectorHealth>;
  subjects?: Record<string, Subject>;
  asks_open?: string[];
}

/** One line of `events.jsonl`. */
export interface FactoryEvent {
  v?: number;
  ts: string;
  by?: string;
  op: string;
  subject: string;
  state?: string;
  role?: string;
  sha?: string;
  title?: string;
  note?: string;
  answer?: string;
  fields?: Record<string, unknown>;
  links?: string[];
}

/** An event with its place in the log: the byte offsets of its line. */
export interface LoggedEvent {
  /** The byte offset where the line starts. */
  at: number;
  /** The byte offset just past the line's newline. */
  next: number;
  event: FactoryEvent;
}

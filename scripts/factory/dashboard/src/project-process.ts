// A process that loads one project's modules in that project's environment,
// before their first import, and answers the dashboard's requests for it over
// IPC: the dashboard reads every project from one process, but a project's
// settings (its team, its roles, its repository) load once per process.
import { fork, type ChildProcess } from 'node:child_process';
import { MAX_CHALLENGES } from './answers.ts';

const REQUEST_TIMEOUT_MS = 45_000;

export interface ProjectRequest<Operation extends string = string> {
  id: number;
  operation: Operation;
  body: unknown;
}

export interface ProjectReply<Result = unknown> {
  id: number;
  /** Null when the project could not answer (it is no longer enabled, or it failed). */
  result: Result | null;
}

type Complete = (result: unknown) => void;

/** The dashboard's side of one project's process, started at its first request. */
export class ProjectProcess<Operation extends string> {
  private child?: ChildProcess;
  private nextId = 0;
  private readonly pending = new Map<number, Complete>();

  private readonly entry: string;
  private readonly args: readonly string[];
  private readonly env: NodeJS.ProcessEnv;

  constructor(entry: string, args: readonly string[], env: NodeJS.ProcessEnv) {
    this.entry = entry;
    this.args = args;
    this.env = env;
  }

  /** Whether as many requests wait as the process takes at once. */
  get busy() {
    return this.pending.size >= MAX_CHALLENGES;
  }

  close() {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const complete of this.pending.values()) complete(null);
  }

  private start() {
    const child = fork(this.entry, [...this.args], {
      cwd: this.env.FACTORY_PRODUCT_DIR,
      env: this.env,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    this.child = child;
    const disconnected = () => {
      if (this.child === child) this.close();
    };
    child.on('error', disconnected);
    child.once('disconnect', disconnected);
    child.once('exit', disconnected);
    child.on('message', ({ id, result }: ProjectReply) => {
      if (this.child === child) this.pending.get(id)?.(result);
    });
    return child;
  }

  /** The project's answer; rejects when the process is unavailable or did not answer. */
  request<Result>(operation: Operation, body: unknown): Promise<Result> {
    const child = this.child ?? this.start();
    const id = ++this.nextId;
    return new Promise<Result>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.child === child) this.close();
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, (result) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (result) resolve(result as Result);
        else reject(new Error('Project process unavailable.'));
      });
      const request: ProjectRequest<Operation> = { id, operation, body };
      child.send(request, (error) => {
        if (error && this.child === child) this.close();
      });
    });
  }
}

// The dashboard can read every project's snapshots, but every answer needs the
// project modules loaded in that project's environment, before their first import.
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MAX_CHALLENGES,
  refusalLogger,
  type AnswerRoutes,
  type ApiResult,
} from './answers.ts';

const entry = fileURLToPath(new URL('../answer-process.ts', import.meta.url));
const REQUEST_TIMEOUT_MS = 45_000;

export interface AnswerRequest {
  id: number;
  operation: 'challenge' | 'answer';
  body: unknown;
}

export interface AnswerReply {
  id: number;
  result: ApiResult | null;
}

type Complete = (result: ApiResult | null) => void;

export class ProjectAnswers implements AnswerRoutes {
  readonly recordRefusal = refusalLogger();
  private child?: ChildProcess;
  private nextId = 0;
  private readonly pending = new Map<number, Complete>();

  readonly origin: string;
  private readonly repository: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(origin: string, repository: string, env: NodeJS.ProcessEnv) {
    this.origin = origin;
    this.repository = repository;
    this.env = env;
  }

  issueChallenge(body: unknown) {
    return this.request('challenge', body);
  }

  submitAnswer(body: unknown) {
    return this.request('answer', body);
  }

  close() {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const complete of this.pending.values()) complete(null);
  }

  private start() {
    const child = fork(entry, [this.origin, this.repository], {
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
    child.on('message', ({ id, result }: AnswerReply) => {
      if (this.child === child) this.pending.get(id)?.(result);
    });
    return child;
  }

  private request(operation: AnswerRequest['operation'], body: unknown) {
    if (this.pending.size >= MAX_CHALLENGES)
      return Promise.resolve({
        status: 503,
        body: { error: 'This project is busy. Try again.' },
      });
    const child = this.child ?? this.start();
    const id = ++this.nextId;
    return new Promise<ApiResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.child === child) this.close();
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, (result) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (result) resolve(result);
        else reject(new Error('Project answer process unavailable.'));
      });
      const request: AnswerRequest = { id, operation, body };
      child.send(request, (error) => {
        if (error && this.child === child) this.close();
      });
    });
  }
}

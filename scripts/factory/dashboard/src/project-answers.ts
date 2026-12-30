// The dashboard can read every project's snapshots, but every answer needs the
// project modules loaded in that project's environment, before their first import.
import { fileURLToPath } from 'node:url';
import { refusalLogger, type AnswerRoutes, type ApiResult } from './answers.ts';
import {
  ProjectProcess,
  type ProjectReply,
  type ProjectRequest,
} from './project-process.ts';

const entry = fileURLToPath(new URL('../answer-process.ts', import.meta.url));

export type AnswerRequest = ProjectRequest<
  'challenge' | 'answer' | 'prepare' | 'commit'
>;
export type AnswerReply = ProjectReply<ApiResult>;

export class ProjectAnswers implements AnswerRoutes {
  readonly recordRefusal = refusalLogger();
  readonly origin: string;
  private readonly process: ProjectProcess<AnswerRequest['operation']>;

  constructor(origin: string, repository: string, env: NodeJS.ProcessEnv) {
    this.origin = origin;
    this.process = new ProjectProcess(entry, [origin, repository], env);
  }

  issueChallenge(body: unknown) {
    return this.request('challenge', body);
  }

  submitAnswer(body: unknown) {
    return this.request('answer', body);
  }

  prepare(body: unknown) {
    return this.request('prepare', body);
  }
  commit(body: unknown) {
    return this.request('commit', body);
  }

  close() {
    this.process.close();
  }

  private request(operation: AnswerRequest['operation'], body: unknown) {
    if (this.process.busy)
      return Promise.resolve({
        status: 503,
        body: { error: 'This project is busy. Try again.' },
      });
    return this.process.request<ApiResult>(operation, body);
  }
}

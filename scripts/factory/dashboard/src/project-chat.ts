// The chat page's side of a project's chat process (`chat-process.ts`), which
// reads the project's roster and sessions and sends with its settings loaded.
import { fileURLToPath } from 'node:url';
import { refusalLogger, type ApiResult } from './answers.ts';
import type { GoalQuery } from './goals.ts';
import type { ChatRoutes, ChatView } from './chat-view.ts';
import {
  ProjectProcess,
  type ProjectReply,
  type ProjectRequest,
} from './project-process.ts';

const entry = fileURLToPath(new URL('../chat-process.ts', import.meta.url));

export type ChatRequest = ProjectRequest<
  'goals' | 'view' | 'challenge' | 'send'
>;
export type ChatReply = ProjectReply<ChatView | ApiResult>;

const BUSY: ApiResult = {
  status: 503,
  body: { error: 'This project is busy. Try again.' },
};

export class ProjectChat implements ChatRoutes {
  readonly recordRefusal = refusalLogger();
  readonly origin?: string;
  private readonly process: ProjectProcess<ChatRequest['operation']>;

  constructor(
    repository: string,
    env: NodeJS.ProcessEnv,
    origin: string | undefined,
  ) {
    this.origin = origin;
    this.process = new ProjectProcess(
      entry,
      [repository, ...(origin ? [origin] : [])],
      env,
    );
  }

  goals(query: GoalQuery) {
    if (this.process.busy) return Promise.resolve(BUSY);
    return this.process.request<ApiResult>('goals', query);
  }

  view(role: string, session?: string) {
    if (this.process.busy) return Promise.reject(new Error('busy'));
    return this.process.request<ChatView>('view', { role, session });
  }

  issueChallenge(body: unknown) {
    if (this.process.busy) return Promise.resolve(BUSY);
    return this.process.request<ApiResult>('challenge', body);
  }

  submit(body: unknown) {
    if (this.process.busy) return Promise.resolve(BUSY);
    return this.process.request<ApiResult>('send', body);
  }

  close() {
    this.process.close();
  }
}

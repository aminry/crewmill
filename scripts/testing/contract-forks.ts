import { relative } from 'node:path';
import { ForksPoolWorker } from 'vitest/node';

// Vitest's "Worker exited unexpectedly" drops both arguments of the
// child's exit event. Record them in the parent, even for a killed child.
export class ContractFork extends ForksPoolWorker {
  private file = '<startup>';
  private stopping = false;

  override async start() {
    await super.start();
    this.on('exit', (code: number | null, signal?: NodeJS.Signals | null) => {
      if (!this.stopping)
        process.stderr.write(
          `contract worker exited unexpectedly: file=${this.file} code=${code} signal=${signal}\n`,
        );
    });
  }

  override send(message: Parameters<ForksPoolWorker['send']>[0]) {
    if (message.type === 'run' || message.type === 'collect')
      this.file = message.context.files
        .map(({ filepath }) => relative(process.cwd(), filepath))
        .join(', ');
    super.send(message);
  }

  override stop() {
    this.stopping = true;
    return super.stop();
  }
}

import { parentPort, workerData } from 'node:worker_threads';
import { handler, workReport, type Job } from './runner-daemon.ts';

const {
  home,
  job,
  containers,
}: {
  home: string;
  job: Job;
  containers?: import('./runner-container.ts').ContainerPolicy;
} = workerData;
parentPort!.postMessage(
  job.op === 'work'
    ? workReport(home, job, containers)
    : handler(home, undefined, undefined, undefined, containers)(job),
);

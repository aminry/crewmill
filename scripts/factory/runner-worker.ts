import { parentPort, workerData } from 'node:worker_threads';
import { handler, workReport, type Job } from './runner-daemon.ts';

const { home, job }: { home: string; job: Job } = workerData;
parentPort!.postMessage(
  job.op === 'work' ? workReport(home, job) : handler(home)(job),
);

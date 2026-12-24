// Prints a full run's per-test report from the project's own report store,
// given the run ID. The example's store is a folder the installation names in
// SHOP_REPORT_STORE; a real project reads its own storage the same way.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const [runId, ...rest] = process.argv.slice(2);
const store = process.env.SHOP_REPORT_STORE;
if (rest.length || !/^[1-9][0-9]*$/.test(runId ?? '')) process.exit(2);
if (!store) process.exit(3);
let report;
try {
  report = readFileSync(join(store, `${runId}.json`), 'utf8');
} catch {
  // No stored report for this run.
  process.exit(1);
}
process.stdout.write(report);

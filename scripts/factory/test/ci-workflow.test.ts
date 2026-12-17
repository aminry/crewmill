import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

// The factory's own CI: a commit of main runs on the factory Mac only once it
// passed (update.sh), so a job on a self-hosted slot must prove the slot fresh.
const workflow = parse(
  readFileSync(
    join(import.meta.dirname, '../../../.github/workflows/ci.yml'),
    'utf8',
  ),
) as {
  jobs: Record<
    string,
    { 'runs-on': string; steps: { name?: string; if?: string }[] }
  >;
};

const SELF_HOSTED = "${{ vars.FACTORY_CI_RUNNER || 'ubuntu-24.04' }}";

test.each(Object.keys(workflow.jobs))(
  '%s proves its slot fresh whenever it runs on a factory slot, whatever the label is called',
  (name) => {
    const job = workflow.jobs[name]!;
    // A set variable is what sends the job to a self-hosted slot.
    expect(job['runs-on']).toBe(SELF_HOSTED);
    const [first] = job.steps;
    expect(first?.name).toBe('Verify fresh factory slot state');
    // Keyed on the variable being set, not on its value, so renaming the
    // label cannot skip the check while the job still runs on the slots.
    expect(first?.if).toBe("vars.FACTORY_CI_RUNNER != ''");
  },
);

test('the slot report runs on every slot job, also after a failure', () => {
  const reports = Object.values(workflow.jobs).flatMap(({ steps }) =>
    steps.filter(({ name }) => name === 'Report factory slot resource use'),
  );
  expect(reports.length).toBeGreaterThan(0);
  for (const step of reports)
    expect(step.if).toBe("always() && vars.FACTORY_CI_RUNNER != ''");
});

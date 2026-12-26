import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8'));
const steps = workflow.jobs.package.steps;

test('release requires main CI and keeps both writes behind owner opt-in', () => {
  expect(steps[0].run).toContain(
    'event=push&branch=main&head_sha=$GITHUB_SHA&status=success',
  );
  expect(steps[1].with.ref).toBe('${{ github.sha }}');
  const writes = steps.filter(
    (step: { run?: string }) =>
      step.run?.includes('--provenance') || step.run?.includes('--method PUT'),
  );
  expect(writes).toHaveLength(2);
  for (const step of writes) {
    expect(step.if).toBe(
      "github.event_name == 'release' && vars.PUBLISH_RELEASE == 'true'",
    );
  }
});

test.each([
  { GITHUB_REF_NAME: 'v1.2.3-invalid' },
  { PACKAGE_NAME: 'invalid/name' },
])('rejects invalid release settings before packing', (settings) => {
  expect(() =>
    execFileSync('bash', ['scripts/ci/release/build.sh', 'unused'], {
      env: { ...process.env, ...settings },
    }),
  ).toThrow();
});

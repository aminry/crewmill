// A Vitest reporter for the installation's contract runs (contract-times.ts):
// one line per finished test with how long it ran and the time limit it ran
// under, so a test creeping toward its limit shows before it fails. Vitest's
// own output names only the slow tests' durations, and never a limit.
//
// vitest.config.ts adds it to the contract set while FACTORY_TEST_TIMES=1,
// which `crewmill contract-runs` sets for its runs (contractBuildEnv), so a
// project's own CI output stays as it was. Each line is written as its test
// ends, so a run killed at its step's timeout still keeps the tests it ran.
// Vitest's duration includes the test's beforeEach and afterEach hooks, which
// hookTimeout bounds apart, so a test with heavy hooks reads somewhat closer
// to its limit than its body alone runs.
import type { Reporter, TestCase } from 'vitest/node';
import { TEST_TIME_PREFIX } from '../factory/contract-times.ts';

export default class TestTimesReporter implements Reporter {
  onTestCaseResult(test: TestCase) {
    const diagnostic = test.diagnostic();
    const { state } = test.result();
    if (!diagnostic || (state !== 'passed' && state !== 'failed')) return;
    const children = test.meta().contractChildren;
    if (
      children?.length &&
      (state === 'failed' ||
        (!!test.options.timeout &&
          diagnostic.duration > test.options.timeout / 2))
    ) {
      process.stdout.write(
        `contract child times: ${JSON.stringify({
          file: test.module.relativeModuleId,
          name: test.fullName,
          children,
        })}\n`,
      );
    }
    process.stdout.write(
      `${TEST_TIME_PREFIX}${JSON.stringify({
        file: test.module.relativeModuleId,
        name: test.fullName,
        start: diagnostic.startTime,
        ms: Math.round(diagnostic.duration),
        timeoutMs: test.options.timeout,
        state,
      })}\n`,
    );
  }
}

// `product.ci`: what a project file may name of its CI's jobs and steps, and
// what the schema and the project file check refuse.
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { validateProjectConfig } from '../project-file.ts';
import { defaultProjectYaml } from './project-fixture.ts';

const regex = (source: string) => ({ source, flags: '' });

/** A `product.ci` block in the shape a project with roll-up jobs needs. */
const block = () => ({
  rollUps: [
    { job: 'unit', reports: regex('^unit-') },
    { job: 'Run result', reports: regex('^') },
  ],
  noVerdictJobs: [regex('^watch$')],
  queuePropagation: [
    {
      job: 'unit',
      step: 'Report the unit jobs',
      producers: [regex('^unit-(?:a|b)$')],
    },
    {
      job: 'Run result',
      step: 'Report the result',
      producers: [regex('^unit-')],
      browserReports: true,
    },
  ],
  resultJob: 'Run result',
  pathsJob: 'Classify paths',
  equivalentCheckoutStep: 'Record checkout for #{pr} at {sha}',
  laneSelector: {
    step: 'Pick lanes',
    marker: 'Lanes: ',
    lanes: ['fast', 'slow'],
    always: ['fast'],
  },
  failureList: { job: 'Coverage', step: 'Collect failing specs' },
  fullRunInputs: ['slow-lane'],
});

const withCi = (ci: unknown) => {
  const config = parse(defaultProjectYaml()) as {
    product: Record<string, unknown>;
  };
  config.product.ci = ci;
  return () => validateProjectConfig(config, 'main');
};

test('a project file with a product.ci block validates, and one without it still does', () => {
  expect(withCi(block())().product.ci).toEqual(block());
  const config = parse(defaultProjectYaml()) as {
    product: Record<string, unknown>;
  };
  delete config.product.ci;
  expect(() => validateProjectConfig(config, 'main')).not.toThrow();
});

test('one job may propagate through two steps: the duplicate check keys on (job, step)', () => {
  const queuePropagation = [
    { job: 'coverage', step: 'Require every shard', producers: [regex('^a')] },
    {
      job: 'coverage',
      step: 'Require every slow shard',
      producers: [regex('^b')],
    },
  ];
  expect(withCi({ queuePropagation })().product.ci).toEqual({
    queuePropagation,
  });
});

/** The fields that work only together, set apart from `laneSelector`. */
const net = () => ({
  resultJob: 'Run result',
  pathsJob: 'Classify paths',
  equivalentCheckoutStep: 'Record checkout for #{pr} at {sha}',
});
const lanes = { step: 's', marker: 'm', lanes: ['a'], always: [] };
const template = /equivalentCheckoutStep has an invalid format/;

test.each([
  [
    'a checkout template without {pr}',
    { equivalentCheckoutStep: 'at {sha}' },
    template,
  ],
  [
    'a checkout template without {sha}',
    { equivalentCheckoutStep: '#{pr}' },
    template,
  ],
  [
    'a checkout template with {sha} before {pr}',
    { equivalentCheckoutStep: '{sha} for #{pr}' },
    template,
  ],
  [
    'a checkout template with {sha} twice',
    {
      ...net(),
      equivalentCheckoutStep: 'Record {sha} for #{pr} at {sha}',
      laneSelector: lanes,
    },
    /equivalentCheckoutStep must hold \{pr\} once and \{sha\} once/,
  ],
  [
    'a checkout template with {pr} twice',
    {
      ...net(),
      equivalentCheckoutStep: '#{pr} #{pr} at {sha}',
      laneSelector: lanes,
    },
    /equivalentCheckoutStep must hold \{pr\} once and \{sha\} once/,
  ],
  [
    'a roll-up without its reports',
    { rollUps: [{ job: 'unit' }] },
    /reports is required/,
  ],
  [
    'a roll-up job named twice',
    {
      rollUps: [
        { job: 'unit', reports: regex('^a') },
        { job: 'unit', reports: regex('^b') },
      ],
    },
    /rollUps jobs contains duplicate values/,
  ],
  [
    'a pattern with flags',
    { noVerdictJobs: [{ source: 'x', flags: 'i' }] },
    /flags must be equal to constant/,
  ],
  [
    'a pattern that is not one',
    { noVerdictJobs: [regex('(')] },
    /is not a valid regular expression/,
  ],
  [
    'a propagation with no producers',
    { queuePropagation: [{ job: 'a', step: 'b', producers: [] }] },
    /producers must NOT have fewer than 1 items/,
  ],
  [
    'a propagated job and step named twice',
    {
      queuePropagation: [
        { job: 'a', step: 'b', producers: [regex('^x')] },
        { job: 'a', step: 'b', producers: [regex('^y')] },
      ],
    },
    /queuePropagation \(job, step\) pairs contains duplicate values/,
  ],
  [
    'a lane selector without its lanes',
    { ...net(), laneSelector: { step: 's', marker: 'm', always: [] } },
    /laneSelector\.lanes is required/,
  ],
  [
    'a lane every pick holds that no pick can hold',
    {
      ...net(),
      laneSelector: { step: 's', marker: 'm', lanes: ['a'], always: ['b'] },
    },
    /laneSelector\.always holds b, which laneSelector\.lanes does not/,
  ],
  [
    'a result job without the rest of its set',
    { resultJob: 'Run result' },
    /sets resultJob without pathsJob, equivalentCheckoutStep, laneSelector; these four work only together/,
  ],
  [
    'a lane selector without the paths job',
    { ...net(), pathsJob: undefined, laneSelector: lanes },
    /sets resultJob, equivalentCheckoutStep, laneSelector without pathsJob/,
  ],
  [
    'mainSafetyNet in fullRunInputs',
    { fullRunInputs: ['mainSafetyNet'] },
    /fullRunInputs\[0\] must NOT be valid/,
  ],
  [
    'a failure list without its step',
    { failureList: { job: 'Coverage' } },
    /failureList\.step is required|failureList must have required property 'step'/,
  ],
  ['an unknown field', { other: true }, /contains an unknown field/],
])('rejects product.ci with %s', (_, ci, message) => {
  expect(withCi(ci)).toThrow(message);
});

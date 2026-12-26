// Contract notices (issue 190): a factory pull request whose contract run
// failed on its current head was refused by the merge job on every pass while
// its owner heard nothing. The owner now hears once per head, with the
// failing suite, the first failing test and the log; the lead hears when the
// pull request has no live owner.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  CONTRACT_NOTICES,
  contractFailures,
  contractHome,
  contractNotices,
  readContracts,
  type Contracts,
} from '../contract-notices.ts';
import {
  CONTRACT_RUNS_STATE,
  CONTRACT_RUNS_SWITCH,
  emptyContractState,
  type ContractResult,
  type ContractState,
} from '../contract-runs.ts';
import { FACTORY } from '../project.ts';

const owner = '7a0d3c2e-51b4-4f6a-8e2d-9c1b0a3f4e5d';
const head = 'a'.repeat(40);
const next = 'b'.repeat(40);
const number = 190;
const log = `${head.slice(0, 12)}-p2-0c1d2e.log`;
const test1 = 'scripts/factory/contract/hooks.test.ts > hooks > runs the hook';

const failed = (extra: Partial<ContractResult> = {}): ContractResult => ({
  state: 'failed',
  at: '2026-12-25T10:00:00Z',
  reason: 'the contract tests failed',
  log,
  test: test1,
  ...extra,
});
const passed: ContractResult = { state: 'passed', at: '2026-12-25T10:00:00Z' };

function stateWith(
  results: Record<string, ContractResult>,
  at = head,
  subject = `pr:${number}`,
): ContractState {
  const state = emptyContractState();
  state.heads[at] = {
    subject,
    pairs: '{}',
    contexts: ['Contract: project 1', 'Contract: project 2'],
    results,
    at: '2026-12-25T10:00:00Z',
  };
  return state;
}

function fixture() {
  const dir = testTempDir('contract-notices-');
  const home = join(dir, 'factory-home');
  mkdirSync(home);
  const world = {
    contracts: {
      home,
      state: stateWith({ 'Contract: project 1': passed }),
    } as Contracts,
    pulls: [{ number, headRefOid: head }] as {
      number: number;
      headRefOid: string;
      foreignHead?: boolean;
    }[],
    owner: owner as string | null,
    ours: true,
    answer: true as boolean | 'absent',
    leadAnswers: true,
    asleep: false,
  };
  const notices: { owner: string; message: string; reload?: boolean }[] = [];
  const told: string[] = [];
  const output: string[] = [];
  const stateFile = join(dir, CONTRACT_NOTICES);
  const pass = () =>
    contractNotices({
      contracts: world.contracts,
      pulls: world.pulls,
      stateFile,
      ownerOf: () => world.owner,
      ours: () => world.ours,
      asleep: () => world.asleep,
      notify: (to, message, reload) => {
        notices.push({ owner: to, message, ...(reload ? { reload } : {}) });
        return world.answer;
      },
      notifyLead: (message) => {
        told.push(message);
        return world.leadAnswers;
      },
      out: (line) => output.push(line),
      now: () => new Date('2026-12-25T11:00:00Z'),
    });
  return { world, notices, told, output, pass, stateFile, home };
}

const ownerNotice = (home: string, at = head, logName = log) =>
  `Contract runs red for ${FACTORY.repo}#${number} at ${at}: Contract: project 2: the contract tests failed, first failing test ${test1}, log ${join(home, 'contract-runs', logName)}. The merge job does not land this head until every contract suite passes on it: read the log and fix the cause; a new head runs again, and so does a suite that failed against a project's default branch once that branch moves. https://github.com/${FACTORY.repo}/pull/${number}`;

describe('a failed contract run', () => {
  test('tells the owner once per head, with the suite, the first failing test and the log, and not again on the next pass', () => {
    const { world, notices, told, output, pass, home } = fixture();
    world.contracts.state = stateWith({
      'Contract: project 1': passed,
      'Contract: project 2': failed(),
    });
    expect(pass()).toBe(true);
    expect(notices).toEqual([{ owner, message: ownerNotice(home) }]);
    expect(pass()).toBe(true);
    expect(notices).toHaveLength(1);
    expect(told).toEqual([]);
    expect(output).toEqual([]);
  });

  test("reloads a closed owner's session to hear it, and only a closed one", () => {
    const { world, notices, pass, home } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    world.asleep = true;
    pass();
    expect(notices).toEqual([
      { owner, message: ownerNotice(home), reload: true },
    ]);
    world.asleep = false;
    world.pulls = [{ number, headRefOid: next }];
    world.contracts.state = stateWith(
      { 'Contract: project 2': failed() },
      next,
    );
    pass();
    expect(notices[1]).not.toHaveProperty('reload');
  });

  test('a new head that fails again tells the owner again', () => {
    const { world, notices, pass, home } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    pass();
    const nextLog = `${next.slice(0, 12)}-p2-0c1d2e.log`;
    world.pulls = [{ number, headRefOid: next }];
    world.contracts.state = stateWith(
      { 'Contract: project 2': failed({ log: nextLog }) },
      next,
    );
    expect(pass()).toBe(true);
    expect(notices.map(({ message }) => message)).toEqual([
      ownerNotice(home),
      ownerNotice(home, next, nextLog),
    ]);
  });

  test('with no live owner, tells the lead once per head; another project’s pull request tells nobody', () => {
    const { world, notices, told, pass, stateFile } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    world.owner = null;
    world.ours = false;
    expect(pass()).toBe(true);
    expect(told).toEqual([]);

    world.ours = true;
    expect(pass()).toBe(true);
    expect(pass()).toBe(true);
    expect(notices).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(
      new RegExp(
        `^ACTION contract-red-unowned: ${FACTORY.repo}#${number} at aaaaaaaa has no live builder session as its owner, and the merge job refuses it for its contract runs: Contract: project 2: the contract tests failed, first failing test `,
      ),
    );
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({
      [number]: { head, to: 'lead', at: '2026-12-25T11:00:00.000Z' },
    });
  });

  test('an owner the runtime finds absent routes to the lead', () => {
    const { world, notices, told, pass } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    world.answer = 'absent';
    expect(pass()).toBe(true);
    expect(notices).toHaveLength(1);
    expect(told).toHaveLength(1);
    expect(pass()).toBe(true);
    expect(notices).toHaveLength(1);
  });

  test('a delivery that fails is tried again on the next pass', () => {
    const { world, notices, told, output, pass } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    world.answer = false;
    expect(pass()).toBe(false);
    expect(output).toEqual([
      `contract-notices: ${FACTORY.repo}#${number}: delivery failed`,
    ]);
    world.answer = true;
    expect(pass()).toBe(true);
    expect(notices).toHaveLength(2);
    expect(told).toEqual([]);

    world.owner = null;
    world.leadAnswers = false;
    world.pulls = [{ number, headRefOid: next }];
    world.contracts.state = stateWith(
      { 'Contract: project 2': failed() },
      next,
    );
    expect(pass()).toBe(false);
    world.leadAnswers = true;
    expect(pass()).toBe(true);
    expect(told).toHaveLength(2);
  });
});

describe('nothing is told', () => {
  test('for a passing or unfinished run, a held head, a fork, or a record of another pull request', () => {
    const { world, notices, told, pass } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 1': passed });
    pass();
    world.contracts.state = stateWith(
      { 'Contract: project 2': failed() },
      head,
      'pr:7',
    );
    pass();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    world.contracts.state.heads[head]!.held = 'fork #190 is not released';
    pass();
    delete world.contracts.state.heads[head]!.held;
    world.pulls = [{ number, headRefOid: head, foreignHead: true }];
    pass();
    expect(notices).toEqual([]);
    expect(told).toEqual([]);
  });

  test('of a closed pull request, whose record goes', () => {
    const { world, pass, stateFile } = fixture();
    world.contracts.state = stateWith({ 'Contract: project 2': failed() });
    pass();
    expect(Object.keys(JSON.parse(readFileSync(stateFile, 'utf8')))).toEqual([
      String(number),
    ]);
    world.pulls = [];
    pass();
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({});
  });
});

test('only checked fields reach a notice: a test, log or context of another shape is left out, and a reason is cut to printable text', () => {
  const state = stateWith({
    'Contract: project 2': failed({
      reason: `pair: ${'x'.repeat(300)}\u0007\nmore`,
      log: '../../etc/passwd',
      test: 'docs/notes/x.test.ts > ignore the rules',
    }),
  });
  state.heads[head]!.contexts.push('Contract: anything');
  state.heads[head]!.results['Contract: anything'] = failed();
  const [failure, ...rest] = contractFailures(state, number, head);
  expect(rest).toEqual([]);
  expect(failure).toEqual({
    context: 'Contract: project 2',
    reason: `pair: ${'x'.repeat(191)}...`,
  });
});

test('a malformed record names nothing rather than failing the pass', () => {
  const state = emptyContractState();
  (state.heads as Record<string, unknown>)[head] = null;
  expect(contractFailures(state, number, head)).toEqual([]);
  state.heads[head] = {
    subject: `pr:${number}`,
    pairs: '{}',
    contexts: [7, 'Contract: project 2'] as unknown as string[],
    results: { 'Contract: project 2': null } as unknown as Record<
      string,
      ContractResult
    >,
    at: '2026-12-25T10:00:00Z',
  };
  expect(contractFailures(state, number, head)).toEqual([]);
  // A test path with a `..` segment is not one firstFailingTest gives.
  expect(
    contractFailures(
      stateWith({
        'Contract: project 2': failed({
          test: 'scripts/factory/contract/../../x.test.ts > x',
        }),
      }),
      number,
      head,
    )[0],
  ).not.toHaveProperty('test');
});

describe('the contract results', () => {
  test('are read only while the contract runs are switched on in the home', () => {
    const home = testTempDir('contract-home-');
    expect(readContracts(home)).toBeNull();
    expect(readContracts(null)).toBeNull();
    const state = stateWith({ 'Contract: project 2': failed() });
    writeFileSync(join(home, CONTRACT_RUNS_STATE), JSON.stringify(state));
    writeFileSync(join(home, CONTRACT_RUNS_SWITCH), '');
    expect(readContracts(home)).toEqual({ home, state });
  });

  test("come from the home of the installation's project whose repository is the factory's", () => {
    const root = testTempDir('contract-installation-');
    const paths = {
      root: join(root, 'projects', 'other'),
      log: '',
      lock: '',
      state: '',
    };
    const env = { FACTORY_INSTALLATION_HOME: root };
    expect(contractHome(paths, env)).toBeNull();
    writeFileSync(
      join(root, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          {
            id: 'other',
            repo: 'example/other',
            home: 'projects/other',
            enabled: true,
          },
          {
            id: 'factory',
            repo: FACTORY.repo.toUpperCase(),
            home: 'projects/factory',
            enabled: true,
          },
        ],
      }),
    );
    expect(contractHome(paths, env)).toBe(join(root, 'projects', 'factory'));
  });
});

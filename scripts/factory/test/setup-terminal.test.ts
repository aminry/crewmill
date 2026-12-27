import { CANCEL_SYMBOL, MultiSelectPrompt } from '@clack/core';
import { parseTyped } from '../setup/engine.ts';
import * as ui from '@clack/prompts';
import { expect, test, vi } from 'vitest';
import { jobLines, realSetupIo } from '../setup/cli.ts';
import { confirm } from '@clack/prompts';

vi.mock('@clack/prompts', () => ({
  password: vi.fn(),
  select: vi.fn(),
  multiselect: vi.fn(),
  text: vi.fn(),
  confirm: vi.fn(({ initialValue }) => initialValue),
}));

test('Enter approves changes and enables builders only at the terminal prompt', async () => {
  const io = realSetupIo(true, true);
  expect(await io.confirm('Make this change?')).toBe(true);
  expect(
    await io.ask({
      kind: 'boolean',
      id: 'taskRunner',
      prompt: 'Enable?',
      suggestion: false,
    }),
  ).toBe('yes');
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining('open task issues'),
      initialValue: true,
    }),
  );
  expect(realSetupIo(false).showDetails).toBeUndefined();
});

const styled = realSetupIo(true, true);
const base = { id: 'other', prompt: 'Choose' };
const prompts = [
  ['confirm', () => styled.confirm('Apply?')],
  ['confirm', () => styled.showDetails!()],
  ['confirm', () => styled.ask({ ...base, id: 'taskRunner', kind: 'boolean' })],
  ['password', () => styled.ask({ ...base, kind: 'text', secret: true })],
  [
    'select',
    () =>
      styled.ask({
        ...base,
        kind: 'choice',
        options: [{ value: 'a', label: 'A' }],
      }),
  ],
  [
    'multiselect',
    () => styled.ask({ ...base, kind: 'list', listChoices: ['a'] }),
  ],
  ['text', () => styled.ask({ ...base, kind: 'text' })],
] as const;

test.each(prompts)('cancellation of %s stops setup (%#)', async (name, run) => {
  vi.mocked(ui[name]).mockResolvedValueOnce(CANCEL_SYMBOL);
  await expect(run()).rejects.toThrow('Setup cancelled');
});

test('secret input is hidden and other switches keep their default', async () => {
  vi.clearAllMocks();
  vi.mocked(ui.password).mockResolvedValueOnce('sample');
  expect(await styled.ask({ ...base, kind: 'text', secret: true })).toBe(
    'sample',
  );
  expect(ui.password).toHaveBeenCalledWith({ message: 'Choose', mask: '' });
  expect(ui.text).not.toHaveBeenCalled();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(
    await styled.ask({ ...base, kind: 'boolean', suggestion: false }),
  ).toBe('no');
  expect(ui.confirm).toHaveBeenCalledWith({
    message: 'Choose',
    initialValue: false,
  });
});

test('typed lists show defaults and account lists require a selection', async () => {
  vi.mocked(ui.text).mockResolvedValueOnce('b, a');
  expect(
    await styled.ask({ ...base, kind: 'list', suggestion: ['a', 'b'] }),
  ).toBe('b, a');
  expect(ui.text).toHaveBeenCalledWith({
    message: 'Choose',
    placeholder: 'a, b',
    defaultValue: 'a, b',
  });
  vi.mocked(ui.multiselect).mockResolvedValueOnce(['b']);
  expect(
    await styled.ask({
      ...base,
      kind: 'list',
      listChoices: ['a', 'b'],
      suggestion: ['a'],
    }),
  ).toBe('b');
  expect(ui.multiselect).toHaveBeenCalledWith(
    expect.objectContaining({ required: true, initialValues: ['a'] }),
  );
  vi.mocked(ui.select).mockResolvedValueOnce('a');
  expect(
    await styled.ask({
      ...base,
      kind: 'choice',
      options: [{ value: 'a', label: 'A' }],
      suggestion: 'a',
    }),
  ).toBe('a');
  expect(ui.select).toHaveBeenCalledWith(
    expect.objectContaining({ initialValue: 'a' }),
  );
});

test('detection releases its timer on success and failure without trapping signals', async () => {
  vi.useFakeTimers();
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const before = signals.map((signal) => process.listeners(signal));
  try {
    expect(
      await styled.detecting!(async () => {
        vi.advanceTimersByTime(150);
        expect(signals.map((signal) => process.listeners(signal))).toEqual(
          before,
        );
        return 42;
      }),
    ).toBe(42);
    expect(vi.getTimerCount()).toBe(0);
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining('Detection complete'),
    );
    await expect(
      styled.detecting!(async () => {
        throw new Error('probe');
      }),
    ).rejects.toThrow('probe');
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining('Detection failed'),
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    write.mockRestore();
    vi.useRealTimers();
  }
});

test('Enter preserves a comma inside a suggested queue check', async () => {
  const question = {
    ...base,
    id: 'queueChecks',
    kind: 'list' as const,
    suggestion: ['Typecheck, lint and tests', 'Build'],
  };
  vi.mocked(ui.text).mockImplementationOnce(
    async ({ defaultValue }) => defaultValue ?? '',
  );
  expect(parseTyped(question, await styled.ask(question))).toEqual(
    question.suggestion,
  );
});

test('the submitted checklist gives each selected job its own line', () => {
  const jobs = ['dashboard', 'cost', 'backup'].map((value) => ({
    value,
    label: value,
  }));
  expect(jobLines(jobs, ['dashboard', 'backup'])).toEqual([
    '  [✓] dashboard',
    '  [✓] backup',
  ]);
  expect(jobLines(jobs, [])).toEqual(['  No optional jobs']);
  expect(jobLines(jobs, ['dashboard'], 1)).toContain('> [ ] cost');
});

test('the jobs prompt distinguishes a choice, opt-out and cancellation', async () => {
  const question = {
    id: 'jobs',
    kind: 'list' as const,
    prompt: 'Optional jobs',
    options: ['dashboard', 'cost'].map((value) => ({ value, label: value })),
    suggestion: ['dashboard', 'cost'],
  };
  const prompt = vi.spyOn(MultiSelectPrompt.prototype, 'prompt');
  try {
    prompt.mockResolvedValueOnce(['cost']);
    expect(await styled.ask(question)).toBe('cost');
    for (const empty of [[], undefined]) {
      prompt.mockResolvedValueOnce(empty);
      const answer = await styled.ask(question);
      expect(answer).toBe('none');
      expect(parseTyped(question, answer)).toEqual(['none']);
    }
    prompt.mockResolvedValueOnce(CANCEL_SYMBOL);
    await expect(styled.ask(question)).rejects.toThrow('Setup cancelled');
  } finally {
    prompt.mockRestore();
  }
});

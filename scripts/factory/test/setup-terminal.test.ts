import { expect, test, vi } from 'vitest';
import { realSetupIo } from '../setup/cli.ts';
import { confirm } from '@clack/prompts';

vi.mock('@clack/prompts', () => ({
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

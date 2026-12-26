import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['inbox'],
  usage: [
    'crewmill inbox [answer <slug> <answer> [<other text>]]  list open owner questions or record a shell answer',
  ],
  async run(rest) {
    const paths = await commandPaths(rest.length > 0);
    const { current } = await import('../state.ts');
    const { ownerInbox } = await import('../inbox.ts');
    const { PRODUCT_REPO } = await import('../project.ts');
    const items = ownerInbox(current(paths), PRODUCT_REPO, new Date());
    if (!rest.length) {
      console.log(JSON.stringify(items, null, 2));
      return 0;
    }
    const [verb, id, answer, other] = rest;
    if (
      verb !== 'answer' ||
      !id ||
      !answer ||
      rest.length > 4 ||
      !items.some(
        (item) => item.id === id && ['decision', 'message'].includes(item.kind),
      )
    ) {
      console.error(
        'Expected inbox answer <open owner slug> <answer> [<other text>]',
      );
      return 2;
    }
    const { run } = await import('../task-main.ts');
    return run(
      [
        'resolve',
        id,
        '--answer',
        answer,
        ...(other === undefined ? [] : ['--text', other]),
      ],
      {
        paths,
        env: process.env,
        out: console.log,
        err: console.error,
        ownerShell: true,
      },
    );
  },
} satisfies Command;

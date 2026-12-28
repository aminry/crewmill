import { leadOrOwner } from '../lead-check.ts';
import { changeHold } from '../full-run-fixes.ts';
import { realRunner } from '../runner.ts';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['main-safety'],
  usage: [
    'crewmill main-safety hold --for <pr>[,<pr>...] --reason "..." | release  the lead or owner: wait for fixes for at most 12 hours',
  ],
  async run(args) {
    const { readRoster } = await import('../product.ts');
    if (!leadOrOwner(process.env, () => readRoster()?.lead))
      throw new Error('Only the lead or owner can change a main safety hold');
    const { PRODUCT } = await import('../project.ts');
    const paths = await commandPaths();
    const [verb, flag, list = '', why, reason = ''] = args;
    const release = verb === 'release' && args.length === 1;
    const named =
      verb === 'hold' &&
      args.length === 5 &&
      flag === '--for' &&
      why === '--reason';
    if (
      !release &&
      (!named || !list.match(/^[1-9]\d*(,[1-9]\d*){0,9}$/u) || !reason.trim())
    )
      throw new Error(this.usage[0]);
    const request = release
      ? undefined
      : { pulls: list.split(',').map(Number), reason: reason.trim() };
    console.log(
      changeHold(paths.root, Date.now(), realRunner, PRODUCT, request),
    );
    return 0;
  },
} satisfies Command;

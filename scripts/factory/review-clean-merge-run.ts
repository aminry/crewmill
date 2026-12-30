// The factory merge job invokes this from the installed app for G6 carry.
import { verifyCleanMerge } from './review-clean-merge.ts';

const args = process.argv.slice(2);
const [repository, approved, head, main, scratch, ...carryPaths] = args;
if (args.length < 5 || !repository || !approved || !head || !main || !scratch) {
  process.exitCode = 2;
} else {
  const problem = verifyCleanMerge(
    repository,
    { approved, head, main, carryPaths },
    { scratch },
  );
  if (problem) {
    process.stdout.write(`${problem}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('clean merge verified\n');
  }
}

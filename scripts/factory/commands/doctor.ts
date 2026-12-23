import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['doctor'],
  usage: [
    "crewmill doctor                   list registered owner passkey fingerprints from origin/main, report unverified owner resolves in events.jsonl, and alert when a public repository it serves has a self-hosted runner or runs outside contributors' workflows unapproved",
  ],
  async run(rest) {
    const diagnostic = rest.length === 0;
    let checkoutOk = true;
    if (diagnostic) {
      const { checkProductCheckout } = await import('../checkout-doctor.ts');
      const { PRODUCT_DIR } = await import('../project-bootstrap.ts');
      const report = checkProductCheckout(PRODUCT_DIR);
      for (const line of report.lines) process.stdout.write(`${line}\n`);
      checkoutOk = report.ok;
    }
    try {
      const { runDoctor } = await import('../doctor.ts');
      const paths = await commandPaths();
      if (rest.length > 0) {
        process.stderr.write('usage: crewmill doctor\n');
        return 2;
      }
      const report = runDoctor({ paths });
      for (const line of report.lines) process.stdout.write(`${line}\n`);
      const { checkRunnerExposure } = await import('../runner-exposure.ts');
      const { FACTORY, PRODUCT } = await import('../project.ts');
      const { realRunner } = await import('../runner.ts');
      const exposure = checkRunnerExposure(realRunner, [
        FACTORY.repo,
        PRODUCT.repo,
      ]);
      for (const line of exposure.lines) process.stdout.write(`${line}\n`);
      return report.ok && checkoutOk && exposure.ok ? 0 : 1;
    } catch (error) {
      if (!diagnostic) throw error;
      process.stderr.write(`${(error as Error).message}\n`);
      return 1;
    }
  },
} satisfies Command;

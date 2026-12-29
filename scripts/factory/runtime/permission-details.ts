// A short-lived client for the synchronous job runner. The caller limits this
// to this project's waiting sessions and bounds the whole batch with a timeout.
import { createPaseoClient } from '@getpaseo/client';

// The scheduled CLI uses the local daemon. A non-default daemon still
// supplies summaries through the CLI when this client cannot match the IDs.
const client = createPaseoClient({ url: 'ws://127.0.0.1:6767/ws' });
try {
  await client.connect();
  await Promise.all(
    process.argv.slice(2).map(async (id) => {
      const agent = client.agents.ref(id);
      try {
        await agent.refresh();
        if (!agent.pendingPermissions) return;
        const requests = agent.pendingPermissions.map(
          ({ id, kind, input, detail }) => ({ id, kind, input, detail }),
        );
        process.stdout.write(JSON.stringify({ agentId: id, requests }) + '\n');
      } catch {
        // Other sessions can still supply their questions.
      }
    }),
  );
} catch {
  process.exitCode = 1;
} finally {
  await client.close();
}

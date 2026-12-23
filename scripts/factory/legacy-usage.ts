// Preserve the historical invalid-command diagnostic and exit code.
// The full command reference comes from the registry.
export function unknownCommand(): number {
  process.stderr.write(
    'usage: crewmill init <owner/repo> | collect [--only a,b] | close-tasks [--write] | landed [--write] | factory-merge [--write] | auto-queue [--write] | refresh-workflows --write | release-freeze off | queue <pr> | requeue <pr> | status | host-offline [--write] | fleet | snapshot | doctor | roster [--write] | seat <action> | config show|apply | memory-check [dir] | cost [tick|week|day <YYYY-MM-DD>] | staging-reset [--dry] | watch [--all] | ack [list|clear|<kind>|hw-battery] | lock -- <command> | reset-end <id> --reason <why> | send <role> <message> | verdict --help | recycle [--dry] | reviews | capacity | sweep [legacy-list | legacy-pass --delete] | workspace-sweep | backup\n',
  );
  return 2;
}

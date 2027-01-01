// factory: commands for the factory and its agents.
//
// BEGIN COMMAND REFERENCE
//   crewmill ack hw-battery host:<name> --until <utc> "<note>" | list | clear hw-battery host:<name>  (acknowledge a standing battery fault, with expiry)
//   crewmill ack <kind> --until <utc> "<note>" | clear <kind>  (acknowledge a kind of the lead's alerts for at most 7 days: its lines are recorded, not sent)
//   crewmill auto-queue [--write]
//   crewmill backup                   once a day, a dated snapshot of the program folder into the factory home's backup/ (backup.ts; backup.off stops it)
//   crewmill capacity                 each provider account's usage limit (limited until when, or free) and the entry each role would start on now (changes nothing)
//   crewmill capacity --collect
//   crewmill capacity --clear <account>  the lead or owner: ignore the account's limit errors seen before now (after switching the account it signs in with)
//   crewmill chat [<role>] [--history <n>]  talk to a role's standalone session (the lead by default): each line is sent, its turns show as they stream
//   crewmill close-tasks [--write]    close the issues of proven tasks (dry by default; the tick passes --write)
//   crewmill collect [--only github,review-tier,actions,queue-runs,deploys,paseo,slots,plan,history,backlog,desk-issues,escapes]
//   crewmill config show|apply       read or update project operating settings
//   crewmill contract-runs [--write] [--lane queue|pulls]  run each other project's contract suite on the factory's merge-queue drafts, pull requests and base branch, and post a pass or fail status per project (runs only with --write and contract-runs.on in the factory home; contract-runs/tick.sh passes --write, which starts a pulls pass apart when one is due and runs the queue lane)
//   crewmill contract local [--project <id>] [--ref <factory ref>] [--project-ref <project SHA>]  run each other enabled project's contract suite, or one, against a factory commit (default: this checkout's HEAD) from fresh clones in the scratch root, printing a line per project with its log; posts nothing, and keeps only the logs
//   crewmill cost rounds <first> <last>        CHANGES rate, verdicts per pull request and new/repeat/miss findings, beside the days before one-round reviews
//   crewmill cost [tick|week|day <YYYY-MM-DD>]  the daily cost report: snapshot, write yesterday's; or print the last 7 days, or one day (dollars, and tokens by billing class)
//   crewmill cost recover <first> <last> [--write]  preview or append missing UTC session-days from transcripts
//   crewmill cost reviews <first UTC day> <last UTC day>
//   crewmill cost escapes [<first UTC day> [<last UTC day>]]
//   crewmill cost tasks [--days N]          per task finished in the last N days (default 7): builder cost, review cost by gate and round, claim to landing; the median and the top tasks
//   crewmill decision-search <words...>  find the ten newest matching desk answers locally (owner or lead)
//   crewmill dependency-notices
//   crewmill doctor --first-app <owner/repo> <passing-sha> <failing-sha>  register the first Review gates App in an owner terminal
//   crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>  verify the existing Review gates App before setup
//   crewmill doctor --auto             the watch job's repair pass: every 10 minutes, with watch.repairs (watchRepairs in config apply) dry it logs the lead-safe repairs it would make to repairs.log in the project home, and on it applies them, logs each one and tells the lead; off does nothing
//   crewmill doctor [--fix] [--dry-run]  preview repairs with --dry-run, confirm each with --fix (owner-only repairs require an owner shell), or run every setup step's detect and verify, changing nothing: GitHub settings, launchd jobs, the product checkout, the registered owner passkey fingerprints from origin/main and the unverified owner resolves in events.jsonl, and an alert when a public repository it serves has a self-hosted runner or runs outside contributors' workflows unapproved
//   crewmill factory-merge [--write]  merge this repository's approved, green pull requests (merges only with --write and factory-merge.on in the factory home; the tick passes --write)
//   crewmill fleet-install [off|dry|on]
//   crewmill fleet-tick
//   crewmill fleet-watchdog [--write]  cancel and re-run Crewmill CI runs stuck queued on the spot fleet (dry by default; --write acts, and the watch tick no longer runs it; fleet-watchdog.off stops writes)
//   crewmill fleet                 the spot fleet's controller, a minute of passes (FACTORY_FLEET=off|dry|on; fleet/install.sh)
//   crewmill fork-link <repo>#<pr> <issue>  (the lead only: link a fork's pull request to an open issue, which its Fixes: issue N line then closes when it lands)
//   crewmill fork-release <repo>#<pr> --head <sha>  (the lead only: release a fork head G6 approved for the contract runs on the installation; a later head needs its own release)
//   crewmill goal "<outcome>" | --from <file>  open one goal issue (label goal) for an outcome and send it to the lead, who plans it in a design pull request; a goal already open for the same outcome is sent again, not opened twice
//   crewmill goal check <owner/repo>#<pr> [--dry-run] | <plan.md>  check a design pull request's crewmill-tasks block at its head and post the Crewmill goal plan status there, with each error's line or the estimated cost from the median finished task; a file is checked locally and nothing is posted
//   crewmill goal approve <goal> [--design <pr>] [--dry-run]  approve the goal's design pull request at its current head, recorded on the goal issue: from the owner's shell it approves; from the lead's session it asks the owner on the dashboard, and records the approval once the owner answers with their passkey
//   crewmill goal file <goal> [--yes]  show the issues the approved design head files, and with --yes file one issue per task under the goal (labels, Depends on lines, a marker per task), so a second run files only what is missing
//   crewmill host-offline [--write]   tell CI placement which hosts have no runner online (writes TRAIN_HOSTS_OFFLINE only with --write and host-offline.on in the factory home)
//   crewmill hosts install <name>   install or upgrade a remote runner and report the manual steps
//   crewmill hosts trust <name> <SHA256:fingerprint>   pin a verified SSH host key
//   crewmill hosts [list] [--json]  the hosts sessions may run on: this installation's own (local) and each remote host installation-settings.json lists, with its turn cap, roles, providers and limits (changes nothing)
//   crewmill inbox [answer <slug> <answer> [<other text>]]  list open owner questions or record a shell answer
//   crewmill init <owner/repo>
//   crewmill installations [list] [--json]
//   crewmill installations register <name> <home> [--dashboard-config <path>]
//   crewmill installations unregister <name>
//   crewmill --installation <name> <command>...
//   crewmill jobs list [--json]  every job the factory can install: its label, installer and arguments, core or optional, and whether it names the product checkout (--json: contract/jobs-list.schema.json, the stable list for a project's contract tests)
//   crewmill land-as-is <repo>#<pr> --head <sha> [--reason <text>]  (the lead only: queue this exact head with its approval's fold-in items deferred)
//   crewmill landed [--write]         process landings from Mergify (dry by default; the tick passes --write)
//   crewmill lock -- <command>        (run a command holding the resets lock: the lead's manual reset)
//   crewmill main-safety hold --for <pr>[,<pr>...] --reason "..." | release  the lead or owner: wait for fixes for at most 12 hours
//   crewmill memory-check [dir]       report memory files that break the role-prefix rule (changes nothing)
//   crewmill models [--project <id>] [--since <YYYY-MM-DD|ISO>] [--until <YYYY-MM-DD|ISO>] [--json]  builder outcomes per model and work type, per project and in total
//   crewmill mover-report [--days <1-8>]  the pull request mover's GitHub requests and actions, and the messages delivered to the lead by kind, over the last days (default 7; mover-report.ts)
//   crewmill nightly                  (the watch job's: dispatch the nightly full run when none has started by 03:05Z; `nightly-dispatch.off` in the factory home stops it)
//   crewmill offboard <id> --join <installation> [--dry-run] [--yes]
//   crewmill offboard --new --name <name> [--dry-run] [--yes]
//   crewmill onboard <owner/repo> (--join <installation> | --new --name <name> [--checkout <path>]) [--id <id>] [--lead <session>] [--dry-run] [--yes] [--check] [--skip <part>...]
//   crewmill ops-notify <lead|platform> "<message>"
//   crewmill pr-check-notices
//   crewmill --project <id> <command>...
//   crewmill project list [--json]
//   crewmill project add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled]
//   crewmill project remove <id>
//   crewmill project order <id>...
//   crewmill project enable <id> | disable <id>
//   crewmill project cap [<id>] <n>|off   the installation's cap (builder and review sessions of all projects) or one project's (its builder sessions); warns when a cap is below a project's maxBuilderSessions (plus its review session limits for the installation's)
//   crewmill project each -- <command>...
//   crewmill queue <pr> [--reason <text>]  (post a standalone Mergify command)
//   crewmill recycle [--dry]          replace a handed-over standing seat; run the builder slots' tasks (FACTORY_RECYCLE=off|dry|on)
//   crewmill refresh-workflows --write
//   crewmill release-builder <session-id> --reason <text> [--accept-loss]  the lead only: release an idle builder on an unreachable host
//   crewmill release-freeze off
//   crewmill requeue <pr> [--reason <text>]  (post a standalone Mergify command)
//   crewmill reset-end <gate>-<recipe> --reason <why>   (the lead only: end an unfinished reset as failed)
//   crewmill retire-review <session-id>  the lead or owner: archive an idle review session of a retired repository
//   crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]   the review tiers over merged pull requests, to check the rules (shadow mode)
//   crewmill review <repo>#<pr> [--as g5|g6] [--head <sha>] [--again <reason>] [--extra-round] [--checklist]  (--extra-round: the lead only, a G5 round past one-review mode's one re-review)
//   crewmill reviews                  the review job's pass: start queued reviews in free slots (recycle/reviews-tick.sh; FACTORY_RECYCLE=on)
//   crewmill roster [--write]         show the private roster and stop intent; --write refreshes the generated table
//   crewmill seat-hours <from> <to> [--seats a,b]  the builder seats' working, idle and gone hours and the landed pull requests between two times (seat-hours.ts)
//   crewmill seat <action>           maintain private seat assignments, intent and migration
//   crewmill send [--interrupt] <role> "<message>"  a message to the live session of a role (rm, g5, g6, lead, backend-a ...): can wake a verified unloaded session for ordinary messages
//   crewmill session-retention        delete this project's archived sessions older than sessions.retentionDays that nothing names, a batch per pass (session-retention.ts; FACTORY_SESSION_RETENTION=off|dry|on, off by default)
//   crewmill setup --paseo-questions [--undo]  preview and confirm the provider commands for unattended sessions in the owner terminal
//   crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json] [--approve <step>=<digest> --owner-words <words> | --owner-passkey <file>]  run the setup steps in order: each detects what is in place, asks what it still needs, previews its exact changes and makes them once confirmed (--yes), then verifies; --dry-run and --plan --json only preview; from the lead session an approval step (GitHub settings, the merge queue, jobs, paid sessions) applies only the plan digest the owner said yes to, which --approve records with --owner-words; Apply on the dashboard setup page passes a passkey yes to the digest of one step with --only <step> --owner-passkey -; a plan that writes a ruleset or a branch protection or stores an Actions or environment secret is passkey-only: from a session --owner-words never applies it, only the owner's passkey yes or their own shell does
//   crewmill slots                    show the live shared heavy slots
//   crewmill snapshot
//   crewmill staging-reset [--dry]    (the launchd resets job; FACTORY_RESETS=off|dry|on)
//   crewmill stats routing [--project <id>]  archived routing outcomes by model and task kind
//   crewmill status                   how things are going, for the owner's desk: claims, pull requests, landings, red items, incidents, capacity, cost (reads local state only, sends nothing)
//   crewmill sweep                    delete unused folders in the scratch root (sweep.ts; FACTORY_SWEEP)
//   crewmill sweep legacy-list        read-only count, size and groups of the old agent folders in /private/tmp
//   crewmill sweep legacy-pass --delete  the one-time deletion of those folders that pass every guard (the owner's OK, 2026-12-06); runs once
//   crewmill verdict <repo>#<pr> --as g5|g6 APPROVE|CHANGES|WITHDRAWN --body-file <file> [--head <sha>]
//   crewmill --version | version     the factory's version from its package.json, and the commit when it runs from a Git checkout or an installation's app
//   crewmill watch --watch-job --notify  (the separate tick that checks the watcher itself)
//   crewmill watch [--all]            (ACTION lines for the Haiku watcher; --all adds the probes and prints OK when clear)
//   crewmill watch [--push] --only <kind,...|routed> [--notify]   (a job's: those kinds, `routed` = every kind in ROUTES, --push adds the staging and main push-run probes; --notify sends the routed ones to their agent, each kind at most once per its interval)
//   crewmill workspace-sweep lock <absolute-path> issue <number> | until <YYYY-MM-DD>   give a registered worktree a lock with an end
//   crewmill workspace-sweep unlock <absolute-path>   release a registered worktree lock (lead or owner)
//   crewmill workspace-sweep          archive finished product Paseo workspaces and remove unused product git worktrees (workspace-sweep.ts; FACTORY_WORKSPACE_SWEEP)
//   crewmill workspace-sweep release <workspace>   with the owner's OK, let the sweep save a finished standalone worktree's uncommitted changes and remove it (workspace-sweep-standalone.ts)
// END COMMAND REFERENCE
import process from 'node:process';
import { commandFor, commandPaths } from './command-registry.ts';
import { unknownCommand } from './legacy-usage.ts';

export async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  const command = verb && (await commandFor(verb));
  if (command && !command.job) return command.run(rest, verb);
  if (command)
    try {
      return await command.run(rest, verb);
    } catch (error) {
      // Right after a host restart the runtime's daemon may not be back yet:
      // the job's next tick tries again, and the watch says so if it stays
      // down. The passes read the runtime before they record their tick.
      const { daemonDownLine, runtimeDaemonDown } =
        await import('./runtime/runtime.ts');
      if (!runtimeDaemonDown(error)) throw error;
      process.stdout.write(
        `${new Date().toISOString()} ${daemonDownLine(error.daemonDown)}\n`,
      );
      return 0;
    }
  // Unrecognised commands used to make the project home before printing usage.
  await commandPaths();
  return unknownCommand();
}

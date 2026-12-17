#!/bin/sh
# Claude Code post-compaction reminder for the factory's enabled seats.
factory_scripts=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd -P) || exit 0
# shellcheck source=scripts/factory/project-env.sh
. "$factory_scripts/project-env.sh"
load_factory_project "$factory_scripts" || exit 0
factory_home=${FACTORY_HOME:-"$HOME/$project_home"}
role=''
if [ -n "${PASEO_AGENT_ID:-}" ] && command -v paseo >/dev/null 2>&1; then
  # The Paseo role distinguishes seats that share FACTORY_AGENT_ROLE.
  role=$(paseo ls -g --json 2>/dev/null | python3 -I -c '
import json, sys
want = sys.argv[1]
for session in json.load(sys.stdin):
    if session.get("id") == want:
        print((session.get("labels") or {}).get("role", ""))
        break
' "$PASEO_AGENT_ID" 2>/dev/null)
fi
role=${role:-${FACTORY_AGENT_ROLE:-}}
case "$role" in
  ''|*[!a-z0-9-]*) exit 0 ;;
esac
grep -qx -- "$role" "$factory_home/autocompact-roles" 2>/dev/null || exit 0
standing_handover=$(node --disable-warning=ExperimentalWarning --experimental-strip-types "$factory_scripts/project-cli.ts" standing-handover "$role") || exit 0
if [ -n "$standing_handover" ]; then
  handover="$factory_home/handover/$standing_handover"
else
  if [ -n "${FACTORY_PROGRAM_DIR:-}" ]; then
    program=$FACTORY_PROGRAM_DIR
  else
    common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0
    program=$(dirname "$common")/$project_program
  fi
  handover="$program/handover/$role.md"
fi
notes=$(CDPATH='' cd -- "$(dirname "$0")/../../../docs/notes" && pwd) || exit 0
date -u +%FT%TZ" $role compacted" >> "$factory_home/autocompact.log" 2>/dev/null
size=''
if grep -q '^## History' "$handover" 2>/dev/null; then
  top=$(sed '/^## History/q' "$handover" 2>/dev/null | wc -c | tr -d ' ')
  read_handover="Read $handover down to its '## History' line."
  [ "${top:-0}" -le 8000 ] || size=" Its top section is ${top} bytes. Trim it to about 2k tokens of current state and move the rest below '## History'."
else
  read_handover="Read the current-state part of $handover and add a '## History' line when you update it."
fi
cat <<MSG
$project_name autocompaction ($role). Re-check live state before acting on the summary.
1. Read the "Factory sessions and handovers" section of $project_rules at the root of your checkout, then $project_areas.
2. $read_handover$size For factory operations, see $notes/README.md.
3. Check git status, current PR heads, review verdicts, the merge queue and any background runs you started.
4. Update the handover and continue. Follow $project_rules for when to write RECYCLE-OK.
MSG

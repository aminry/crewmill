#!/usr/bin/env bash
# The example project's release command. It has nothing to release; it only
# takes the same two verbs as a real one, so the factory's release wrapper has
# something to run.
set -euo pipefail
case "${1:-}" in
  plan | deploy)
    echo "The example project has nothing to release." >&2
    ;;
  *)
    echo "usage: release.sh plan <sha> --name <n> | deploy <sha> --name <n> --confirm <digest>" >&2
    exit 2
    ;;
esac

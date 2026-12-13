#!/usr/bin/env bash
# Decides what the schema release job applies. The job checks out the tip of the
# default branch when it starts, whatever commit started the run, installs its
# dependencies, then runs this script just before it applies. Prints three lines
# for the job's step output:
#   tip=<sha>             the tip of the default branch now
#   apply=true|false      whether the checked-out commit is that tip
#   superseded=<sha,...>  the tip's recent first-parent ancestors
#
# The migration runner records each listed commit that has no row as superseded,
# so every commit that the previous schema release left behind gets a row,
# including one whose own run the concurrency group replaced. A commit that
# already has a row keeps it.
#
# apply=false means the default branch moved while the job installed: the job holds
# the old tip's code, and the push that moved it started a run of its own, which
# applies the new tip.
#
# Usage: scripts/schema-release-plan.sh [remote] [branch]
set -euo pipefail

remote="${1:-origin}"
branch="${2:-main}"
# A bound on the history, not data: a gap longer than this leaves its oldest
# commits without a row, and a build of one of them fails after its wait.
history_limit=100

git fetch --quiet --no-tags "$remote" "$branch"
tip="$(git rev-parse FETCH_HEAD)"

echo "tip=$tip"
if [ "$tip" = "$(git rev-parse HEAD)" ]; then
  echo "apply=true"
else
  echo "apply=false"
fi
echo "superseded=$(git rev-list --first-parent --max-count="$history_limit" "$tip^" 2>/dev/null | paste -sd, -)"

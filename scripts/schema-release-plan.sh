#!/usr/bin/env bash
# Decides what the schema release job does for one commit. Prints two lines for
# the job's step output:
#   tip=true|false        whether the commit is the tip of the default branch
#   superseded=<sha,...>  the commits that the job records as superseded
#
# At the tip, the list holds the commit's recent first-parent ancestors. The
# migration runner records each one that has no row, so every commit that the
# previous schema release left behind gets a row, including one whose own run
# the concurrency group replaced. A commit that already has a row keeps it.
# Behind the tip, the list holds only the commit itself: it applies nothing.
#
# Usage: scripts/schema-release-plan.sh <commit> [remote] [branch]
set -euo pipefail

commit="${1:?usage: schema-release-plan.sh <commit> [remote] [branch]}"
remote="${2:-origin}"
branch="${3:-main}"
# A bound on the history, not data: a gap longer than this leaves its oldest
# commits without a row, and a build of one of them fails after its wait.
history_limit=100

git fetch --quiet --no-tags "$remote" "$branch"
tip="$(git rev-parse FETCH_HEAD)"

if [ "$tip" = "$commit" ]; then
  echo "tip=true"
  echo "superseded=$(git rev-list --first-parent --max-count="$history_limit" "$commit^" 2>/dev/null | paste -sd, -)"
else
  echo "tip=false"
  echo "superseded=$commit"
fi

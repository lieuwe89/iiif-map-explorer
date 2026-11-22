#!/usr/bin/env bash
# Build en publiceer Mapexplorer als gevalideerde, atomische statische release.
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${VPS_HOST:-contabo}"
APP_BASE="/home/lieuwe/apps/mapexplorer"
RELEASE_TOOL="/home/lieuwe/bin/opentracker-static-release"
CANDIDATE_PREPARED=0

cleanup_candidate() {
  if [[ "$CANDIDATE_PREPARED" == "1" ]]; then
    ssh "$HOST" "$RELEASE_TOOL discard '$APP_BASE' '$RELEASE'" >/dev/null 2>&1 || true
  fi
}

if [[ "${1:-}" == "--terug" ]]; then
  ssh "$HOST" "$RELEASE_TOOL rollback '$APP_BASE'"
  exit 0
fi

cd "$PROJECT_ROOT"
RELEASE="$(date -u +%Y%m%dT%H%M%SZ)"

echo "== Mapexplorer bouwen =="
npm run build --workspace=@ime/explorer

echo "== Release $RELEASE voorbereiden =="
ssh "$HOST" "$RELEASE_TOOL prepare '$APP_BASE' '$RELEASE'"
CANDIDATE_PREPARED=1
trap cleanup_candidate EXIT

echo "== Build uploaden =="
rsync -az --delete "$PROJECT_ROOT/explorer/dist/" "$HOST:$APP_BASE/versies/$RELEASE/"

echo "== Gevalideerd activeren =="
ssh "$HOST" "$RELEASE_TOOL activate '$APP_BASE' '$RELEASE'"
CANDIDATE_PREPARED=0
trap - EXIT
curl -fsS -o /dev/null https://mapexplorer.lieuwejongsma.nl/
echo "== Live: https://mapexplorer.lieuwejongsma.nl =="

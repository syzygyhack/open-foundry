#!/usr/bin/env bash
# Restore a backup made by backup.sh into the Compose stack: ./restore.sh FILE
#
# Loads it into a new database beside the current one, and switches to it only
# when that has worked. The current database is kept under another name.
set -euo pipefail

[ $# -eq 1 ] || { echo "Usage: $0 FILE" >&2; exit 2; }
file=$(realpath -e -- "$1")
cd "$(dirname "$0")"
tail -n 20 -- "$file" | grep -q 'PostgreSQL database dump complete' || { echo "$file is not a complete backup." >&2; exit 1; }

services=$(docker compose ps --services --status running)
others=$(grep -vx postgresql <<<"$services" || true)
db() { docker compose exec -T postgresql sh -euc "$1"; }

finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "Restore failed. The current database is unchanged." >&2
    db 'dropdb -U "$POSTGRES_USER" --if-exists "${POSTGRES_DB}_restoring"' || true
  fi
  # `start`, not `up`: it keeps each container's settings, such as production mode.
  # shellcheck disable=SC2086
  [ -z "$others" ] || docker compose start $others || status=1
  exit "$status"
}
trap finish EXIT
# shellcheck disable=SC2086
[ -z "$others" ] || docker compose stop $others
grep -qx postgresql <<<"$services" || docker compose up -d --wait --no-recreate postgresql

# template0: the database the image creates already contains Apache AGE, and so
# may template1, but the backup brings its own.
db 'dropdb -U "$POSTGRES_USER" --if-exists "${POSTGRES_DB}_restoring"
    createdb -U "$POSTGRES_USER" -T template0 "${POSTGRES_DB}_restoring"'
db 'psql -q -o /dev/null -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" "${POSTGRES_DB}_restoring"' < "$file"
db 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "${POSTGRES_DB}_restoring"' < repair-graph-after-restore.sql

kept="replaced_$(date -u +%Y%m%d%H%M%S)"
db "psql -q -v ON_ERROR_STOP=1 --single-transaction -U \"\$POSTGRES_USER\" -d postgres \
  -c \"ALTER DATABASE \\\"\$POSTGRES_DB\\\" RENAME TO \\\"\${POSTGRES_DB}_$kept\\\"\" \
  -c \"ALTER DATABASE \\\"\${POSTGRES_DB}_restoring\\\" RENAME TO \\\"\$POSTGRES_DB\\\"\""
echo "Restored. The previous database is kept with the suffix _$kept; drop it once you have checked the result."

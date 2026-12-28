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
# The OpenFGA store the gateway uses: as it runs now, or else as configured.
if grep -qx api-gateway <<<"$services"; then
  store=$(docker compose exec -T api-gateway printenv OPENFGA_STORE_ID || true)
else
  store=$(docker compose config --environment | sed -n 's/^OPENFGA_STORE_ID=//p')
fi
saved=$(tail -n 1 -- "$file" | sed -n 's/^-- Open Foundry: OPENFGA_STORE_ID=//p')
if [ -n "$saved" ] && [ "$saved" != "$store" ]; then
  echo "This backup's permissions are in OpenFGA store $saved, but the gateway is set to '${store}'." >&2
  echo "Set OPENFGA_STORE_ID=$saved in .env, recreate the gateway if it is running, and try again." >&2
  exit 1
fi
db() { docker compose exec -T postgresql sh -euc "$1"; }
# Names of their own: PostgreSQL cuts a name at 63 bytes, so one made by adding to
# the database's name could turn out to be the database itself.
now=$(date -u +%Y%m%d%H%M%S)
new="restoring_${now}_$$"
kept="replaced_${now}_$$"
created=

finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "Restore failed. The current database is unchanged." >&2
    [ -z "$created" ] || db "dropdb -U \"\$POSTGRES_USER\" $new" || true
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
db "createdb -U \"\$POSTGRES_USER\" -T template0 $new"
created=yes
db "psql -q -o /dev/null -v ON_ERROR_STOP=1 --single-transaction -U \"\$POSTGRES_USER\" $new" < "$file"
db "psql -q -v ON_ERROR_STOP=1 -U \"\$POSTGRES_USER\" $new" < repair-graph-after-restore.sql

db "psql -q -v ON_ERROR_STOP=1 --single-transaction -U \"\$POSTGRES_USER\" -d postgres \
  -c \"ALTER DATABASE \\\"\$POSTGRES_DB\\\" RENAME TO $kept\" \
  -c \"ALTER DATABASE $new RENAME TO \\\"\$POSTGRES_DB\\\"\""
created=
echo "Restored. The previous database is kept as $kept; drop it once you have checked the result."

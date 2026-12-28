#!/usr/bin/env bash
# Back up the database of the Compose stack: ./backup.sh FILE
#
# Stops every service but PostgreSQL, so that data, permissions and logins are
# from the same moment, and afterwards starts the ones that were running, as they
# were. FILE appears only once the backup is complete.
set -euo pipefail

[ $# -eq 1 ] || { echo "Usage: $0 FILE" >&2; exit 2; }
case $1 in /*) file=$1 ;; *) file=$PWD/$1 ;; esac
cd "$(dirname "$0")"
[ ! -e "$file" ] || { echo "$file already exists." >&2; exit 1; }

services=$(docker compose ps --services --status running)
grep -qx postgresql <<<"$services" || { echo "PostgreSQL is not running." >&2; exit 1; }
others=$(grep -vx postgresql <<<"$services" || true)
# The OpenFGA store the gateway uses. A container keeps the one it was created with,
# also while stopped; without a container, it is the one configured.
gateway=$(docker compose ps -a -q api-gateway)
if [ -n "$gateway" ]; then
  store=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $gateway | sed -n 's/^OPENFGA_STORE_ID=//p' | sort -u)
else
  store=$(docker compose config --environment | sed -n 's/^OPENFGA_STORE_ID=//p')
fi

# Beside FILE, under a name nobody else uses, and readable by its owner only.
partial=$(mktemp -- "$file.XXXXXX")
finish() {
  status=$?
  rm -f -- "$partial"
  # `start`, not `up`: it keeps each container's settings, such as production mode.
  # shellcheck disable=SC2086
  [ -z "$others" ] || docker compose start $others || status=1
  exit "$status"
}
trap finish EXIT
# shellcheck disable=SC2086
[ -z "$others" ] || docker compose stop $others

docker compose exec -T postgresql sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$partial"
tail -n 20 -- "$partial" | grep -q 'PostgreSQL database dump complete' || { echo "The backup is incomplete." >&2; exit 1; }
# restore.sh refuses to run with another OpenFGA store than the one used here.
echo "-- Open Foundry: OPENFGA_STORE_ID=$store" >> "$partial"
mv -n -- "$partial" "$file"
[ ! -e "$partial" ] || { echo "$file already exists." >&2; exit 1; }
echo "Saved $file"

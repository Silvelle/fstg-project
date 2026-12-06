#!/bin/sh
set -eu
case "${1:-}" in
    /*) archive=$1 ;;
    *) echo "Usage: sh scripts/restore-check.sh /absolute/path/to/backup.dump" >&2; exit 2 ;;
esac
test -r "$archive"
cd "$(dirname "$0")/.."
name="fztg_restore_$$"
docker compose exec -T db createdb -U fztg "$name"
trap 'docker compose exec -T db dropdb -U fztg "$name"' EXIT
docker compose exec -T db pg_restore -U fztg --exit-on-error -d "$name" < "$archive"
docker compose exec -T db psql -U fztg -d "$name" -v ON_ERROR_STOP=1 -c \
    "SELECT (SELECT count(*) FROM transport_requests WHERE status='closed') AS closed_requests,
            (SELECT count(*) FROM documents) AS attachments,
            (SELECT count(*) FROM request_history) AS history_entries;"

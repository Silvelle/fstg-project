#!/bin/sh
set -eu
case "${1:-}" in
    /*) target=$1 ;;
    *) echo "Usage: sh scripts/backup.sh /absolute/path/to/backup-directory" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."
umask 077
mkdir -p "$target"
temporary=$(mktemp "$target/.fztg-XXXXXX")
trap 'rm -f -- "$temporary"' EXIT

# Exclude browser sessions while keeping user records and all logistics data.
docker compose exec -T db pg_dump -U fztg -d as_fztg --format=custom \
    --exclude-table-data=auth.sessions > "$temporary"
docker compose exec -T db pg_restore --list < "$temporary" > /dev/null
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="$target/as_fztg-$timestamp.dump"
# Do not overwrite another backup if two runs happen in the same second.
ln "$temporary" "$archive"
printf '%s\n' "$archive"

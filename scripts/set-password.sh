#!/bin/sh
# Usage: sh scripts/set-password.sh LOGIN
# Asks for the password without echo (twice), or reads it from a pipe.
set -eu
cd "$(dirname "$0")/.."
[ $# -eq 1 ] || { echo "usage: sh scripts/set-password.sh LOGIN" >&2; exit 2; }

if [ -t 0 ]; then
    trap 'stty echo' EXIT INT TERM
    printf 'Пароль для %s (12–72 байта): ' "$1" >&2
    stty -echo; read -r password; stty echo; printf '\n' >&2
    printf 'Повторите пароль: ' >&2
    stty -echo; read -r again; stty echo; printf '\n' >&2
    [ "$password" = "$again" ] || { echo "Пароли не совпадают." >&2; exit 1; }
    printf '%s\n' "$password" | docker compose exec -T backend fztg-server set-password "$1"
else
    docker compose exec -T backend fztg-server set-password "$1"
fi

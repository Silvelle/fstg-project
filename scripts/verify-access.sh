#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME="fztg-access-check-$$"
export FZTG_PORT="${FZTG_ACCESS_TEST_PORT:-18082}"
export FZTG_ORIGIN="http://localhost:$FZTG_PORT"
export FZTG_INSECURE_COOKIE=1
trap 'docker compose down -v' EXIT
docker compose up --build --wait
python3 scripts/verify_access.py

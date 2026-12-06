#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME="fztg-workflow-check-$$"
export FZTG_PORT="${FZTG_WORKFLOW_TEST_PORT:-18083}"
export FZTG_ORIGIN="http://localhost:$FZTG_PORT"
export FZTG_INSECURE_COOKIE=1
export FZTG_DB_PASSWORD=local-dev-only
export FZTG_SMTP_ADDRESS=
export PYTHONDONTWRITEBYTECODE=1
trap 'docker compose down -v' EXIT
docker compose up --build --wait
python3 scripts/verify_workflow.py || { docker compose logs --tail=35 backend db; exit 1; }

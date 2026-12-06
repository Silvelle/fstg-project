#!/bin/sh
set -eu
# The original checks assume fresh IDs and dates. Never run against working data.
export COMPOSE_PROJECT_NAME="fztg-check-$$"
trap 'docker compose down -v --remove-orphans' EXIT
docker compose run --build --rm verify

#!/usr/bin/env bash
# Run only in a clean build copy. Leave named stacks and operator env files alone.
set -euo pipefail
cd "$(dirname "$0")/../.."
export COMPOSE_PROJECT_NAME="tqci$(openssl rand -hex 8)"
export TONGQI_DB_PASSWORD="$(openssl rand -hex 24)"
export TONGQI_ROOT_PASSWORD="$(openssl rand -hex 24)"
export TONGQI_HOOK_KEY="$(openssl rand -hex 32)"
export TONGQI_WEB_PORT=0 TONGQI_PORT=0 TONGQI_REGISTRATION=open
unset TONGQI_EVIDENCE
stack() { docker compose --env-file /dev/null -f compose.yaml -p "$COMPOSE_PROJECT_NAME" "$@"; }
trap 'stack down --volumes --rmi local' EXIT
stack up --build --wait --wait-timeout 740
export TONGQI_TEST_ORIGIN="http://$(stack port web 3000)"
npm run test:live
if [[ -n "${CHROMIUM_PATH:-}" ]]; then
  node apps/web/tests/live.mjs
fi

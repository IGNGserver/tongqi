#!/usr/bin/env bash
# Run only in a clean build copy. Leave named stacks and operator env files alone.
set +x
set -euo pipefail
cd "$(dirname "$0")/../.."
export COMPOSE_PROJECT_NAME="tqci$(openssl rand -hex 8)"
export TONGQI_DB_PASSWORD="$(openssl rand -hex 24)"
export TONGQI_ROOT_PASSWORD="$(openssl rand -hex 24)"
export TONGQI_HOOK_KEY="$(openssl rand -hex 32)"
export TONGQI_WEB_PORT=0 TONGQI_PORT=0 TONGQI_REGISTRATION=open
unset DATABASE_URL MYSQL_SOCKET MYSQL_CA MYSQL_CA_FILE MYSQL_SERVER_PUBLIC_KEY MYSQL_SERVER_PUBLIC_KEY_FILE
unset TONGQI_LOGIN_DAYS TONGQI_ACTIVITY_DAYS
unset TONGQI_EVIDENCE TONGQI_SETUP_TOKEN TONGQI_SETUP_KEY TONGQI_GH_CONFIG TONGQI_GH_CONFIG_FILE
stack() { docker compose --env-file /dev/null -f compose.yaml -p "$COMPOSE_PROJECT_NAME" "$@"; }
trap 'stack down --volumes --rmi local' EXIT
stack up --build --wait --wait-timeout 740
export TONGQI_TEST_ORIGIN="http://$(stack port web 3000)"
npm run test:live
if [[ -n "${CHROMIUM_PATH:-}" ]]; then
  node apps/web/tests/install.mjs "$(stack images -q web)"
  node apps/web/tests/live.mjs
fi

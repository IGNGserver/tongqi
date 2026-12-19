#!/usr/bin/env bash
# Package-only smoke check; no build context, no existing project/volumes.
set +x
set -euo pipefail
unset TONGQI_SETUP_TOKEN TONGQI_SETUP_KEY TONGQI_HOOK_KEY TONGQI_DB_PASSWORD TONGQI_ROOT_PASSWORD DATABASE_URL MYSQL_CA_FILE
setup_check="$(cd "$(dirname "$0")" && pwd)/smoke-setup.py"
out=$(cd "$1" && pwd)
tag=$2
archive="tongqi-compose-$tag.zip"
base=$(mktemp -d)
project="tqrelease$(openssl rand -hex 8)"
finish() {
  local status=$?
  trap - EXIT
  if [[ -f "$base/tongqi-compose-$tag/compose.yaml" && -f "$base/tongqi-compose-$tag/.env" ]]; then
    if [[ $status != 0 ]]; then
      docker compose -f compose.yaml -p "$project" ps --all || true
    fi
    docker compose -f compose.yaml -p "$project" down --volumes --remove-orphans || true
  fi
  rm -rf -- "$base"
  exit "$status"
}
trap finish EXIT
(cd "$out" && sha256sum --strict -c SHA256SUMS.txt)
unzip -q "$out/$archive" -d "$base"
cd "$base/tongqi-compose-$tag"
test "$(cat VERSION)" = "$tag"
sh ./init-env.sh
export TONGQI_PORT=0 TONGQI_WEB_PORT=0
docker compose -f compose.yaml -p "$project" config --quiet
docker compose -f compose.yaml -p "$project" pull
docker compose -f compose.yaml -p "$project" up --no-build --wait --wait-timeout 420
web=$(docker compose -f compose.yaml -p "$project" port web 3000)
api=$(docker compose -f compose.yaml -p "$project" port server 8787)
curl -fsS --max-time 15 "http://$api/health" >/dev/null
curl -fsS --max-time 15 "http://$web/api/web-health" >/dev/null
curl -fsS --max-time 15 "http://$web/health" >/dev/null
curl -fsS --max-time 15 "http://$web/" >/dev/null
python3 "$setup_check" "$web" .env docker compose -f compose.yaml -p "$project"
printf 'Compose bundle %s: MySQL, API and Web healthy.\n' "$tag"

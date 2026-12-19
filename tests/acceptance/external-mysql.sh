#!/usr/bin/env bash
# Isolated real Docker Compose/MySQL acceptance for external and built-in MySQL.
# Only creates and removes resources owned by this run (unique names).
set +x
set -euo pipefail
unset TONGQI_SETUP_KEY TONGQI_SETUP_TOKEN TONGQI_GH_CONFIG TONGQI_GH_CONFIG_FILE TONGQI_HOOK_KEY
unset TONGQI_ROOT_PASSWORD TONGQI_DB_PASSWORD TONGQI_LOGIN_DAYS TONGQI_ACTIVITY_DAYS TONGQI_WEB_PORT TONGQI_PORT
unset DATABASE_URL MYSQL_CA MYSQL_CA_FILE MYSQL_SERVER_PUBLIC_KEY MYSQL_SERVER_PUBLIC_KEY_FILE MYSQL_SOCKET
cd "$(dirname "$0")/../.."

MYSQL_IMAGE="${TONGQI_TEST_MYSQL_IMAGE:-mysql:8.4.7}"
run_id="$(openssl rand -hex 6)"
network_name="tqextnet-${run_id}"
mysql_container="tqextmysql-${run_id}"
ext_project="tqext-${run_id}"
builtin_project="tqbuiltin-${run_id}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/tongqi-external.XXXXXXXX")"
umask 077
chmod 700 "$tmp"

network_created=0
mysql_created=0
ext_started=0
builtin_started=0

ext_compose() {
  docker compose --env-file "$tmp/external.env" \
    -f compose.external.yaml -f "$tmp/external-network.yaml" -f "$tmp/github.yaml" -p "$ext_project" "$@"
}

builtin_compose() {
  docker compose --env-file "$tmp/builtin.env" -f compose.yaml -f "$tmp/github.yaml" -p "$builtin_project" "$@"
}

assert_logs_clean() {
  local logs="$1"
  shift
  local secret
  for secret in "$@"; do
    if [[ -n "$secret" && "$logs" == *"$secret"* ]]; then
      echo "Credential leaked into container logs" >&2
      return 1
    fi
  done
}

cleanup() {
  local status=$?
  set +e
  if [[ "$ext_started" == 1 ]]; then
    ext_compose down --remove-orphans --rmi local --timeout 20 >/dev/null 2>&1
  fi
  if [[ "$builtin_started" == 1 ]]; then
    builtin_compose down --volumes --remove-orphans --rmi local --timeout 20 >/dev/null 2>&1
  fi
  if [[ "$mysql_created" == 1 ]]; then
    docker rm -f "$mysql_container" >/dev/null 2>&1
  fi
  if [[ "$network_created" == 1 ]]; then
    docker network rm "$network_name" >/dev/null 2>&1
  fi
  rm -rf -- "$tmp"
  exit "$status"
}
trap cleanup EXIT

command -v docker >/dev/null
command -v openssl >/dev/null
command -v node >/dev/null
docker compose version >/dev/null 2>&1 || {
  echo "Docker Compose v2 is required" >&2
  exit 1
}

shopt -s nullglob
migrations=(packages/database/migrations/*.sql)
shopt -u nullglob
expected_migrations=${#migrations[@]}
if (( expected_migrations < 1 )); then
  echo "No database migrations found" >&2
  exit 1
fi

# Attach only the test double to the disposable server, never to health
# checks or to the production image. No real credentials or GitHub calls.
cp tests/acceptance/mock-github.mjs "$tmp/mock-github.mjs"
chmod 644 "$tmp/mock-github.mjs"
cat > "$tmp/github.yaml" <<EOF
services:
  server:
    command: ["node", "--import", "/run/mock-github.mjs", "apps/server/main.ts"]
    environment:
      TONGQI_TEST_STACK: "\${COMPOSE_PROJECT_NAME}"
    volumes:
      - '${tmp}/mock-github.mjs:/run/mock-github.mjs:ro'
EOF

# --- Isolated external MySQL on a unique network (never part of a Compose project). ---
root_pw="$(openssl rand -hex 24)"
app_pw="$(openssl rand -hex 24)"
hook_key="$(openssl rand -hex 32)"
setup_token="$(openssl rand -hex 32)"
setup_key="$(openssl rand -hex 32)"

docker network create "$network_name" >/dev/null
network_created=1
printf 'MYSQL_ROOT_PASSWORD=%s\n' "$root_pw" > "$tmp/mysql.env"
mysql_created=1
docker run -d --name "$mysql_container" --network "$network_name" \
  --tmpfs /var/lib/mysql:rw,size=768m --env-file "$tmp/mysql.env" \
  "$MYSQL_IMAGE" >/dev/null

admin_sql() {
  MYSQL_PWD="$root_pw" docker exec -i -e MYSQL_PWD "$mysql_container" \
    mysql --protocol=socket -uroot -N -e "$1"
}

ready=0
for _ in $(seq 1 120); do
  if docker logs "$mysql_container" 2>&1 | grep -Eq 'ready for connections.*port: 3306' &&
    admin_sql "SELECT 1" >/dev/null 2>&1; then
    ready=1
    break
  fi
  running="$(docker inspect -f '{{.State.Running}}' "$mysql_container" 2>/dev/null || echo false)"
  if [[ "$running" != "true" ]]; then
    echo "External test MySQL exited before becoming ready" >&2
    exit 1
  fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  echo "External test MySQL readiness timeout" >&2
  exit 1
fi

printf '%s\n' \
  'CREATE DATABASE `tongqi` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;' \
  "CREATE USER 'tongqi'@'%' IDENTIFIED BY '${app_pw}';" \
  "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON \`tongqi\`.* TO 'tongqi'@'%';" |
  MYSQL_PWD="$root_pw" docker exec -i -e MYSQL_PWD "$mysql_container" mysql --protocol=socket -uroot
tables_before="$(admin_sql "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='tongqi'")"
if [[ "$tables_before" != "0" ]]; then
  echo "External test database must start empty" >&2
  exit 1
fi
docker exec "$mysql_container" cat /var/lib/mysql/public_key.pem > "$tmp/mysql-public-key.pem"
openssl pkey -pubin -in "$tmp/mysql-public-key.pem" -noout
chmod 644 "$tmp/mysql-public-key.pem"
printf '%s\n' \
  "DATABASE_URL=mysql://tongqi:${app_pw}@${mysql_container}:3306/tongqi" \
  "MYSQL_CA=" \
  "MYSQL_CA_FILE=" \
  "MYSQL_SERVER_PUBLIC_KEY=" \
  "MYSQL_SERVER_PUBLIC_KEY_FILE=/run/secrets/mysql-server-public-key.pem" \
  "TONGQI_HOOK_KEY=${hook_key}" \
  "TONGQI_SETUP_KEY=${setup_key}" \
  "TONGQI_SETUP_TOKEN=${setup_token}" \
  "TONGQI_LOGIN_DAYS=7" \
  "TONGQI_ACTIVITY_DAYS=0" \
  "TONGQI_WEB_PORT=0" \
  "TONGQI_PORT=0" > "$tmp/external.env"
cat > "$tmp/external-network.yaml" <<EOF
services:
  server:
    networks:
      - default
    volumes:
      - '${tmp}/mysql-public-key.pem:/run/secrets/mysql-server-public-key.pem:ro'
  web:
    networks:
      - default
networks:
  default:
    name: ${network_name}
    external: true
EOF

ext_started=1
ext_compose up --build --wait --wait-timeout 740
ext_services="$(ext_compose config --services | sort | tr '\n' ' ')"
if [[ "$ext_services" != "server web " ]]; then
  echo "External stack must contain only server and web (got: $ext_services)" >&2
  exit 1
fi
ext_server_id="$(ext_compose ps -q server)"
if [[ -z "$ext_server_id" ]]; then
  echo "External server container is missing" >&2
  exit 1
fi
docker exec "$ext_server_id" node -e '
  const env = process.env;
  if (["MYSQL_SOCKET", "TONGQI_DB_PASSWORD", "TONGQI_ROOT_PASSWORD"].some(k => k in env) ||
      !env.DATABASE_URL?.startsWith("mysql://tongqi:")) {
    throw Error("External server must receive only external MySQL settings");
  }
'
ext_origin="http://$(ext_compose port web 3000)"
TONGQI_SETUP_TOKEN="$setup_token" node tests/acceptance/external-mysql.mjs write "$ext_origin" "$tmp/ext-state.json"
migration_count="$(admin_sql "SELECT COUNT(*) FROM tongqi.migrations")"
if [[ "$migration_count" != "$expected_migrations" ]]; then
  echo "Unexpected external migration count: $migration_count" >&2
  exit 1
fi
ext_logs="$(ext_compose logs --no-color server web 2>&1)"
assert_logs_clean "$ext_logs" "$app_pw" "$root_pw" "$hook_key" "$setup_token" "$setup_key" "PRIVATE KEY"

# Restart only the Tongqi stack; the external MySQL container stays up.
ext_compose down --remove-orphans --timeout 20
if [[ "$(docker inspect -f '{{.State.Running}}' "$mysql_container")" != "true" ]]; then
  echo "External MySQL must keep running across Tongqi restart" >&2
  exit 1
fi
grep -v '^TONGQI_SETUP_TOKEN=' "$tmp/external.env" > "$tmp/restart.env"
mv "$tmp/restart.env" "$tmp/external.env"
ext_compose up --wait --no-build --wait-timeout 740
ext_origin="http://$(ext_compose port web 3000)"
node tests/acceptance/external-mysql.mjs verify "$ext_origin" "$tmp/ext-state.json"
migration_count="$(admin_sql "SELECT COUNT(*) FROM tongqi.migrations")"
if [[ "$migration_count" != "$expected_migrations" ]]; then
  echo "External migrations repeated or missing after restart: $migration_count" >&2
  exit 1
fi
ext_logs="$(ext_compose logs --no-color server web 2>&1)"
assert_logs_clean "$ext_logs" "$app_pw" "$root_pw" "$hook_key" "$setup_token" "$setup_key" "PRIVATE KEY"
echo "external MySQL stack passed"

# Remove only this script's external stack/database/network before checking built-in path.
ext_compose down --remove-orphans --rmi local --timeout 20
ext_started=0
docker rm -f "$mysql_container" >/dev/null
mysql_created=0
docker network rm "$network_name" >/dev/null
network_created=0

# --- Built-in default MySQL path must still work unchanged. ---
builtin_db_pw="$(openssl rand -hex 24)"
builtin_root_pw="$(openssl rand -hex 24)"
builtin_hook_key="$(openssl rand -hex 32)"
setup_token="$(openssl rand -hex 32)"
setup_key="$(openssl rand -hex 32)"
printf '%s\n' \
  "TONGQI_DB_PASSWORD=${builtin_db_pw}" \
  "TONGQI_ROOT_PASSWORD=${builtin_root_pw}" \
  "TONGQI_HOOK_KEY=${builtin_hook_key}" \
  "TONGQI_SETUP_KEY=${setup_key}" \
  "TONGQI_SETUP_TOKEN=${setup_token}" \
  "TONGQI_WEB_PORT=0" \
  "TONGQI_PORT=0" > "$tmp/builtin.env"
builtin_started=1
builtin_compose up --build --wait --wait-timeout 740
builtin_services="$(builtin_compose config --services | sort | tr '\n' ' ')"
if [[ "$builtin_services" != "db server web " ]]; then
  echo "Built-in stack must contain db, server and web (got: $builtin_services)" >&2
  exit 1
fi
builtin_server_id="$(builtin_compose ps -q server)"
docker exec "$builtin_server_id" node -e '
  if (process.env.MYSQL_SOCKET !== "/var/run/mysqld/mysqld.sock")
    throw Error("Built-in server must keep using the shared socket");
'
builtin_origin="http://$(builtin_compose port web 3000)"
TONGQI_SETUP_TOKEN="$setup_token" node tests/acceptance/external-mysql.mjs write "$builtin_origin" "$tmp/builtin-state.json"
builtin_logs="$(builtin_compose logs --no-color server web 2>&1)"
assert_logs_clean "$builtin_logs" "$builtin_db_pw" "$builtin_root_pw" "$builtin_hook_key" "$setup_token" "$setup_key" "PRIVATE KEY"
builtin_compose stop --timeout 20
grep -v '^TONGQI_SETUP_TOKEN=' "$tmp/builtin.env" > "$tmp/restart.env"
mv "$tmp/restart.env" "$tmp/builtin.env"
builtin_compose up --wait --no-build --wait-timeout 740
builtin_origin="http://$(builtin_compose port web 3000)"
node tests/acceptance/external-mysql.mjs verify "$builtin_origin" "$tmp/builtin-state.json"
builtin_logs="$(builtin_compose logs --no-color server web 2>&1)"
assert_logs_clean "$builtin_logs" "$builtin_db_pw" "$builtin_root_pw" "$builtin_hook_key" "$setup_token" "$setup_key" "PRIVATE KEY"
echo "built-in MySQL stack passed"

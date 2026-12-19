#!/usr/bin/env bash
# Package-only external-MySQL smoke check. MySQL is not a Compose service here.
set +x
set -euo pipefail
unset TONGQI_SETUP_TOKEN TONGQI_SETUP_KEY TONGQI_HOOK_KEY TONGQI_DB_PASSWORD TONGQI_ROOT_PASSWORD DATABASE_URL MYSQL_CA_FILE
unset TONGQI_PORT TONGQI_WEB_PORT
setup_check="$(cd "$(dirname "$0")" && pwd)/smoke-setup.py"
out=$(cd "$1" && pwd)
tag=$2
archive="tongqi-compose-$tag.zip"
base=$(mktemp -d)
env_file="$base/tongqi-compose-$tag/.env.external"
project="tqext$(openssl rand -hex 8)"
net="$project-network"
db="$project-db"
host="mysql.fixture"
fixture_created=false
network_created=false
mysql_image=""
finish() {
  local status=$?
  trap - EXIT
  if [[ -f "$base/tongqi-compose-$tag/compose.external.yaml" && -f "$env_file" ]]; then
    cd "$base/tongqi-compose-$tag"
    if [[ $status != 0 ]]; then
      docker compose --env-file "$env_file" -p "$project" -f compose.external.yaml -f "$base/network.yaml" ps --all || true
    fi
    docker compose --env-file "$env_file" -p "$project" -f compose.external.yaml -f "$base/network.yaml" down --remove-orphans || true
  fi
  if "$fixture_created"; then docker rm -f -v "$db" >/dev/null || true; fi
  if "$network_created"; then docker network rm "$net" >/dev/null || true; fi
  rm -rf -- "$base"
  exit "$status"
}
trap finish EXIT
(cd "$out" && sha256sum --strict -c SHA256SUMS.txt)
unzip -q "$out/$archive" -d "$base"
cd "$base/tongqi-compose-$tag"
mysql_image=$(jq -er .images.db release.json)

# The disposable certs and passwords stay in a private scratch directory.
umask 077
mkdir "$base/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj '/CN=Tongqi fixture CA' -keyout "$base/tls/ca.key" -out "$base/tls/ca.crt" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$host" \
  -keyout "$base/tls/server.key" -out "$base/tls/server.csr" >/dev/null 2>&1
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$host" > "$base/tls/ext.cnf"
openssl x509 -req -days 1 -in "$base/tls/server.csr" \
  -CA "$base/tls/ca.crt" -CAkey "$base/tls/ca.key" -CAcreateserial \
  -out "$base/tls/server.crt" -extfile "$base/tls/ext.cnf" >/dev/null 2>&1
# Individual bind-mounts are readable by the service UID, not other host users.
chmod 644 "$base/tls/ca.crt" "$base/tls/server.key" "$base/tls/server.crt"
pass=$(openssl rand -hex 24)
printf 'MYSQL_DATABASE=tongqi\nMYSQL_USER=tongqi\nMYSQL_PASSWORD=%s\nMYSQL_ROOT_PASSWORD=%s\n' \
  "$pass" "$(openssl rand -hex 24)" > "$base/db.env"
cat > "$base/network.yaml" <<EOF
networks:
  default:
    name: $net
    external: true
EOF
sh ./init-env.sh external
printf 'DATABASE_URL=mysql://tongqi:%s@%s:3306/tongqi\nMYSQL_CA_FILE=%s\nTONGQI_PORT=0\nTONGQI_WEB_PORT=0\n' \
  "$pass" "$host" "$base/tls/ca.crt" >> .env.external

docker network create "$net" >/dev/null
network_created=true
docker run -d --name "$db" --network "$net" --network-alias "$host" \
  --env-file "$base/db.env" --health-cmd 'mysqladmin -h127.0.0.1 ping --silent' \
  --health-interval=2s --health-timeout=5s --health-retries=90 \
  --mount "type=bind,src=$base/tls/ca.crt,dst=/etc/tq-ca.crt,readonly" \
  --mount "type=bind,src=$base/tls/server.key,dst=/etc/tq-server.key,readonly" \
  --mount "type=bind,src=$base/tls/server.crt,dst=/etc/tq-server.crt,readonly" \
  "$mysql_image" --require_secure_transport=ON --ssl-ca=/etc/tq-ca.crt \
  --ssl-key=/etc/tq-server.key --ssl-cert=/etc/tq-server.crt >/dev/null
fixture_created=true
for ((i=0; i<90; i++)); do
  [[ "$(docker inspect -f '{{.State.Health.Status}}' "$db")" == healthy ]] && break
  sleep 2
done
[[ "$(docker inspect -f '{{.State.Health.Status}}' "$db")" == healthy ]]

c=(docker compose --env-file "$env_file" -p "$project" -f compose.external.yaml -f "$base/network.yaml")
[[ "$("${c[@]}" config --services | sort | tr '\n' ' ')" == 'server web ' ]]
"${c[@]}" pull
"${c[@]}" up --no-build --wait --wait-timeout 420
api=$("${c[@]}" port server 8787)
web=$("${c[@]}" port web 3000)
curl -fsS --max-time 15 "http://$api/health" >/dev/null
curl -fsS --max-time 15 "http://$web/health" >/dev/null
curl -fsS --max-time 15 "http://$web/" >/dev/null
python3 "$setup_check" "$web" "$env_file" "${c[@]}"
docker exec "$db" sh -ec 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -u "$MYSQL_USER" -D "$MYSQL_DATABASE" -Nse "SELECT COUNT(*) FROM migrations"' |
  grep -Eq '^[1-9][0-9]*$'
printf 'Compose bundle %s: externally hosted TLS MySQL, API and Web healthy.\n' "$tag"

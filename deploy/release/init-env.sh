#!/bin/sh
# Run in the release directory. Never print or replace credentials.
set +x
set -eu
[ "$#" -le 1 ] || { echo 'Usage: init-env.sh [embedded|external]' >&2; exit 2; }
case "${1:-embedded}" in
    embedded) target=.env ;;
    external) target=.env.external ;;
    *) echo 'Usage: init-env.sh [embedded|external]' >&2; exit 2 ;;
esac
[ ! -e "$target" ] && [ ! -L "$target" ] || {
    printf 'Existing %s retained.\n' "$target" >&2
    exit 0
}
command -v openssl >/dev/null || { echo 'OpenSSL is required' >&2; exit 1; }
umask 077
file=$(mktemp .env.tongqi.XXXXXX)
trap 'rm -f "$file"' EXIT HUP INT TERM
{
    hook=$(openssl rand -hex 32)
    setup_token=$(openssl rand -hex 32)
    setup_key=$(openssl rand -hex 32)
    if [ "$target" = .env ]; then
        db=$(openssl rand -hex 24)
        root=$(openssl rand -hex 24)
        printf 'TONGQI_DB_PASSWORD=%s\nTONGQI_ROOT_PASSWORD=%s\n' "$db" "$root"
    else
        printf '%s\n' '# DATABASE_URL=mysql://tongqi:URL_ENCODED_PASSWORD@mysql.example.net:3306/tongqi'
        printf '%s\n' '# MYSQL_CA_FILE=/absolute/path/to/your-mysql-ca.pem'
    fi
    printf 'TONGQI_HOOK_KEY=%s\n' "$hook"
    printf 'TONGQI_SETUP_TOKEN=%s\nTONGQI_SETUP_KEY=%s\n' "$setup_token" "$setup_key"
} > "$file"
if ! ln "$file" "$target"; then
    printf 'Could not create %s; existing file was not changed.\n' "$target" >&2
    exit 1
fi
printf 'Created private %s. For first setup, open the HTTPS panel and enter only TONGQI_SETUP_TOKEN. Keep TONGQI_SETUP_KEY on the server.\n' "$target"

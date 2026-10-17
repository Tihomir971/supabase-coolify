#!/usr/bin/env bash
# Restore a Coolify "Backup all databases" dump (pg_dumpall, gzip) into the db volumes of a
# Supabase service rendered by supabase-coolify. Run it on the Coolify server, with the service
# STOPPED in Coolify.
#
#   scripts/restore.sh \
#     --dump pg-dump-all-<...>.gz \
#     --data-volume <service-uuid>_db-data \
#     --config-volume <service-uuid>_db-config \
#     --image supabase/postgres:17.6.1.136 \
#     [--pgsodium-key-file pgsodium_root.key] [--yes]
#
# What it does:
#   1. wipes the data volume and initialises an EMPTY cluster (Supabase init scripts disabled),
#   2. replays the pg_dumpall dump (roles + all databases, with owners and grants),
#   3. runs ANALYZE (a logical restore carries no planner statistics),
#   4. prints row counts for a quick sanity check.
#
# A single-database Coolify backup (pg_dump --no-acl --no-owner) is refused: it drops the grants
# and ownership Supabase depends on (anon/authenticated/service_role, supabase_auth_admin, ...).
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows (e2e test) must not rewrite container paths

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
log() { printf '\033[1m[restore]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[restore] %s\033[0m\n' "$*" >&2; exit 1; }

DUMP="" DATA_VOLUME="" CONFIG_VOLUME="" IMAGE="" KEY_FILE="" YES=0
while [ $# -gt 0 ]; do
	case "$1" in
		--dump) DUMP="$2"; shift 2 ;;
		--data-volume) DATA_VOLUME="$2"; shift 2 ;;
		--config-volume) CONFIG_VOLUME="$2"; shift 2 ;;
		--image) IMAGE="$2"; shift 2 ;;
		--pgsodium-key-file) KEY_FILE="$2"; shift 2 ;;
		--yes) YES=1; shift ;;
		*) usage ;;
	esac
done
[ -n "$DUMP" ] && [ -n "$DATA_VOLUME" ] && [ -n "$CONFIG_VOLUME" ] && [ -n "$IMAGE" ] || usage
[ -f "$DUMP" ] || die "dump not found: $DUMP"

# --- validate the dump ------------------------------------------------------------------------
read_dump() { if gzip -t "$DUMP" 2>/dev/null; then gzip -dc "$DUMP"; else cat "$DUMP"; fi; }
# (captured first: with pipefail an early-exiting reader would fail the whole pipeline)
HEAD=$(read_dump | head -c 4096 | tr -d '\0' || true)
if [ "${HEAD:0:5}" = "PGDMP" ]; then
	die "this is a pg_dump custom-format file (Coolify single-database backup, --no-acl --no-owner).
It cannot restore a Supabase instance. Enable 'Backup all databases' on the db backup in Coolify."
fi
grep -q 'PostgreSQL database cluster dump' <<<"$HEAD" ||
	die "not a pg_dumpall dump (missing 'PostgreSQL database cluster dump' header)"

KEY=""
if [ -n "$KEY_FILE" ]; then
	KEY=$(tr -d ' \r\n' <"$KEY_FILE")
	[[ "$KEY" =~ ^[0-9a-f]{64}$ ]] || die "pgsodium key must be 64 hex characters"
fi

for volume in "$DATA_VOLUME" "$CONFIG_VOLUME"; do
	docker volume inspect "$volume" >/dev/null 2>&1 || docker volume create "$volume" >/dev/null
	if [ -n "$(docker ps -q --filter "volume=$volume")" ]; then
		die "volume $volume is used by a running container; stop the service in Coolify first"
	fi
done

log "dump:          $DUMP"
log "data volume:   $DATA_VOLUME (will be WIPED)"
log "config volume: $CONFIG_VOLUME"
log "image:         $IMAGE"
if [ "$YES" -ne 1 ]; then
	read -r -p "Type 'restore' to continue: " answer
	[ "$answer" = "restore" ] || die "aborted"
fi

# --- pgsodium / Vault root key ----------------------------------------------------------------
# The volume is populated from the image's /etc/postgresql-custom on first mount.
if [ -n "$KEY" ]; then
	log "writing pgsodium root key into $CONFIG_VOLUME"
	docker run --rm -e KEY="$KEY" -v "$CONFIG_VOLUME:/etc/postgresql-custom" --entrypoint sh "$IMAGE" -c \
		'umask 077; printf %s "$KEY" > /etc/postgresql-custom/pgsodium_root.key && chown postgres:postgres /etc/postgresql-custom/pgsodium_root.key'
elif ! docker run --rm -v "$CONFIG_VOLUME:/etc/postgresql-custom" --entrypoint sh "$IMAGE" -c \
	'test -s /etc/postgresql-custom/pgsodium_root.key'; then
	log "WARNING: no pgsodium root key in $CONFIG_VOLUME and none given (--pgsodium-key-file)."
	log "         A new key will be generated; Vault secrets from the dump will not decrypt."
fi

# --- empty cluster ----------------------------------------------------------------------------
log "wiping $DATA_VOLUME"
docker run --rm -v "$DATA_VOLUME:/var/lib/postgresql/data" --entrypoint sh "$IMAGE" -c \
	'find /var/lib/postgresql/data -mindepth 1 -delete'

NAME="supabase-restore-$(date +%s)"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# - tmpfs over /docker-entrypoint-initdb.d: no Supabase init scripts, the dump recreates
#   everything (roles, schemas, extensions, grants). initdb creates only supabase_admin.
# - trust on the local socket only (listen_addresses=''): the dump resets role passwords to the
#   source instance's hashes, and pg_dumpall reconnects per database with \connect.
log "starting temporary Postgres ($NAME)"
docker run -d --name "$NAME" \
	--tmpfs /docker-entrypoint-initdb.d \
	-e POSTGRES_PASSWORD="restore-$(date +%s%N)" \
	-v "$DATA_VOLUME:/var/lib/postgresql/data" \
	-v "$CONFIG_VOLUME:/etc/postgresql-custom" \
	--entrypoint sh "$IMAGE" -c \
	"printf 'local all all trust\n' > /tmp/pg_hba.conf && exec docker-entrypoint.sh postgres \
		-c config_file=/etc/postgresql/postgresql.conf -c hba_file=/tmp/pg_hba.conf \
		-c listen_addresses=''" >/dev/null

for _ in $(seq 1 120); do
	if docker logs "$NAME" 2>&1 | grep -q 'PostgreSQL init process complete' &&
		docker exec "$NAME" pg_isready -U supabase_admin -q 2>/dev/null; then
		break
	fi
	sleep 1
done
docker exec "$NAME" pg_isready -U supabase_admin -q || {
	docker logs "$NAME" | tail -30
	die "temporary Postgres did not become ready"
}

# --- replay -----------------------------------------------------------------------------------
ERRORS=$(mktemp)
log "replaying dump (this can take a while)"
read_dump | docker exec -i "$NAME" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=0 \
	>/dev/null 2>"$ERRORS" || true

# initdb's own superuser already exists; everything else should apply cleanly.
UNEXPECTED=$(grep 'ERROR' "$ERRORS" | grep -v 'role "supabase_admin" already exists' || true)

log "running ANALYZE on all databases"
docker exec "$NAME" vacuumdb -U supabase_admin --all --analyze-only -q

log "sanity check"
docker exec "$NAME" psql -U supabase_admin -d postgres -X -A -F ' | ' -c "
	select 'databases', string_agg(datname, ', ' order by datname)::text
	  from pg_database where not datistemplate
	union all select 'auth.users', count(*)::text from auth.users
	union all select 'storage.objects', count(*)::text from storage.objects
	union all select 'public tables', count(*)::text from pg_tables where schemaname = 'public'
	union all select 'vault secrets readable',
	  (select count(*) from vault.decrypted_secrets where decrypted_secret is not null)::text
	  || ' / ' || (select count(*) from vault.secrets)::text;"

log "stopping temporary Postgres"
docker stop -t 60 "$NAME" >/dev/null

if [ -n "$UNEXPECTED" ]; then
	printf '\033[33m[restore] %s unexpected error(s) during replay (first 30):\033[0m\n' \
		"$(printf '%s\n' "$UNEXPECTED" | wc -l)"
	printf '%s\n' "$UNEXPECTED" | head -30
	log "full log: $ERRORS"
	exit 2
fi
rm -f "$ERRORS"
log "done. Role passwords now match the SOURCE instance: POSTGRES_PASSWORD (and JWT_SECRET,"
log "ANON_KEY, SERVICE_ROLE_KEY) in Coolify must equal the source values before you start the service."

#!/usr/bin/env bash
# End-to-end test of the rendered Coolify compose, run with plain Docker the way Coolify runs it
# (`up -d --remove-orphans --force-recreate`, Coolify-style .env):
#
#   1. deploy FROM_TAG (default: the release before upstream/), single domain, seed data
#   2. upgrade to upstream/ (the release in this repo) and split the Studio domain, verify
#   3. back up exactly like Coolify "Backup all databases" (pg_dumpall as POSTGRES_USER from the
#      container env), save the pgsodium key
#   4. delete the db volumes, restore with scripts/restore.sh, verify again
#
#   bash test/e2e.sh                       # FROM_TAG=self-hosted/v0.8.2
#   FROM_TAG=self-hosted/v0.8.1 bash test/e2e.sh
#   KEEP=1 bash test/e2e.sh                # leave the stack running afterwards
set -euo pipefail
export MSYS_NO_PATHCONV=1

# pwd -W: Git Bash on Windows; docker.exe needs C:/... once MSYS path conversion is off
ROOT="$(cd "$(dirname "$0")/.." && (pwd -W 2>/dev/null || pwd))"
WORK="$ROOT/test/.work"
PROJECT=sbe2e
PORT="${PORT:-18000}"
FROM_TAG="${FROM_TAG:-self-hosted/v0.8.2}"

step() { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
compose() {
	local file="$1"
	shift
	docker compose -p "$PROJECT" -f "$file" -f "$WORK/local.yml" --env-file "$WORK/.env" "$@"
}
# `up --wait` gives up on the first failed healthcheck; first-boot migrations can be slower than
# a service's retries (Coolify just keeps waiting), so poll until all are healthy instead.
deploy() {
	compose "$1" up -d --remove-orphans --force-recreate
	local deadline=$((SECONDS + 300)) states
	while :; do
		states=$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" \
			--format '{{.Label "com.docker.compose.service"}}={{.State}}/{{if .Status}}{{.Status}}{{end}}')
		if ! grep -vq '(healthy)' <<<"$states"; then
			echo "all services healthy"
			return 0
		fi
		if grep -q '=exited' <<<"$states" || [ $SECONDS -ge $deadline ]; then
			echo "$states"
			return 1
		fi
		sleep 3
	done
}

# restore.sh recreates the db volumes without compose labels, so `down -v` misses them
clean() {
	docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
	docker volume ls -q --filter "name=^${PROJECT}_" | xargs -r docker volume rm >/dev/null
}

cd "$ROOT"
clean
rm -rf "$WORK"
mkdir -p "$WORK"

step "render $FROM_TAG and $(cut -d' ' -f1 upstream/VERSION)"
bun src/fetch-upstream.ts --tag "$FROM_TAG" --dir "$WORK/upstream-from"
bun src/render.ts --upstream "$WORK/upstream-from" --out "$WORK/from.yml"
bun src/render.ts --out "$WORK/to.yml"
bun test/coolify-env.ts "$WORK/.env" "http://localhost:$PORT"
# Local stand-in for Coolify's proxy: publish the gateway port.
printf 'services:\n  api-gw:\n    ports: ["%s:8000"]\n' "$PORT" >"$WORK/local.yml"

step "deploy $FROM_TAG"
deploy "$WORK/from.yml"
bun test/smoke.ts seed "$WORK/.env" "$PROJECT"

# From here on: split domains (API on localhost, Studio only on STUDIO_HOST). Also covers
# switching an existing single-domain deployment to split mode.
echo "STUDIO_HOST=studio.localhost" >>"$WORK/.env"

step "upgrade to $(cut -d' ' -f1 upstream/VERSION) + split Studio domain"
deploy "$WORK/to.yml"
bun test/smoke.ts verify "$WORK/.env" "$PROJECT"

step "backup like Coolify (Backup all databases)"
DB=$(compose "$WORK/to.yml" ps -q db)
DB_ENV=$(docker exec "$DB" env | grep '^POSTGRES_' || true)
PG_USER=$(printf '%s\n' "$DB_ENV" | sed -n 's/^POSTGRES_USER=//p')
PG_PASSWORD=$(printf '%s\n' "$DB_ENV" | sed -n 's/^POSTGRES_PASSWORD=//p')
PG_USER="${PG_USER:-postgres}" # Coolify's fallback
echo "Coolify would dump as: $PG_USER"
[ "$PG_USER" = "supabase_admin" ] || { echo "expected supabase_admin"; exit 1; }
docker exec -e PGPASSWORD="$PG_PASSWORD" "$DB" pg_dumpall --username "$PG_USER" | gzip >"$WORK/pg-dump-all.gz"
docker exec "$DB" cat /etc/postgresql-custom/pgsodium_root.key >"$WORK/pgsodium_root.key"
ls -la "$WORK/pg-dump-all.gz"
DB_IMAGE=$(docker inspect --format '{{.Config.Image}}' "$DB")

step "disaster: drop db volumes"
compose "$WORK/to.yml" down
docker volume rm "${PROJECT}_db-data" "${PROJECT}_db-config"

step "restore"
bash scripts/restore.sh \
	--dump "$WORK/pg-dump-all.gz" \
	--data-volume "${PROJECT}_db-data" \
	--config-volume "${PROJECT}_db-config" \
	--image "$DB_IMAGE" \
	--pgsodium-key-file "$WORK/pgsodium_root.key" \
	--yes

step "start restored stack"
deploy "$WORK/to.yml"
bun test/smoke.ts verify "$WORK/.env" "$PROJECT"

if [ "${KEEP:-0}" != "1" ]; then
	step "cleanup"
	clean
fi
step "e2e passed"

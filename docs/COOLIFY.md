# Coolify: kako radi i zašto je render takav

Ovde su ponašanja Coolify-ja (v4) od kojih zavisi template, sa mestom u izvornom kodu.
Proveravano na `coollabsio/coolify` grani `v4.x`, oktobar 2026. Ako se Coolify promeni, prvo
proveri ovu listu.

| #   | Ponašanje                                                                                                                                                                                                                                              | Izvor                                                               | Posledica za template                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Servis čiji je image na listi `DATABASE_DOCKER_IMAGES` postaje **ServiceDatabase** i dobija **Backups**. `supabase/postgres` je na listi.                                                                                                              | `bootstrap/helpers/constants.php`                                   | `db` servis automatski dobija Coolify backup.                                                                                                                            |
| 2   | Backup job čita `POSTGRES_USER`/`POSTGRES_PASSWORD`/`POSTGRES_DB` iz `docker exec <db> env`. Ako `POSTGRES_USER` nije postavljen, koristi `postgres`.                                                                                                  | `app/Jobs/DatabaseBackupJob.php`                                    | `POSTGRES_USER: supabase_admin` je eksplicitno postavljen (image ga ima i kao default). U Supabase image-u `postgres` nije superuser.                                    |
| 3   | Backup jedne baze: `pg_dump --format=custom --no-acl --no-owner`. **Backup all databases:** `pg_dumpall`, gzip.                                                                                                                                        | isto                                                                | Koristi se **samo „Backup all databases“**. Bez ACL-ova i vlasnika Supabase ne radi (grantovi za `anon`/`authenticated`/`service_role`, vlasnici `auth`/`storage` šema). |
| 4   | Bind mount sa `content:` se upisuje pri prvom parsiranju. Posle toga sačuvana kopija **pobeđuje** compose (`if ($foundConfig) $content = data_get($foundConfig, 'content')`), a `content:` se briše iz `docker_compose_raw`.                           | `bootstrap/helpers/parsers.php` (service parser, obrada volumena)   | Upgrade ne bi ažurirao Envoy i DB fajlove. Zato su fajlovi u **top-level `configs:`** sa inline sadržajem.                                                               |
| 5   | Coolify propušta top-level `configs`/`secrets`. Servis pokreće sa `docker compose up -d --remove-orphans --force-recreate`.                                                                                                                            | `parsers.php` (`$topLevel`), `app/Actions/Service/StartService.php` | `configs` se primenjuju pri svakom deploy-u. Potreban je Docker Compose ≥ 2.23.1 (`configs.content`).                                                                    |
| 6   | Coolify postavlja `container_name` (`<servis>-<uuid>`) i ignoriše network aliase.                                                                                                                                                                      | `parsers.php` (`container_name`, „ignore aliases“)                  | Uklonjeni su `container_name` i aliasi. Envoy cluster za Realtime gađa ime servisa `realtime`.                                                                           |
| 7   | Magic varijable se generišu redom pojavljivanja, jednom (`firstOrCreate`). `SERVICE_SUPABASEANON_KEY` i `SERVICE_SUPABASESERVICE_KEY` su HS256 JWT-ovi potpisani sa `SERVICE_PASSWORD_JWT`. Ako JWT secret još ne postoji, ključ ostaje prazan zauvek. | `bootstrap/helpers/shared.php` (`generateEnvValue`), `parsers.php`  | Render stavlja reference na `SERVICE_PASSWORD_JWT` prve u svakom servisu i pada ako redosled nije ispravan.                                                              |
| 8   | `SERVICE_URL_<SERVIS>_<PORT>` vezuje domen za servis i port. Crtica u imenu servisa postaje `_`.                                                                                                                                                       | Coolify docs: Docker Compose                                        | `SERVICE_URL_API_GW_8000` na `api-gw`, a `${SERVICE_URL_API_GW}` se koristi kao javni URL.                                                                               |
| 9   | Coolify skenira `${...}` samo u `environment:` (i build args). U `.env` upisuje sve varijable, a compose ih interpolira.                                                                                                                               | `parsers.php`                                                       | `$` u sadržaju config fajlova je escapovan kao `$$`, da bi entrypoint skripte dobile svoje `$VAR`.                                                                       |

## Mapiranje varijabli

| Upstream                                    | Coolify                                                           | Napomena                                                                                                               |
| ------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                         | `SERVICE_PASSWORD_POSTGRES`                                       | Lozinka za sve interne role. **Posle prvog starta se menja samo** sa `utils/db-passwd.sh` logikom (lozinke su u bazi). |
| `JWT_SECRET`                                | `SERVICE_PASSWORD_JWT`                                            | 32 znaka                                                                                                               |
| `ANON_KEY`                                  | `SERVICE_SUPABASEANON_KEY`                                        | JWT, role `anon`, važi 100 godina                                                                                      |
| `SERVICE_ROLE_KEY`                          | `SERVICE_SUPABASESERVICE_KEY`                                     | JWT, role `service_role`                                                                                               |
| `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD` | `SERVICE_USER_ADMIN` / `SERVICE_PASSWORD_ADMIN`                   | Studio basic auth (Envoy)                                                                                              |
| `SECRET_KEY_BASE`                           | `SERVICE_PASSWORD_64_SECRETKEYBASE`                               | Realtime + Supavisor                                                                                                   |
| `VAULT_ENC_KEY`                             | `SERVICE_PASSWORD_VAULTENC`                                       | Supavisor, tačno 32 znaka                                                                                              |
| `PG_META_CRYPTO_KEY`                        | `SERVICE_PASSWORD_PGMETACRYPTO`                                   |                                                                                                                        |
| `S3_PROTOCOL_ACCESS_KEY_ID` / `_SECRET`     | `SERVICE_HEX_32_S3PROTOCOLID` / `SERVICE_HEX_64_S3PROTOCOLSECRET` | Storage S3 protokol endpoint                                                                                           |
| `SUPABASE_PUBLIC_URL`                       | `${SERVICE_URL_API_GW}`                                           | domen iz Coolify-ja                                                                                                    |
| `API_EXTERNAL_URL`                          | `${SERVICE_URL_API_GW}/auth/v1`                                   | od 0.7.0 sa `/auth/v1`                                                                                                 |
| `POSTGRES_HOST` / `PORT` / `DB`             | `db` / `5432` / `postgres`                                        | fiksno                                                                                                                 |
| `JWT_JWKS`                                  | izostavljeno                                                      | legacy HS256 režim; asimetrične ključeve uključiti posebno                                                             |
| ostale                                      | `${VAR:-default iz upstream .env.example}`                        | vidljive i izmenljive u Coolify UI                                                                                     |

**Više domena:** kad `api-gw` ima više domena (zarezom), Coolify u `SERVICE_URL_API_GW` upisuje
**prvi** (`firstDomainFromList`, `bootstrap/helpers/services.php` → `updateCompose`). Zato API domen
ide prvi, a Studio host se zadaje posebno (`STUDIO_HOST`).

**Studio host:** render patchuje Envoy:

- `lds.template.yaml`: catch-all Studio ruta (`prefix: /` → `cluster: studio`) dobija
  `:authority` match sa `safe_regex` `${STUDIO_HOST_REGEX}`;
- `docker-entrypoint.sh`: iz `STUDIO_HOST` pravi regex, sa tačkama kao `[.]` (bez backslash-eva, jer
  vrednost ide kao sed replacement) i opcionim portom. Kad je `STUDIO_HOST` prazan, regex je `.*`
  (jedan domen, upstream ponašanje).

Dodato preko upstream-a (env, podrazumevano isto ponašanje): `STUDIO_HOST` (api-gw),
`STORAGE_BACKEND`, `GLOBAL_S3_ENDPOINT`, `GLOBAL_S3_PROTOCOL`, `GLOBAL_S3_FORCE_PATH_STYLE`,
`S3_BACKEND_ACCESS_KEY_ID`, `S3_BACKEND_SECRET_ACCESS_KEY`, `TUS_ALLOW_S3_TAGS` (storage) i
`REALTIME_REGION` (workaround iz 0.8.3 changelog-a).

## Šta nije pokriveno

- **Edge Functions**: servis je izbačen, jer Coolify servis nema način da deployuje kod funkcija.
  Envoy i dalje ima `functions` cluster: DNS ne resolvuje, `/functions/v1` vraća 503, a ostatak radi.
- **Logs/Analytics** (`docker-compose.logs.yml`) nisu uključeni, isto kao upstream default.
- **Volumen `db-config`** (`/etc/postgresql-custom`) se puni iz image-a samo pri prvom mount-u, isto
  kao upstream. Kasnije izmene `supautils.conf` u novim image-ima ne stižu u postojeći volumen.

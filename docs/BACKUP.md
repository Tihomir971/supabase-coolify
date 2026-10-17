# Backup i restore

## Šta čini kompletan backup

| Deo                                                                                                 | Gde je                                                           | Kako se čuva                                                                   |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Sve baze, role, lozinke (hash), vlasnici, grantovi, RLS, auth, storage metapodaci, Vault (šifrovan) | Postgres                                                         | **Coolify Backups → „Backup all databases“** (pg_dumpall), automatski na S3/R2 |
| pgsodium / Vault root ključ                                                                         | volumen `db-config` (`/etc/postgresql-custom/pgsodium_root.key`) | **jednom ručno**, u password manager (ne menja se)                             |
| Env varijable servisa (lozinke, JWT secret, ključevi)                                               | Coolify                                                          | izvoz u password manager posle prvog deploy-a i posle svake promene            |
| Storage objekti                                                                                     | `storage-data` volumen ili R2/S3 bucket                          | R2: replikacija / `rclone sync`. File backend: backup volumena                 |

Bez pgsodium ključa restore radi, ali sadržaj `vault.secrets` ostaje nečitljiv. Bez env vrednosti
klijenti posle restore-a u novi servis gube pristup (lozinke rola su u dump-u, JWT ključevi su u env-u).

## Podešavanje u Coolify-ju (jednom po projektu)

1. **Settings → S3 Storages**: dodaj R2 destinaciju (endpoint `https://<account-id>.r2.cloudflarestorage.com`,
   region `auto`, bucket samo za backup-e, token sa pravom pisanja samo u taj bucket).
2. Service → resurs **db** → **Backups → Add**:
   - **Backup all databases: uključeno.** Obično (jedna baza) Coolify radi `pg_dump --no-acl --no-owner`,
     a iz toga se Supabase ne može vratiti (grantovi i vlasnici nestaju). `scripts/restore.sh` takav fajl odbija.
   - Frequency: npr. `0 3 * * *` (dnevno u 03:00), po potrebi i češće.
   - **Save to S3**: izabrana R2 destinacija. Local retention mali (npr. 3), S3 retention po politici (npr. 30 dana).
3. **Backup Now**, pa proveri da je fajl `pg-dump-all-*.gz` stigao u R2 i da nije prazan.
4. pgsodium ključ (jednom):
   ```bash
   docker exec db-<service-uuid> cat /etc/postgresql-custom/pgsodium_root.key
   ```
   Sačuvaj 64 hex znaka u password manager, uz env varijable servisa.

Coolify radi dump kao `POSTGRES_USER` iz env-a kontejnera. Template ga postavlja na `supabase_admin`
(superuser), pa dump pokriva sve šeme i baze (`postgres`, `_supabase`).

## Restore

Važi i za vraćanje u isti servis (gubitak podataka) i za novi servis/server.

1. Preuzmi željeni `pg-dump-all-*.gz` iz R2 na Coolify server.
2. Ako je servis **novi**: deploy-uj ga jednom (da Coolify napravi volumene), a pre toga u env upiši
   **iste** vrednosti kao izvorni servis za `SERVICE_PASSWORD_POSTGRES`, `SERVICE_PASSWORD_JWT`,
   `SERVICE_SUPABASEANON_KEY` i `SERVICE_SUPABASESERVICE_KEY`. Lozinke rola dolaze iz dump-a i moraju
   se slagati sa env-om.
3. **Stop** servisa u Coolify-ju.
4. Imena volumena: `docker volume ls | grep <service-uuid>` (`<uuid>_db-data`, `<uuid>_db-config`).
5. Restore:
   ```bash
   bash scripts/restore.sh \
     --dump pg-dump-all-....gz \
     --data-volume <uuid>_db-data \
     --config-volume <uuid>_db-config \
     --image supabase/postgres:<tag iz compose-a> \
     --pgsodium-key-file pgsodium_root.key
   ```
   Skripta briše data volumen, pravi **prazan** klaster (bez Supabase init skripti, jer dump sadrži
   sve), pušta dump, radi `ANALYZE` i ispisuje broj korisnika, objekata, tabela i čitljivih Vault tajni.
6. **Start** servisa u Coolify-ju. Auth, Storage i Realtime same dovršavaju svoje migracije ako je
   image noviji od onog iz koga je dump.
7. Smoke test: login postojećim korisnikom, REST, download fajla, Studio.

`scripts/restore.sh` se može pokrenuti i lokalno, nad Docker volumenima, za probu restore-a:
`test/e2e.sh` radi tačno to.

## Proba restore-a

Jednom mesečno (ili pre svakog većeg upgrade-a) vrati poslednji backup u test servis ili lokalno.
Backup koji nikad nije vraćen ne smatra se proverenim.

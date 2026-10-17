# Upgrade

Upgrade = novi zvanični release u `upstream/` → render → zamena compose-a u Coolify-ju.
Na `upstream/` se ništa ne menja ručno, pa nema merge konflikata kao kod `update.sh`. Sve Coolify
izmene su u `src/render.ts`, a render glasno pada ako se upstream promeni na mestu koje adaptiramo.

## 1. Lokalno, u ovom repou

```bash
bun run fetch-upstream                          # najnoviji self-hosted/v* (ili --tag self-hosted/vX.Y.Z)
bun run render
git diff --stat upstream/ dist/
```

`fetch-upstream` ispisuje **ručne korake iz `upgrades.json`** za sve preskočene verzije (isti manifest
koji `update.sh` traži da potvrdiš). Uz njih pročitaj:

- `git diff upstream/CHANGELOG.md`: šta se menja i šta je jednosmerno (npr. Storage migracije).
- `git diff dist/docker-compose.coolify.yml`: tačno ono što ide u Coolify (image tagovi, env, config fajlovi).
- Nove varijable u `upstream/.env.example`: render im daje upstream default. Proveri da li neka traži vrednost.

Ako render padne (`unmapped directory mount`, `patch ... expected 1 match`, `variable X has no default`),
upstream je promenio nešto što adaptiramo. Prilagodi tabelu u `src/render.ts`, a ne `upstream/`.

### Test pre produkcije

```bash
bash test/e2e.sh        # FROM_TAG = release koji je trenutno u produkciji
FROM_TAG=self-hosted/v0.8.2 bash test/e2e.sh
```

Test podiže stari release, puni podatke, radi upgrade kao Coolify (`--force-recreate`), a zatim
backup, brisanje volumena, restore i ponovnu proveru (Auth, REST+RLS, Storage, Vault, Realtime, Studio).

Commit: `upgrade supabase self-hosted vA → vB` (`upstream/`, `dist/`, eventualno `src/render.ts`).

## 2. U Coolify-ju

1. **Backup Now** na `db` resursu (Backups), pa proveri da je fajl stigao na S3/R2.
   Ako release ima jednosmerne migracije, ovo je jedini put nazad.
2. Ako `upgrades.json` ima `gate` skriptu (npr. `utils/upgrade-pg17.sh` za PG15 → 17), odradi taj
   korak pre deploy-a. Za takve korake vidi upstream vodič, jer render to ne radi umesto tebe.
3. Service → **Edit Compose File** → zameni ceo sadržaj sa `dist/docker-compose.coolify.yml` → **Save**.
4. U Environment Variables proveri nove varijable (dobijaju default) → **Deploy**.
5. Proveri da su svi servisi healthy. Zatim smoke test: login, REST, upload/download, Studio.

## Rollback

- Vraćanje starog compose-a **ne vraća bazu**. Auth/Storage/Realtime migracije su već izvršene, a neke su jednosmerne.
- Pravi rollback: stari compose + restore backup-a iz koraka 2.1 (`docs/BACKUP.md`).

## Privremeni workaround-i (proveri pri svakom upgrade-u)

| Workaround                                                    | Gde                                    | Ukloni kad                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REGION: ${REALTIME_REGION:-us-east-1}` na `realtime` servisu | `EXTRA_ENV.realtime` u `src/render.ts` | [supabase/realtime#2289](https://github.com/supabase/realtime/issues/2289) je zatvoren **i** nova Realtime verzija sa ispravkom je u `upstream/docker-compose.yml` (vidi `upstream/CHANGELOG.md`, sekcija Realtime). Posle uklanjanja obriši `REALTIME_REGION` iz README-a i proveri `bash test/e2e.sh` (realtime websocket join) |

## Šta se ne ažurira samo

- **DB init skripte** (`/docker-entrypoint-initdb.d`) rade samo nad praznim volumenom. Ako changelog
  kaže da je init SQL promenjen (npr. novi grant), primeni ga ručno u postojećoj bazi.
- **`db-config` volumen** (`/etc/postgresql-custom`) ostaje iz prvog image-a, isto kao upstream.
- **Ekstenzije**: posle upgrade-a image-a proveri
  `select name, installed_version, default_version from pg_available_extensions where installed_version <> default_version;`
  i po potrebi uradi `alter extension ... update`.

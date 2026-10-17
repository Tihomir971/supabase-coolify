# supabase-coolify

Zvanični Supabase self-hosted release, prilagođen za **Coolify Docker Compose servis**, sa:

- **automatskim Coolify backup-om Postgres-a** (Backups na `db` resursu, S3/R2, raspored, retention),
- **ponovljivim upgrade-om** (novi release → render → zamena compose-a, bez ručnog merge-a),
- **proverenim restore-om** (`scripts/restore.sh`, pokriveno e2e testom).

Jedan template za sve projekte. Razlike između projekata su samo env varijable u Coolify-ju (domen,
SMTP, Storage/R2).

```
upstream/                       zvanični supabase/docker na tagu (ne menja se ručno), VERSION
src/fetch-upstream.ts           preuzima release u upstream/ i ispisuje ručne korake iz upgrades.json
src/render.ts                   upstream → Coolify (sve adaptacije na jednom mestu)
dist/docker-compose.coolify.yml ovo se lepi u Coolify
scripts/restore.sh              restore Coolify „Backup all databases“ dump-a
test/e2e.sh                     deploy → upgrade → backup → restore → provera, lokalno u Docker-u
docs/                           BACKUP, UPGRADE, COOLIFY (zašto je render takav)
```

Trenutni release: vidi `upstream/VERSION`.

## Novi projekat

1. Coolify → **+ New Resource → Docker Compose Empty** → nalepi `dist/docker-compose.coolify.yml` → Save.
2. **Pre prvog deploy-a**, u Environment Variables:
   - **Domeni** (samo na `api-gw`, ostali servisi ne treba da budu javni). Vidi „Domeni: API i Studio“ dole.
   - **Proveri da `SERVICE_SUPABASEANON_KEY` i `SERVICE_SUPABASESERVICE_KEY` nisu prazni** (Coolify ih
     potpisuje sa `SERVICE_PASSWORD_JWT`).
   - `SITE_URL`, `ADDITIONAL_REDIRECT_URLS`, `SMTP_*`, `DISABLE_SIGNUP`, `ENABLE_PHONE_SIGNUP`…
   - Storage na R2 (opciono): vidi dole.
   - Prenos postojeće instalacije: pre prvog deploy-a upiši **stare** vrednosti za
     `SERVICE_PASSWORD_POSTGRES`, `SERVICE_PASSWORD_JWT`, `SERVICE_SUPABASEANON_KEY` i
     `SERVICE_SUPABASESERVICE_KEY`, da postojeći klijenti i tokeni nastave da rade.
3. **Deploy.** Svi servisi treba da budu healthy (prvi start baze traje ~30 s).
4. **Backup:** odmah podesi po `docs/BACKUP.md` (najvažnije: **Backup all databases** + sačuvaj pgsodium ključ).
5. Studio: `https://<studio domen>/`, basic auth je `SERVICE_USER_ADMIN` / `SERVICE_PASSWORD_ADMIN`.

### Domeni: API i Studio

Preporuka su **odvojeni domeni**. Studio ima punu kontrolu nad bazom i jedino ga štiti basic auth.
Na posebnom domenu možeš ga staviti iza Cloudflare Access-a ili IP allowlist-e, a da API za
aplikacije ostane javan.

|                          | Domeni na `api-gw` (Coolify, zarezom)                                   | `STUDIO_HOST`        |
| ------------------------ | ----------------------------------------------------------------------- | -------------------- |
| **Odvojeni (preporuka)** | `https://sb.example.com,https://studio.example.com`: **API domen prvi** | `studio.example.com` |
| Jedan domen              | `https://sb.example.com`                                                | prazno               |

- Coolify upisuje **prvi** domen sa liste u `SERVICE_URL_API_GW`. Iz njega se izvode `SUPABASE_PUBLIC_URL`,
  `API_EXTERNAL_URL` i linkovi u mejlovima. Zato je API domen prvi.
- Sa `STUDIO_HOST`, Envoy servira Studio **samo na tom hostu**, a na API domenu Studio putanje dobijaju 403 (`RBAC: access denied`, globalni RBAC filter iz upstream-a).
  API rute (`/auth/v1`, `/rest/v1`, `/storage/v1`, `/realtime/v1`…) rade na oba hosta, pa Studio ne treba ništa posebno.
- `STUDIO_HOST` prima i `https://studio.example.com/` (šema, port i putanja se odbacuju).
- Zaštita Studio domena: Cloudflare Access aplikacija za ceo `studio.example.com` (preporuka) ili
  Traefik IP allowlist. Basic auth ostaje kao drugi sloj.
- Prelazak sa jednog na dva domena: dodaj domen + `STUDIO_HOST`, pa Redeploy. Podaci se ne diraju.

### Storage na Cloudflare R2 / S3

| Varijabla                                                   | R2                                                                                                    |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `STORAGE_BACKEND`                                           | `s3`                                                                                                  |
| `GLOBAL_S3_BUCKET`                                          | ime bucketa                                                                                           |
| `GLOBAL_S3_ENDPOINT`                                        | `https://<account-id>.r2.cloudflarestorage.com`                                                       |
| `REGION`                                                    | `auto`                                                                                                |
| `S3_BACKEND_ACCESS_KEY_ID` / `S3_BACKEND_SECRET_ACCESS_KEY` | R2 API token                                                                                          |
| `TUS_ALLOW_S3_TAGS`                                         | `false` (R2 ne podržava `x-amz-tagging`, bez ovoga resumable upload pada)                             |
| `STORAGE_TENANT_ID`                                         | ostavi `stub`, osim kad prenosiš objekte iz instance sa drugim tenant-om (prefiks ključeva u bucketu) |

Objekti u bucketu nisu u DB backup-u. Za njih podesi R2 replikaciju ili `rclone sync` u drugi bucket.

### Direktan pristup bazi

Podrazumevano nijedan port nije javan. Za direktnu konekciju uključi „Make it publicly available“ na
`db` resursu u Coolify-ju (port po izboru, ograniči firewall-om) ili poveži aplikaciju u istu Coolify
mrežu. Supavisor (pooler) radi interno na `supavisor:5432` / `:6543`.

## Održavanje template-a

```bash
bun install
bun run fetch-upstream          # novi release (ili --tag self-hosted/vX.Y.Z)
bun run render                  # dist/docker-compose.coolify.yml
bash test/e2e.sh                # FROM_TAG=<release u produkciji> po potrebi
```

Detalji: `docs/UPGRADE.md`. Kad se promeni Coolify ili upstream struktura: `docs/COOLIFY.md`.

## Šta je namerno izostavljeno

- Edge Functions (Coolify servis nema način da deployuje kod funkcija).
- Logs/Analytics (Logflare + Vector). Ni upstream ih ne uključuje podrazumevano.
- Asimetrični JWT ključevi / `sb_` publishable i secret ključevi. Varijable postoje (prazne); uključivanje
  ide po upstream vodiču `self-hosted-auth-keys`.

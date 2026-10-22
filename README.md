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
src/secrets.ts                  generiše tajne (standardni Supabase nazivi) za Coolify env
dist/docker-compose.coolify.yml ovo se lepi u Coolify
scripts/restore.sh              restore Coolify „Backup all databases“ dump-a
test/e2e.sh                     deploy → upgrade → backup → restore → provera, lokalno u Docker-u
docs/                           BACKUP, UPGRADE, COOLIFY (zašto je render takav)
```

Trenutni release: vidi `upstream/VERSION`.

## Novi projekat

1. Coolify → **+ New Resource → Docker Compose Empty** → nalepi `dist/docker-compose.coolify.yml` → Save.
2. **Tajne** (standardni Supabase nazivi, isti kao u upstream `.env`):
   ```bash
   bun run secrets                     # nova instalacija
   bun run secrets --from old/.env     # prenos postojeće: zadržava sve tajne koje postoje u old/.env
   ```
   Izlaz unesi u Coolify → Environment Variables → **Developer view**. Developer view zamenjuje ceo
   sadržaj, pa **ostale redove ostavi**. Obriši samo prazne redove tajni (Coolify ih ređa na vrh) i na
   njihovo mesto nalepi izlaz. Tajne nemaju default (`${ANON_KEY:?}` …): Coolify ih označava kao
   obavezne, a deploy pada dok neka nedostaje.
3. **Domeni** samo na `api-gw` (ostali servisi ne treba da budu javni). Vidi „Domeni: API i Studio“ dole.
4. **Ostale varijable:** Coolify ih napravi sam, sa podrazumevanim vrednostima, kad sačuvaš compose.
   Promeni one označene kao obavezne u [Varijable](#varijable) (`SITE_URL`, SMTP…), a ostale po potrebi.
5. **Deploy.** Svi servisi treba da budu healthy (prvi start baze traje ~30 s).
6. **Backup:** odmah podesi po `docs/BACKUP.md` (najvažnije: **Backup all databases** + sačuvaj pgsodium ključ).
7. Studio: `https://<studio domen>/`, basic auth je `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD`.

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

## Varijable

Sve varijable koje compose koristi, po oblastima. **Obavezno** znači da podrazumevana vrednost nije
upotrebljiva u produkciji. ⚠ znači: posle prvog starta ne menjati bez posebnog postupka.

### Tajne (`bun run secrets`)

| Varijabla                       | Obavezno     | Opis                                                                                                                                                                           |
| ------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POSTGRES_PASSWORD` ⚠          | **obavezno** | Lozinka za `supabase_admin`, `postgres` i interne role (`authenticator`, `supabase_auth_admin`, …). Upisuje se u bazu pri prvom startu, pa promena samo u env-u lomi konekcije |
| `JWT_SECRET` ⚠                 | **obavezno** | HS256 secret za sve tokene. Promena poništava `ANON_KEY`, `SERVICE_ROLE_KEY` i sve sesije                                                                                      |
| `ANON_KEY`                      | **obavezno** | Javni API ključ (JWT, role `anon`), potpisan sa `JWT_SECRET`. Ide u frontend                                                                                                   |
| `SERVICE_ROLE_KEY`              | **obavezno** | Admin API ključ (JWT, role `service_role`), zaobilazi RLS. Samo na serveru                                                                                                     |
| `DASHBOARD_USERNAME`            | **obavezno** | Studio basic auth: korisničko ime                                                                                                                                              |
| `DASHBOARD_PASSWORD`            | **obavezno** | Studio basic auth: lozinka                                                                                                                                                     |
| `SECRET_KEY_BASE`               | **obavezno** | Ključ za potpisivanje u Realtime-u i Supavisor-u (64 znaka)                                                                                                                    |
| `VAULT_ENC_KEY` ⚠              | **obavezno** | Supavisor šifruje svoje podatke o tenantima, tačno 32 znaka                                                                                                                    |
| `PG_META_CRYPTO_KEY`            | **obavezno** | Ključ kojim Studio/postgres-meta šifruje podatke o konekciji                                                                                                                   |
| `S3_PROTOCOL_ACCESS_KEY_ID`     | **obavezno** | Access key za Storage **S3 protokol** endpoint (`/storage/v1/s3`). Nije R2 ključ                                                                                               |
| `S3_PROTOCOL_ACCESS_KEY_SECRET` | **obavezno** | Secret za S3 protokol endpoint                                                                                                                                                 |

### Domen i Studio

| Varijabla                               | Obavezno     | Default                | Opis                                                                                                           |
| --------------------------------------- | ------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| domeni na `api-gw` (Coolify UI, ne env) | **obavezno** | Coolify auto domen     | `https://sb.example.com[,https://studio.example.com]`: API domen prvi, bez `/` na kraju                        |
| `SERVICE_URL_API_GW`                    | ne menjati   | iz domena              | Coolify ga računa iz prvog domena. Iz njega se izvode `SUPABASE_PUBLIC_URL` i `API_EXTERNAL_URL` (`…/auth/v1`) |
| `STUDIO_HOST`                           | opciono      | prazno                 | Host za Studio (npr. `studio.example.com`). Prazno = Studio na API domenu. Vidi „Domeni: API i Studio“         |
| `STUDIO_DEFAULT_ORGANIZATION`           | opciono      | `Default Organization` | Naziv organizacije u Studiju                                                                                   |
| `STUDIO_DEFAULT_PROJECT`                | opciono      | `Default Project`      | Naziv projekta u Studiju                                                                                       |
| `OPENAI_API_KEY`                        | opciono      | prazno                 | Za AI asistenta u Studio SQL editoru                                                                           |

### Auth

| Varijabla                          | Obavezno     | Default                 | Opis                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SITE_URL`                         | **obavezno** | `http://localhost:3000` | URL aplikacije. Na njega Auth vraća korisnika posle potvrde mejla, magic linka i reset-a lozinke                                                                                                                                                                                                                                                                                                                           |
| `ADDITIONAL_REDIRECT_URLS`         | opciono      | prazno                  | Dozvoljeni dodatni redirect URL-ovi, odvojeni zarezom (npr. `https://app.example.com/**,http://localhost:5173/**`)                                                                                                                                                                                                                                                                                                         |
| `DISABLE_SIGNUP`                   | opciono      | `false`                 | `true` = korisnici ne mogu sami da se registruju (`/auth/v1/signup`), ni jednim providerom. Admin i dalje pravi naloge (`auth.admin.createUser`), a postojeći korisnici se normalno prijavljuju. **Preporuka `true` kad korisnike pravi admin**: `ANON_KEY` je javan, pa uz `false` bilo ko može da napravi nalog u tvojoj bazi                                                                                            |
| `ENABLE_EMAIL_SIGNUP`              | opciono      | `true`                  | Uključuje ceo **email provider**, i registraciju i **prijavu** emailom i lozinkom (ime zavarava). `false` = ni postojeći korisnici ne mogu da se prijave emailom. Samostalnu registraciju gasi `DISABLE_SIGNUP`, ne ova varijabla                                                                                                                                                                                          |
| `ENABLE_EMAIL_AUTOCONFIRM`         | opciono      | `false`                 | `true` = nalog je aktivan bez potvrde mejla                                                                                                                                                                                                                                                                                                                                                                                |
| `ENABLE_ANONYMOUS_USERS`           | opciono      | `false`                 | Anonimni korisnici (`signInAnonymously`)                                                                                                                                                                                                                                                                                                                                                                                   |
| `ENABLE_PHONE_SIGNUP`              | opciono      | `true`                  | Prijava telefonom. Bez SMS providera postavi `false`                                                                                                                                                                                                                                                                                                                                                                       |
| `ENABLE_PHONE_AUTOCONFIRM`         | opciono      | `true`                  | Telefon bez SMS potvrde                                                                                                                                                                                                                                                                                                                                                                                                    |
| `JWT_EXPIRY`                       | opciono      | `3600`                  | Trajanje access tokena u sekundama                                                                                                                                                                                                                                                                                                                                                                                         |
| `CUSTOM_ACCESS_TOKEN_HOOK_ENABLED` | opciono      | `false`                 | `true` = Auth pri svakom izdavanju tokena (prijava, osvežavanje) poziva Postgres funkciju iz `CUSTOM_ACCESS_TOKEN_HOOK_URI` i u JWT stavlja claim-ove koje ona vrati. Većini projekata ne treba. **Funkcija mora da postoji pre uključivanja**: ako je Auth ne može pozvati, prijava i osvežavanje tokena padaju. Isključivanje: vratiti na `false` (ili obrisati) i restartovati servis `auth`, tek onda brisati funkciju |
| `CUSTOM_ACCESS_TOKEN_HOOK_URI`     | uz hook      | prazno                  | `pg-functions://postgres/<šema>/<funkcija>`, npr. `pg-functions://postgres/private/custom_access_token_hook` (assistant hub, B2). Funkcija prima `event jsonb`, vraća `{ "claims": … }`; izvršava je `supabase_auth_admin`                                                                                                                                                                                                 |

### Mail (SMTP)

Bez ovoga Auth ne šalje mejlove: potvrdu, reset lozinke, pozivnice, magic link.

| Varijabla                                                               | Obavezno     | Default                      | Opis                                                                   |
| ----------------------------------------------------------------------- | ------------ | ---------------------------- | ---------------------------------------------------------------------- |
| `SMTP_HOST`                                                             | **obavezno** | `supabase-mail` (ne postoji) | SMTP server (npr. `smtp.resend.com`)                                   |
| `SMTP_PORT`                                                             | **obavezno** | `2500`                       | `587` (STARTTLS) ili `465` (TLS)                                       |
| `SMTP_USER`                                                             | **obavezno** | `fake_mail_user`             | SMTP korisnik (Resend: `resend`)                                       |
| `SMTP_PASS`                                                             | **obavezno** | `fake_mail_password`         | SMTP lozinka / API ključ                                               |
| `SMTP_ADMIN_EMAIL`                                                      | **obavezno** | `admin@example.com`          | Adresa pošiljaoca (From)                                               |
| `SMTP_SENDER_NAME`                                                      | opciono      | `fake_sender`                | Ime pošiljaoca                                                         |
| `MAILER_URLPATHS_CONFIRMATION`, `_INVITE`, `_RECOVERY`, `_EMAIL_CHANGE` | opciono      | `/auth/v1/verify`            | Putanje linkova u mejlovima. Menjaju se samo uz custom verify stranicu |

### Storage / S3 (Cloudflare R2)

Podrazumevano se fajlovi čuvaju lokalno (`storage-data` volumen). Za R2:

| Varijabla                    | Obavezno | Default | R2 vrednost / opis                                                                                   |
| ---------------------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `STORAGE_BACKEND`            | opciono  | `file`  | `s3` za R2/S3                                                                                        |
| `GLOBAL_S3_BUCKET`           | za S3    | `stub`  | Ime bucketa (kod `file` je to ime direktorijuma)                                                     |
| `GLOBAL_S3_ENDPOINT`         | za S3    | prazno  | `https://<account-id>.r2.cloudflarestorage.com`                                                      |
| `REGION`                     | za S3    | `stub`  | `auto`                                                                                               |
| `AWS_ACCESS_KEY_ID`          | za S3    | prazno  | R2 API token: Access Key ID                                                                          |
| `AWS_SECRET_ACCESS_KEY`      | za S3    | prazno  | R2 API token: Secret Access Key                                                                      |
| `TUS_ALLOW_S3_TAGS`          | za R2    | `true`  | `false`: R2 ne podržava `x-amz-tagging`, bez ovoga resumable upload pada                             |
| `GLOBAL_S3_PROTOCOL`         | opciono  | `https` | Protokol do S3 endpointa                                                                             |
| `GLOBAL_S3_FORCE_PATH_STYLE` | opciono  | `true`  | Path-style adrese (potrebno za R2/MinIO)                                                             |
| `STORAGE_TENANT_ID` ⚠       | opciono  | `stub`  | Prefiks ključeva u bucketu. Ostavi `stub`, osim pri prenosu objekata iz instance sa drugim tenant-om |
| `IMGPROXY_AUTO_WEBP`         | opciono  | `true`  | Image transformacije vraćaju WebP kad ga browser podržava                                            |

Objekti u bucketu nisu u DB backup-u. Za njih podesi R2 replikaciju ili `rclone sync` u drugi bucket.

### Data API (PostgREST)

| Varijabla                    | Obavezno | Default                 | Opis                                             |
| ---------------------------- | -------- | ----------------------- | ------------------------------------------------ |
| `PGRST_DB_SCHEMAS`           | opciono  | `public,graphql_public` | Šeme izložene kroz `/rest/v1` (i u Studiju)      |
| `PGRST_DB_MAX_ROWS`          | opciono  | `1000`                  | Najveći broj redova po odgovoru                  |
| `PGRST_DB_EXTRA_SEARCH_PATH` | opciono  | `public`                | Dodatni `search_path` (npr. `public,extensions`) |

Dodatna šema (npr. `cms_api` za assistant hub): `PGRST_DB_SCHEMAS=public,graphql_public,cms_api`, pa restart `rest` i `studio`. `public` ostaje prva (default šema klijenata). Šema mora da postoji **pre** restarta i ne sme da se obriše dok je u listi: šema koja ne postoji obara ceo PostgREST (503 `PGRST002` na svaki zahtev, ne samo za tu šemu; provereno na v14.18). Isto važi za restore backup-a iz vremena pre te šeme. Klijent bira šemu header-om `Accept-Profile` (GET) / `Content-Profile` (POST), u supabase-js `.schema('cms_api')`.

### Pooler (Supavisor)

| Varijabla                  | Obavezno | Default   | Opis                                                                 |
| -------------------------- | -------- | --------- | -------------------------------------------------------------------- |
| `POOLER_TENANT_ID`         | opciono  | `default` | Deo korisničkog imena pri konekciji kroz pooler: `postgres.<tenant>` |
| `POOLER_DEFAULT_POOL_SIZE` | opciono  | `20`      | Konekcije ka bazi po korisniku/bazi                                  |
| `POOLER_MAX_CLIENT_CONN`   | opciono  | `100`     | Najviše klijentskih konekcija                                        |
| `POOLER_DB_POOL_SIZE`      | opciono  | `5`       | Supavisor-ove interne konekcije (metapodaci)                         |

### Realtime

| Varijabla                | Obavezno | Default            | Opis                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | -------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REALTIME_REGION`        | opciono  | `us-east-1`        | **Privremeni workaround** iz 0.8.3 changelog-a ([realtime#2289](https://github.com/supabase/realtime/issues/2289)): bez njega Realtime na svakih 10 min restartuje replikaciju i gubi Postgres Changes događaje. Oznaka, ne lokacija servera: ostavi `us-east-1`. Uklanja se iz render-a kad upstream objavi ispravku |
| `REALTIME_DB_ENC_KEY` ⚠ | opciono  | `supabaserealtime` | Šifruje kredencijale tenant-a u `_realtime`. Promena posle prvog starta lomi Realtime                                                                                                                                                                                                                                 |

### Novi API ključevi (nepodržano u ovom template-u)

`SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `ANON_KEY_ASYMMETRIC` i `SERVICE_ROLE_KEY_ASYMMETRIC`
**ostavi prazne**. Template radi u legacy HS256 režimu (`ANON_KEY` / `SERVICE_ROLE_KEY`). Prelazak na
`sb_` ključeve i asimetrični JWT zahteva izmenu render-a (JWKS za Auth, PostgREST i Storage).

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
- Asimetrični JWT ključevi / `sb_` publishable i secret ključevi (vidi „Novi API ključevi“).

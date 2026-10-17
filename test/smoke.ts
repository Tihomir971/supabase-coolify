/**
 * Seeds and verifies a running stack through its public gateway, like a real client would.
 *
 *   bun test/smoke.ts seed   <env-file> <compose-project>
 *   bun test/smoke.ts verify <env-file> <compose-project>
 *
 * Covers: Auth (admin create, password login, app_metadata), PostgREST + RLS, Storage (bucket,
 * upload, public download), Vault (pgsodium key survives), Realtime websocket join through Envoy
 * (checks the cds.yaml patch), Studio basic auth.
 */
import { $ } from 'bun';
import { readFileSync } from 'node:fs';

const [mode, envFile, project] = process.argv.slice(2);
if (!['seed', 'verify'].includes(mode) || !envFile || !project) {
	throw new Error('usage: smoke.ts seed|verify <env-file> <compose-project>');
}

const env = Object.fromEntries(
	readFileSync(envFile, 'utf8')
		.split('\n')
		.filter((line) => line.includes('='))
		.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
);
const URL_ = env.SERVICE_URL_API_GW;
const ANON = env.SERVICE_SUPABASEANON_KEY;
const SERVICE = env.SERVICE_SUPABASESERVICE_KEY;
const USER = { email: 'e2e@example.com', password: 'E2e-password-123' };
const FILE_BODY = 'hello object from e2e';
const SECRET = 'e2e-vault-secret';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
	console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
	if (!ok) failures++;
}

async function sql(query: string): Promise<string> {
	const db = (
		await $`docker ps -q --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=db`.text()
	).trim();
	return (
		await $`docker exec -i ${db} psql -U supabase_admin -d postgres -X -A -t -v ON_ERROR_STOP=1 -c ${query}`.text()
	).trim();
}

async function api(path: string, init: RequestInit & { key?: string; token?: string } = {}) {
	const headers = new Headers(init.headers);
	headers.set('apikey', init.key ?? ANON);
	headers.set('Authorization', `Bearer ${init.token ?? init.key ?? ANON}`);
	const response = await fetch(`${URL_}${path}`, { ...init, headers });
	const text = await response.text();
	let body: unknown = text;
	try {
		body = JSON.parse(text);
	} catch {}
	return { status: response.status, body: body as any, text };
}

async function login() {
	return api('/auth/v1/token?grant_type=password', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(USER)
	});
}

function realtimeJoin(): Promise<boolean> {
	return new Promise((resolve) => {
		const ws = new WebSocket(
			`${URL_.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${ANON}&vsn=1.0.0`
		);
		const timer = setTimeout(() => (ws.close(), resolve(false)), 10_000);
		ws.onopen = () =>
			ws.send(
				JSON.stringify({
					topic: 'realtime:e2e',
					event: 'phx_join',
					payload: { config: {} },
					ref: '1'
				})
			);
		ws.onmessage = (event) => {
			const message = JSON.parse(String(event.data));
			if (message.event === 'phx_reply' && message.ref === '1') {
				clearTimeout(timer);
				ws.close();
				resolve(message.payload?.status === 'ok');
			}
		};
		ws.onerror = () => (clearTimeout(timer), resolve(false));
	});
}

if (mode === 'seed') {
	console.log('seed:');
	await sql(`
		create table public.e2e_notes (
			id bigint generated always as identity primary key,
			user_id uuid not null default auth.uid() references auth.users on delete cascade,
			body text not null
		);
		alter table public.e2e_notes owner to postgres;
		alter table public.e2e_notes enable row level security;
		create policy "own notes read" on public.e2e_notes for select to authenticated
			using ((select auth.uid()) = user_id);
		create policy "own notes write" on public.e2e_notes for insert to authenticated
			with check ((select auth.uid()) = user_id);
		grant select, insert on public.e2e_notes to authenticated;
		select vault.create_secret('${SECRET}', 'e2e');
	`);
	check('schema + RLS + vault secret', true);

	const created = await api('/auth/v1/admin/users', {
		method: 'POST',
		key: SERVICE,
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			...USER,
			email_confirm: true,
			app_metadata: { must_change_password: true }
		})
	});
	check('admin creates user', created.status === 200, created.text);

	const session = await login();
	check('password login', session.status === 200, session.text);
	const inserted = await api('/rest/v1/e2e_notes', {
		method: 'POST',
		token: session.body.access_token,
		headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
		body: JSON.stringify({ body: 'hello from e2e' })
	});
	check('insert through RLS', inserted.status === 201, inserted.text);

	const bucket = await api('/storage/v1/bucket', {
		method: 'POST',
		key: SERVICE,
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id: 'e2e', name: 'e2e', public: true })
	});
	check('create bucket', bucket.status === 200, bucket.text);
	const upload = await api('/storage/v1/object/e2e/hello.txt', {
		method: 'POST',
		key: SERVICE,
		headers: { 'Content-Type': 'text/plain' },
		body: FILE_BODY
	});
	check('upload object', upload.status === 200, upload.text);
}

console.log('verify:');
const session = await login();
check('password login', session.status === 200, session.text);
check(
	'app_metadata preserved',
	session.body?.user?.app_metadata?.must_change_password === true,
	JSON.stringify(session.body?.user?.app_metadata)
);
const mine = await api('/rest/v1/e2e_notes?select=body', { token: session.body?.access_token });
check(
	'REST read own rows',
	mine.status === 200 && mine.body?.[0]?.body === 'hello from e2e',
	mine.text
);
const anon = await api('/rest/v1/e2e_notes?select=body');
check('RLS hides rows from anon', anon.status === 200 && anon.body?.length === 0, anon.text);
const object = await fetch(`${URL_}/storage/v1/object/public/e2e/hello.txt`);
check('public object download', (await object.text()) === FILE_BODY, String(object.status));
const secret = await sql(`select decrypted_secret from vault.decrypted_secrets where name = 'e2e'`);
check('vault secret decrypts', secret === SECRET, secret);
check('realtime websocket join', await realtimeJoin());
// Studio: on every host when STUDIO_HOST is empty, otherwise only on STUDIO_HOST.
const BASIC = `Basic ${btoa(`${env.SERVICE_USER_ADMIN}:${env.SERVICE_PASSWORD_ADMIN}`)}`;
function studioFetch(path: string, opts: { host?: string; auth?: boolean } = {}) {
	const headers: Record<string, string> = {};
	if (opts.host) headers.Host = opts.host;
	if (opts.auth) headers.Authorization = BASIC;
	return fetch(`${URL_}${path}`, { redirect: 'manual', headers });
}
const studioHost = env.STUDIO_HOST || undefined;
const noAuth = await studioFetch('/', { host: studioHost });
const withAuth = await studioFetch('/', { host: studioHost, auth: true });
check(
	`studio basic auth${studioHost ? ` on ${studioHost}` : ''}`,
	noAuth.status === 401 && withAuth.status < 400,
	`${noAuth.status}/${withAuth.status}`
);
// Studio's own server routes reach postgres-meta (the dashboard's table editor path).
const tables = await studioFetch('/api/platform/pg-meta/default/tables?included_schemas=public', {
	host: studioHost,
	auth: true
});
const tablesText = await tables.text();
check(
	'studio reads tables via pg-meta',
	tables.status === 200 && tablesText.includes('e2e_notes'),
	`${tables.status} ${tablesText.slice(0, 200)}`
);
if (studioHost) {
	const withPort = await studioFetch('/', { host: `${studioHost}:443`, auth: true });
	check('studio host with explicit port', withPort.status < 400, String(withPort.status));
	// No route matches → upstream's global RBAC filter answers 403 "RBAC: access denied".
	const onApi = await studioFetch('/project/default', { auth: true });
	const onApiText = await onApi.text();
	check(
		'no studio on API domain',
		[403, 404].includes(onApi.status) && !onApiText.includes('<html'),
		`${onApi.status} ${onApiText.slice(0, 80)}`
	);
	const restOnApi = await api('/rest/v1/e2e_notes?select=body');
	check('API routes still on API domain', restOnApi.status === 200, restOnApi.text);
}

if (failures > 0) {
	console.error(`${failures} check(s) failed`);
	process.exit(1);
}

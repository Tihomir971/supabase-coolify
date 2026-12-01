/**
 * Renders the pristine upstream compose into a single Coolify "Docker Compose Empty" service file.
 *
 *   bun run render                                  # upstream/ → dist/docker-compose.coolify.yml
 *   bun run render --upstream <dir> --out <file>    # used by the e2e test for older releases
 *
 * Every Coolify adaptation lives here (nothing in upstream/ is edited). Each one exists because
 * of a concrete Coolify behaviour; see docs/COOLIFY.md for the source references:
 *
 *  1. File bind mounts → top-level `configs:` with inline content. Coolify writes a bind
 *     `content:` only on first deploy and afterwards keeps its stored copy, so upgrades would
 *     silently keep old Envoy/DB files. `configs:` are part of the compose file and Coolify
 *     deploys with `--force-recreate`, so they are reapplied on every deploy.
 *  2. Directory bind mounts → named volumes (Coolify-managed, survive redeploys).
 *  3. `container_name`, `ports` and network aliases removed: Coolify sets its own container
 *     names, ignores aliases and routes traffic through its proxy.
 *  4. Envoy reaches Realtime by service name (upstream does too since 0.8.6; older releases
 *     relied on `container_name: realtime-dev.supabase-realtime`). The Host header is still
 *     rewritten to `realtime-dev.supabase-realtime`, so Realtime's tenant id stays `realtime-dev`.
 *  5. Secrets keep their upstream names and are required (`${NAME:?}`, from `bun run secrets`);
 *     public URLs derive from the Coolify domain (SERVICE_URL_API_GW).
 *  6. Edge Functions dropped (no code deployment story in a Coolify service).
 *  7. Storage backend is env-driven (file by default, any S3/R2 via variables).
 *  8. Optional separate Studio domain (STUDIO_HOST): Envoy serves Studio only on that host, so
 *     the dashboard can sit behind Cloudflare Access while the API domain stays public.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import YAML from 'yaml';
import { SECRETS } from './secrets-spec';

const ROOT = join(import.meta.dir, '..');

function argValue(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

const upstreamDir = argValue('--upstream') ?? join(ROOT, 'upstream');
const outFile = argValue('--out') ?? join(ROOT, 'dist', 'docker-compose.coolify.yml');

// ---------------------------------------------------------------------------------------------
// Configuration of the adaptation
// ---------------------------------------------------------------------------------------------

const DROPPED_SERVICES = ['functions'];

/** Directory bind mounts → named volumes. Unknown directories fail the render on purpose. */
const DIR_VOLUMES: Record<string, string | null> = {
	'./volumes/db/data': 'db-data',
	'./volumes/storage': 'storage-data',
	'./volumes/snippets': 'studio-snippets',
	'./volumes/functions': null // Studio's read-only view of Edge Functions; dropped with functions
};

/**
 * Secrets keep their upstream names and have no default: `${NAME:?}` makes Coolify mark them
 * required and makes `docker compose` refuse to start while one is empty (upstream's
 * .env.example values are public demo keys). Generate them with `bun run secrets`.
 * (No message after `:?`: Coolify would store the message as the variable's value.)
 */
const REQUIRED_SECRETS: string[] = Object.keys(SECRETS);

/** Coolify routes the service domain to api-gw:8000 and exposes it as SERVICE_URL_API_GW. */
const PUBLIC_URL = '${SERVICE_URL_API_GW}';
const DERIVED_VARS: Record<string, string> = {
	SUPABASE_PUBLIC_URL: PUBLIC_URL,
	API_EXTERNAL_URL: `${PUBLIC_URL}/auth/v1`
};

/** Fixed inside the Coolify network; not worth an editable variable. */
const LITERAL_VARS: Record<string, string> = {
	POSTGRES_HOST: 'db',
	POSTGRES_PORT: '5432',
	POSTGRES_DB: 'postgres'
};

/**
 * Optional asymmetric-key variables: `${JWT_JWKS:-${JWT_SECRET}}` collapses to its default so the
 * stack runs in legacy HS256 mode (Coolify would otherwise store the nested default literally).
 */
const COLLAPSE_TO_DEFAULT = new Set(['JWT_JWKS']);

/** Defaults that differ from upstream .env.example (placeholders that must not leak). */
const DEFAULT_OVERRIDES: Record<string, string> = {
	OPENAI_API_KEY: '',
	POOLER_TENANT_ID: 'default'
};

/**
 * Exact text replacements in mounted files; each must match exactly `count` times.
 * `legacy: true` marks a patch upstream has since adopted: it may also match 0 times, so the e2e
 * test can still render the older release that production upgrades from.
 */
type FilePatch = { from: string; to: string; count: number; legacy?: true };
const FILE_PATCHES: Record<string, FilePatch[]> = {
	// Upstream uses the service name since 0.8.6; releases before it need the patch.
	'volumes/api/envoy/cds.yaml': [
		{
			from: 'address: realtime-dev.supabase-realtime',
			to: 'address: realtime',
			count: 1,
			legacy: true
		}
	],
	// Studio only on STUDIO_HOST: its catch-all route also matches on the Host header, so on the
	// API domain Studio paths match no route (upstream's RBAC filter answers 403) while every API
	// route keeps working on both hosts.
	'volumes/api/envoy/lds.template.yaml': [
		{
			from: [
				'                      - match:',
				'                          prefix: /',
				'                        route:',
				'                          cluster: studio'
			].join('\n'),
			to: [
				'                      - match:',
				'                          prefix: /',
				'                          headers:',
				"                            - name: ':authority'",
				'                              string_match:',
				'                                safe_regex:',
				"                                  regex: '${STUDIO_HOST_REGEX}'",
				'                        route:',
				'                          cluster: studio'
			].join('\n'),
			count: 1
		}
	],
	'volumes/api/envoy/docker-entrypoint.sh': [
		{
			from: 'echo "Generating Envoy configuration..."',
			to: [
				'# supabase-coolify: Studio host (empty = any host, i.e. single-domain mode).',
				'# Accepts "studio.example.com" or "https://studio.example.com/"; port is optional.',
				"STUDIO_HOST=$(printf '%s' \"${STUDIO_HOST:-}\" | sed -E 's#^[a-z]+://##; s#[/:].*$##')",
				'if [ -n "$STUDIO_HOST" ]; then',
				// dots as [.]: no backslashes, since this value is itself a sed replacement below
				'  STUDIO_HOST_REGEX="$(printf \'%s\' "$STUDIO_HOST" | sed \'s/[.]/[.]/g\')(:[0-9]+)?"',
				'else',
				"  STUDIO_HOST_REGEX='.*'",
				'fi',
				'',
				'echo "Generating Envoy configuration..."'
			].join('\n'),
			count: 1
		},
		{
			from: '    -e "s|\\${DASHBOARD_BASIC_AUTH}|${DASHBOARD_BASIC_AUTH}|g" \\',
			to: [
				'    -e "s|\\${DASHBOARD_BASIC_AUTH}|${DASHBOARD_BASIC_AUTH}|g" \\',
				'    -e "s|\\${STUDIO_HOST_REGEX}|${STUDIO_HOST_REGEX}|g" \\'
			].join('\n'),
			count: 1
		}
	]
};

/** Extra environment per service (key order matters only for readability). */
const EXTRA_ENV: Record<string, Record<string, string | null>> = {
	// Tells Coolify which service/port gets the domain; the value would be a path prefix.
	// With two domains on api-gw, Coolify sets SERVICE_URL_API_GW to the FIRST one (API).
	'api-gw': { SERVICE_URL_API_GW_8000: null, STUDIO_HOST: '${STUDIO_HOST:-}' },
	storage: {
		STORAGE_BACKEND: '${STORAGE_BACKEND:-file}',
		GLOBAL_S3_ENDPOINT: '${GLOBAL_S3_ENDPOINT:-}',
		GLOBAL_S3_FORCE_PATH_STYLE: '${GLOBAL_S3_FORCE_PATH_STYLE:-true}',
		AWS_ACCESS_KEY_ID: '${AWS_ACCESS_KEY_ID:-}',
		AWS_SECRET_ACCESS_KEY: '${AWS_SECRET_ACCESS_KEY:-}',
		// Cloudflare R2 does not implement x-amz-tagging; set to "false" for R2
		TUS_ALLOW_S3_TAGS: '${TUS_ALLOW_S3_TAGS:-true}'
	},
	// Custom access token hook (upstream has it only as a comment). Off unless a project sets both;
	// ENABLED defaults to an explicit "false" rather than an empty value (it is a boolean).
	auth: {
		GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: '${CUSTOM_ACCESS_TOKEN_HOOK_ENABLED:-false}',
		GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI: '${CUSTOM_ACCESS_TOKEN_HOOK_URI:-}'
	},
	// Coolify's backup job reads POSTGRES_USER from the container env and dumps as that user.
	// The image already defaults to supabase_admin (the only superuser); pin it so backups keep
	// running as superuser (`postgres` cannot read every Supabase-managed schema).
	db: { POSTGRES_USER: 'supabase_admin' }
};

// ---------------------------------------------------------------------------------------------

type Service = Record<string, unknown> & {
	environment?: Record<string, unknown>;
	volumes?: unknown[];
	depends_on?: Record<string, unknown>;
	configs?: { source: string; target: string }[];
};
type Compose = {
	name?: string;
	services: Record<string, Service>;
	volumes?: Record<string, unknown>;
	configs?: Record<string, { content: string }>;
};

function fail(message: string): never {
	throw new Error(`render: ${message}`);
}

function parseDotenv(text: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const line of text.split(/\r?\n/)) {
		const match = line.match(/^\s*([A-Z0-9_]+)=(.*)$/);
		if (!match) continue;
		env[match[1]] = match[2].trim().replace(/^"(.*)"$/, '$1');
	}
	return env;
}

const envExample = parseDotenv(readFileSync(join(upstreamDir, '.env.example'), 'utf8'));

/**
 * Rewrites `${VAR}` / `${VAR:-default}` expressions (nesting supported, `$$` left alone)
 * according to the tables above. Unknown variables without a default fail the render.
 */
function rewriteVars(input: string): string {
	let out = '';
	let i = 0;
	while (i < input.length) {
		if (input.startsWith('$$', i)) {
			out += '$$';
			i += 2;
			continue;
		}
		if (!input.startsWith('${', i)) {
			out += input[i++];
			continue;
		}
		let depth = 0;
		let end = i;
		for (; end < input.length; end++) {
			if (input.startsWith('${', end)) {
				depth++;
				end++;
			} else if (input[end] === '}' && --depth === 0) break;
		}
		if (depth !== 0) fail(`unbalanced variable expression in: ${input}`);
		out += rewriteExpression(input.slice(i + 2, end));
		i = end + 1;
	}
	return out;
}

function rewriteExpression(expr: string): string {
	const match = expr.match(/^([A-Za-z0-9_]+)(?:(:?[-?])([\s\S]*))?$/);
	if (!match) fail(`cannot parse variable expression \${${expr}}`);
	const [, name, op, rest] = match;
	if (REQUIRED_SECRETS.includes(name)) return `\${${name}:?}`;
	if (name in DERIVED_VARS) return DERIVED_VARS[name];
	if (name in LITERAL_VARS) return LITERAL_VARS[name];
	if (COLLAPSE_TO_DEFAULT.has(name)) return rewriteVars(rest ?? '');
	if (op) return `\${${name}${op}${rewriteVars(rest ?? '')}}`;
	const fallback = DEFAULT_OVERRIDES[name] ?? envExample[name];
	if (fallback === undefined) fail(`variable ${name} has no default in upstream .env.example`);
	return `\${${name}:-${fallback}}`;
}

function rewriteDeep(value: unknown): unknown {
	if (typeof value === 'string') return rewriteVars(value);
	if (Array.isArray(value)) return value.map(rewriteDeep);
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewriteDeep(v)]));
	}
	return value;
}

function readMountedFile(relative: string): string {
	let content = readFileSync(join(upstreamDir, relative), 'utf8');
	for (const patch of FILE_PATCHES[relative] ?? []) {
		const count = content.split(patch.from).length - 1;
		if (count !== patch.count && !(patch.legacy && count === 0)) {
			fail(
				`patch for ${relative} expected ${patch.count} match(es) of "${patch.from}", got ${count}`
			);
		}
		content = content.replaceAll(patch.from, patch.to);
	}
	// Compose interpolates config content; keep the files' own $VARS for their entrypoints.
	// (function replacer: in a replacement *string* '$$' means a single literal '$')
	return content.replaceAll('$', () => '$$');
}

function configName(relative: string): string {
	return relative
		.replace(/^volumes\//, '')
		.replace(/[^A-Za-z0-9]+/g, '_')
		.toLowerCase();
}

// ---------------------------------------------------------------------------------------------

const compose = YAML.parse(
	readFileSync(join(upstreamDir, 'docker-compose.yml'), 'utf8')
) as Compose;
const configs: Record<string, { content: string }> = {};
const namedVolumes: Record<string, unknown> = {};

delete compose.name;
for (const name of DROPPED_SERVICES) delete compose.services[name];
for (const key of Object.keys(compose.volumes ?? {})) {
	// keep upstream named volumes that are still referenced (db-config); deno-cache goes
	const used = Object.values(compose.services).some((s) =>
		(s.volumes ?? []).some((v) => typeof v === 'string' && v.split(':')[0] === key)
	);
	if (used) namedVolumes[key] = compose.volumes![key] ?? null;
}

for (const [serviceName, service] of Object.entries(compose.services)) {
	delete service.container_name;
	delete service.ports;
	const networks = service.networks as Record<string, unknown> | undefined;
	if (networks && Object.keys(networks).every((n) => n === 'default')) delete service.networks;

	for (const dropped of DROPPED_SERVICES) delete service.depends_on?.[dropped];

	const volumes: unknown[] = [];
	for (const volume of service.volumes ?? []) {
		if (typeof volume !== 'string') fail(`${serviceName}: long-syntax volumes are not handled`);
		const [source, target, mode] = volume.split(':');
		if (!source.startsWith('./')) {
			volumes.push(volume);
			continue;
		}
		const relative = posix.normalize(source);
		const absolute = join(upstreamDir, relative);
		if (existsSync(absolute) && statSync(absolute).isFile()) {
			const name = configName(relative);
			configs[name] = { content: readMountedFile(relative) };
			(service.configs ??= []).push({ source: name, target });
			continue;
		}
		if (!(source in DIR_VOLUMES)) fail(`${serviceName}: unmapped directory mount ${source}`);
		const named = DIR_VOLUMES[source];
		if (named === null) continue;
		namedVolumes[named] = null;
		const readonly = mode?.split(',').includes('ro') ? ':ro' : '';
		volumes.push(`${named}:${target}${readonly}`);
	}
	if (volumes.length > 0) service.volumes = volumes;
	else delete service.volumes;

	service.environment = { ...(service.environment ?? {}), ...EXTRA_ENV[serviceName] };
}

for (const serviceName of Object.keys(EXTRA_ENV)) {
	if (!compose.services[serviceName]) fail(`EXTRA_ENV targets missing service ${serviceName}`);
}

const services = rewriteDeep(compose.services) as Record<string, Service>;

const version = readFileSync(join(upstreamDir, 'VERSION'), 'utf8').trim();
const output: Compose = { services, volumes: namedVolumes, configs };
const header = [
	`# Supabase self-hosted for Coolify — rendered from ${version}`,
	'# Generated by supabase-coolify/src/render.ts; do not edit by hand.',
	'# Coolify: New Resource → Docker Compose Empty → paste this file.',
	''
].join('\n');

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, header + YAML.stringify(output, { lineWidth: 0 }));
console.log(
	`render: ${outFile} (${Object.keys(services).length} services, ${Object.keys(configs).length} configs)`
);

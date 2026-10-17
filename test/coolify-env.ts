/**
 * Writes the .env Coolify would generate for dist/docker-compose.coolify.yml, so the e2e test runs
 * the exact rendered file. Mirrors generateEnvValue() in coolify bootstrap/helpers/shared.php
 * (lengths, alphabet, HS256 SUPABASEANON/SUPABASESERVICE tokens signed with SERVICE_PASSWORD_JWT).
 *
 *   bun test/coolify-env.ts <out.env> <public-url>
 */
import { createHmac, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const [outFile, publicUrl] = process.argv.slice(2);
if (!outFile || !publicUrl) throw new Error('usage: coolify-env.ts <out.env> <public-url>');

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const alnum = (length: number) =>
	Array.from(randomBytes(length), (byte) => ALNUM[byte % ALNUM.length]).join('');
const hex = (chars: number) => randomBytes(chars / 2).toString('hex');
const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

function supabaseJwt(role: 'anon' | 'service_role', secret: string): string {
	const now = Math.floor(Date.now() / 60_000) * 60; // Coolify truncates to the minute
	const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'HS256' }));
	const payload = b64url(
		JSON.stringify({ iss: 'supabase', iat: now, exp: now + 100 * 365 * 86_400, role })
	);
	const signature = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
	return `${header}.${payload}.${signature}`;
}

const jwtSecret = alnum(32);
const env: Record<string, string> = {
	SERVICE_URL_API_GW: publicUrl,
	SERVICE_FQDN_API_GW: new URL(publicUrl).host,
	SERVICE_PASSWORD_POSTGRES: alnum(32),
	SERVICE_PASSWORD_JWT: jwtSecret,
	SERVICE_SUPABASEANON_KEY: supabaseJwt('anon', jwtSecret),
	SERVICE_SUPABASESERVICE_KEY: supabaseJwt('service_role', jwtSecret),
	SERVICE_USER_ADMIN: alnum(16),
	SERVICE_PASSWORD_ADMIN: alnum(32),
	SERVICE_PASSWORD_64_SECRETKEYBASE: alnum(64),
	SERVICE_PASSWORD_VAULTENC: alnum(32),
	SERVICE_PASSWORD_PGMETACRYPTO: alnum(32),
	SERVICE_HEX_32_S3PROTOCOLID: hex(32),
	SERVICE_HEX_64_S3PROTOCOLSECRET: hex(64),
	ENABLE_EMAIL_AUTOCONFIRM: 'true'
};

writeFileSync(
	outFile,
	Object.entries(env)
		.map(([key, value]) => `${key}=${value}`)
		.join('\n') + '\n'
);
console.log(`coolify-env: ${outFile}`);

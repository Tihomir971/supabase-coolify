/**
 * The secrets the rendered compose requires, under their upstream Supabase names, and how to
 * generate each one. Order matters: ANON_KEY / SERVICE_ROLE_KEY are signed with JWT_SECRET.
 */
import { createHmac, randomBytes } from 'node:crypto';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const alnum = (length: number) =>
	Array.from(randomBytes(length), (byte) => ALNUM[byte % ALNUM.length]).join('');
const hex = (chars: number) => randomBytes(chars / 2).toString('hex');
const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

/** HS256 API key in the format of upstream utils/generate-keys.sh (role, iss, iat, exp). */
export function supabaseJwt(role: 'anon' | 'service_role', secret: string): string {
	const iat = Math.floor(Date.now() / 1000);
	const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
	const payload = b64url(
		JSON.stringify({ role, iss: 'supabase', iat, exp: iat + 10 * 365 * 86_400 })
	);
	const signature = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
	return `${header}.${payload}.${signature}`;
}

export const SECRETS: Record<string, (env: Record<string, string>) => string> = {
	POSTGRES_PASSWORD: () => alnum(32),
	JWT_SECRET: () => alnum(40),
	ANON_KEY: (env) => supabaseJwt('anon', env.JWT_SECRET),
	SERVICE_ROLE_KEY: (env) => supabaseJwt('service_role', env.JWT_SECRET),
	DASHBOARD_USERNAME: () => 'supabase',
	DASHBOARD_PASSWORD: () => alnum(32),
	SECRET_KEY_BASE: () => alnum(64),
	VAULT_ENC_KEY: () => alnum(32), // Supavisor: exactly 32 characters
	PG_META_CRYPTO_KEY: () => alnum(32),
	S3_PROTOCOL_ACCESS_KEY_ID: () => hex(32),
	S3_PROTOCOL_ACCESS_KEY_SECRET: () => hex(64)
};

/** Generates every secret; values in `keep` are used as-is (and drive the derived JWTs). */
export function generateSecrets(keep: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, generate] of Object.entries(SECRETS)) {
		env[name] = keep[name] ?? generate(env);
	}
	return env;
}

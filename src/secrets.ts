/**
 * Prints the required secrets as .env lines, ready for Coolify → Environment Variables →
 * Developer view (bulk edit).
 *
 *   bun run secrets                              # all new
 *   bun run secrets --jwt-secret <existing>      # keep JWT_SECRET, re-sign ANON_KEY/SERVICE_ROLE_KEY
 *   bun run secrets --from old.env               # keep every value present in an existing .env
 *
 * Moving an existing instance: use --from with its .env so POSTGRES_PASSWORD (role passwords live
 * in the database), JWT_SECRET, ANON_KEY and SERVICE_ROLE_KEY stay the same for existing clients.
 */
import { readFileSync } from 'node:fs';
import { generateSecrets, SECRETS } from './secrets-spec';

function argValue(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

const keep: Record<string, string> = {};
const from = argValue('--from');
if (from) {
	for (const line of readFileSync(from, 'utf8').split(/\r?\n/)) {
		const match = line.match(/^\s*([A-Z0-9_]+)=(.*)$/);
		if (match && match[1] in SECRETS && match[2].trim() !== '') {
			keep[match[1]] = match[2].trim().replace(/^"(.*)"$/, '$1');
		}
	}
}
const jwtSecret = argValue('--jwt-secret');
if (jwtSecret) keep.JWT_SECRET = jwtSecret;

const env = generateSecrets(keep);
const kept = Object.keys(keep);
if (kept.length > 0) console.error(`# kept: ${kept.join(', ')}`);
console.log(
	Object.entries(env)
		.map(([key, value]) => `${key}=${value}`)
		.join('\n')
);

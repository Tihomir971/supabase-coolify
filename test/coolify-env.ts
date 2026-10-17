/**
 * Writes the .env a Coolify service would have for dist/docker-compose.coolify.yml: the secrets
 * from `bun run secrets` plus the domain-derived SERVICE_URL_API_GW Coolify manages itself.
 *
 *   bun test/coolify-env.ts <out.env> <public-url>
 */
import { writeFileSync } from 'node:fs';
import { generateSecrets } from '../src/secrets-spec';

const [outFile, publicUrl] = process.argv.slice(2);
if (!outFile || !publicUrl) throw new Error('usage: coolify-env.ts <out.env> <public-url>');

const env: Record<string, string> = {
	SERVICE_URL_API_GW: publicUrl,
	SERVICE_FQDN_API_GW: new URL(publicUrl).host,
	...generateSecrets(),
	ENABLE_EMAIL_AUTOCONFIRM: 'true'
};

writeFileSync(
	outFile,
	Object.entries(env)
		.map(([key, value]) => `${key}=${value}`)
		.join('\n') + '\n'
);
console.log(`coolify-env: ${outFile}`);

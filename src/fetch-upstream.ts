/**
 * Vendors the official Supabase self-hosted `docker/` directory at a release tag into `upstream/`.
 *
 *   bun run fetch-upstream                          # latest self-hosted/v* tag
 *   bun run fetch-upstream --tag self-hosted/v0.8.3
 *   bun run fetch-upstream --tag self-hosted/v0.8.2 --dir test/.work/upstream-from   (e2e)
 *
 * `upstream/` is never edited by hand: every Coolify adaptation lives in src/render.ts, so an
 * upgrade is "fetch new tag → render → review git diff" with no merge conflicts.
 */
import { $ } from 'bun';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = 'https://github.com/supabase/supabase';
const ROOT = join(import.meta.dir, '..');
const UPSTREAM = argValue('--dir') ?? join(ROOT, 'upstream');
const VERSION_FILE = join(UPSTREAM, 'VERSION');

type Version = { tag: string; commit: string };
type Upgrade = {
	breaking: boolean;
	gate: string | null;
	migration_guide_url: string | null;
	requires: string[];
};

function argValue(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

function semver(tag: string): number[] {
	const match = tag.match(/v?(\d+)\.(\d+)\.(\d+)$/);
	if (!match) throw new Error(`Not a self-hosted/vX.Y.Z tag: ${tag}`);
	return match.slice(1).map(Number);
}

function compare(a: string, b: string): number {
	const [x, y] = [semver(a), semver(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
	return 0;
}

async function latestTag(): Promise<string> {
	// Pattern passed as an interpolated string so Bun's shell doesn't glob-expand it.
	const pattern = 'refs/tags/self-hosted/v*';
	const out = await $`git ls-remote --tags --refs ${REPO} ${pattern}`.text();
	const tags = out
		.trim()
		.split('\n')
		.map((line) => line.split('refs/tags/')[1])
		.filter((tag) => /^self-hosted\/v\d+\.\d+\.\d+$/.test(tag));
	if (tags.length === 0) throw new Error('No self-hosted/v* tags found');
	return tags.sort(compare).at(-1)!;
}

function readVersion(): Version | null {
	if (!existsSync(VERSION_FILE)) return null;
	const [tag, commit] = readFileSync(VERSION_FILE, 'utf8').trim().split(/\s+/);
	return { tag, commit };
}

const tag = argValue('--tag') ?? (await latestTag());
const previous = readVersion();
if (previous?.tag === tag) {
	console.log(`upstream/ is already at ${tag}`);
	process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), 'supabase-upstream-'));
try {
	console.log(`Fetching ${tag} ...`);
	await $`git clone -q --filter=blob:none --no-checkout --depth 1 --branch ${tag} ${REPO} ${work}`;
	await $`git -C ${work} sparse-checkout set docker`;
	await $`git -C ${work} checkout -q`;
	const commit = (await $`git -C ${work} rev-parse HEAD`.text()).trim();

	rmSync(UPSTREAM, { recursive: true, force: true });
	cpSync(join(work, 'docker'), UPSTREAM, {
		recursive: true,
		filter: (src) => !/[\\/]docker[\\/]tests([\\/]|$)/.test(src)
	});
	writeFileSync(VERSION_FILE, `${tag} ${commit}\n`);
	console.log(`upstream/ → ${tag} (${commit})`);

	// Same manifest update.sh gates on: manual steps for releases in (previous, target].
	if (previous) {
		const manifest = JSON.parse(readFileSync(join(UPSTREAM, 'upgrades.json'), 'utf8')) as Record<
			string,
			Upgrade
		>;
		const steps = Object.entries(manifest)
			.filter(([key]) => !key.startsWith('_'))
			.filter(([key]) => compare(key, previous.tag) > 0 && compare(key, tag) <= 0)
			.sort(([a], [b]) => compare(a, b));
		if (steps.length === 0) {
			console.log(`\nNo manual upgrade steps between ${previous.tag} and ${tag}.`);
		} else {
			console.log(`\nManual upgrade steps between ${previous.tag} and ${tag} (upgrades.json):`);
			for (const [version, step] of steps) {
				console.log(`\n  ${version}${step.breaking ? '  [BREAKING]' : ''}`);
				if (step.gate) console.log(`    gate: ${step.gate}`);
				for (const line of step.requires) console.log(`    - ${line}`);
				if (step.migration_guide_url) console.log(`    guide: ${step.migration_guide_url}`);
			}
		}
		console.log('\nNext: bun run render, then review `git diff upstream/CHANGELOG.md dist/`.');
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}

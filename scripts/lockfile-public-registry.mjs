#!/usr/bin/env node
// Rewrite every `resolved` host in yarn.lock back to the public registry.
//
// Why this exists: yarn 1 records the host a package *actually* resolved
// against. Install behind a LAN mirror (a `registry` line in a local package
// manager config, or YARN_REGISTRY / npm_config_registry in the environment)
// and every entry yarn re-resolves is written with that host. The lockfile
// then installs on one network only — every other clone fails on those exact
// lines, with nothing pointing at the lockfile as the cause. `pre-commit`
// check 3 blocks that, and this is the fix it points at.
//
// The rewrite is a host swap and nothing else: a mirror serves the same
// `/{name}/-/{file}.tgz` path and forwards the upstream shasum, so the path,
// the `#<sha1>` fragment and the `integrity` line all stay byte-identical and
// still verify. Anything that is not a registry tarball URL (a git or
// codeload dependency) is reported and left alone rather than mangled.
//
//   node scripts/lockfile-public-registry.mjs           rewrite in place
//   node scripts/lockfile-public-registry.mjs --check    report only, exit 1 if dirty
//
// Local registry overrides themselves are never committed: .yarnrc /
// .yarnrc.yml / .npmrc are in .gitignore.

import { readFileSync, writeFileSync } from 'node:fs'

const PUBLIC_HOSTS = new Set(['https://registry.yarnpkg.com', 'https://registry.npmjs.org'])
const CANONICAL = 'https://registry.yarnpkg.com'
const LOCKFILE = 'yarn.lock'

const check = process.argv.includes('--check')

let source
try {
	source = readFileSync(LOCKFILE, 'utf8')
} catch (err) {
	console.error(`lockfile-public-registry: cannot read ${LOCKFILE} — ${err.message}`)
	process.exit(1)
}

const RESOLVED = /^(\s*resolved\s+")(https?:\/\/[^/"]+)(\/[^"]*)(")$/

const rewritten = []
const skipped = []

const output = source
	.split('\n')
	.map((line) => {
		const m = RESOLVED.exec(line)
		if (m === null) return line

		const [, prefix, origin, path, suffix] = m
		if (PUBLIC_HOSTS.has(origin)) return line

		// Only a registry tarball path is safe to re-host. A git dependency
		// resolves through a completely different URL shape; swapping its host
		// would produce a URL that resolves nowhere.
		if (!/\/-\/[^/]+\.tgz(#[0-9a-f]+)?$/.test(path)) {
			skipped.push(`${origin}${path}`)
			return line
		}

		rewritten.push(origin)
		return `${prefix}${CANONICAL}${path}${suffix}`
	})
	.join('\n')

const hosts = [...new Set(rewritten)].sort()

if (skipped.length > 0) {
	console.error(`lockfile-public-registry: ${skipped.length} non-registry URL(s) left untouched:`)
	for (const url of [...new Set(skipped)].sort()) console.error(`    ${url}`)
	console.error(
		'These are not registry tarball URLs, so a host swap would not produce a working one.',
	)
	console.error('pre-commit check 3 rejects them too — re-resolve the dependency by hand.')
}

if (rewritten.length === 0) {
	if (skipped.length > 0) process.exit(1)
	console.log(`lockfile-public-registry: ${LOCKFILE} already resolves against the public registry.`)
	process.exit(0)
}

if (check) {
	const one = rewritten.length === 1
	console.error(
		`lockfile-public-registry: ${rewritten.length} entr${one ? 'y' : 'ies'} resolve${one ? 's' : ''} against a non-public host:`,
	)
	for (const host of hosts) console.error(`    ${host}`)
	console.error('Fix with: yarn lock:public')
	process.exit(1)
}

writeFileSync(LOCKFILE, output)
console.log(
	`lockfile-public-registry: rewrote ${rewritten.length} entr${rewritten.length === 1 ? 'y' : 'ies'} to ${CANONICAL}`,
)
for (const host of hosts) console.log(`    was ${host}`)
process.exit(skipped.length > 0 ? 1 : 0)

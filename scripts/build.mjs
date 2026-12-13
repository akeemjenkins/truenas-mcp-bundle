#!/usr/bin/env node
// Builds dist/truenas-mcp-<version>.mcpb. Node built-ins and the system `zip`.
//
//   node scripts/build.mjs
//
// The bundle holds only this repository's own files: the manifest, the
// launcher, the first-start fetcher, the pinned package.json and lockfile,
// LICENSE, NOTICE and README. No upstream code: the launcher downloads the
// unmodified @truenas/mcp and its dependencies from registry.npmjs.org on
// first start (see server/fetcher.mjs).
//
// Checks that manifest.json, server/package.json and the lockfile name the
// same @truenas/mcp version and that every lockfile entry is an integrity-
// pinned registry.npmjs.org tarball, then zips the files with fixed
// timestamps in a fixed order, so the same inputs give the same bytes.
// Prints the bundle's path, size and SHA-256.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planInstall } from '../server/fetcher.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM = '@truenas/mcp';

/** Every file in the bundle, as it appears in the archive. */
export const BUNDLE_FILES = [
  'LICENSE',
  'NOTICE',
  'README.md',
  'manifest.json',
  'server/fetcher.mjs',
  'server/launch.mjs',
  'server/launcher.mjs',
  'server/package-lock.json',
  'server/package.json',
];

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function versions() {
  const manifest = readJson(join(root, 'manifest.json'));
  const pkg = readJson(join(root, 'server', 'package.json'));
  const lock = readJson(join(root, 'server', 'package-lock.json'));
  return {
    manifest: manifest.version,
    pinned: pkg.dependencies?.[UPSTREAM],
    locked: lock.packages?.[`node_modules/${UPSTREAM}`]?.version,
    lockRoot: lock.packages?.['']?.dependencies?.[UPSTREAM],
  };
}

function check() {
  const v = versions();
  if (!/^\d+\.\d+\.\d+$/.test(v.pinned ?? '')) {
    throw new Error(`server/package.json must pin ${UPSTREAM} to an exact version, found "${v.pinned}"`);
  }
  if (v.locked !== v.pinned || v.lockRoot !== v.pinned) {
    throw new Error(
      `server/package-lock.json has ${UPSTREAM} ${v.locked} (root ${v.lockRoot}), package.json pins ${v.pinned}: ` +
        'run npm install --prefix server --package-lock-only --ignore-scripts',
    );
  }
  if (v.manifest !== v.pinned) {
    throw new Error(`manifest.json version ${v.manifest} must equal the ${UPSTREAM} version ${v.pinned}`);
  }
  // The same checks the launcher makes at first start, so a bad lockfile fails here.
  const plan = planInstall(readJson(join(root, 'server', 'package-lock.json')), { platform: 'linux', arch: 'x64' });
  return { version: v.manifest, packages: plan.length };
}

export function build() {
  const { version, packages } = check();
  const buildDir = join(root, 'build', 'bundle');
  const distDir = join(root, 'dist');
  rmSync(join(root, 'build'), { recursive: true, force: true });
  mkdirSync(join(buildDir, 'server'), { recursive: true });
  mkdirSync(distDir, { recursive: true });

  // Fixed timestamps (zip stores local time, so TZ is pinned too) and order.
  const fixed = new Date('2000-01-01T00:00:00Z');
  for (const file of BUNDLE_FILES) {
    cpSync(join(root, file), join(buildDir, file));
    utimesSync(join(buildDir, file), fixed, fixed);
  }
  utimesSync(join(buildDir, 'server'), fixed, fixed);

  const out = join(distDir, `truenas-mcp-${version}.mcpb`);
  rmSync(out, { force: true });
  execFileSync('zip', ['-q', '-X', '-9', '-D', out, '-@'], {
    cwd: buildDir,
    input: BUNDLE_FILES.join('\n'),
    env: { ...process.env, TZ: 'UTC' },
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  const bytes = readFileSync(out);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(`${out}.sha256`, `${sha256}  truenas-mcp-${version}.mcpb\n`);
  const unpacked = BUNDLE_FILES.reduce((sum, f) => sum + statSync(join(buildDir, f)).size, 0);
  return { version, packages, path: out, size: bytes.length, unpacked, sha256 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const r = build();
    console.log(`bundle:   ${relative(process.cwd(), r.path) || r.path}`);
    console.log(`version:  ${r.version} (lockfile: ${r.packages} packages, downloaded on first start)`);
    console.log(`size:     ${r.size} bytes (${r.unpacked} unpacked, ${BUNDLE_FILES.length} files)`);
    console.log(`sha256:   ${r.sha256}`);
  } catch (error) {
    console.error(`build failed: ${error.message}`);
    process.exit(1);
  }
}

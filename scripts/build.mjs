#!/usr/bin/env node
// Builds dist/truenas-mcp-<version>.mcpb. Node built-ins, npm and the system
// `zip` only.
//
//   node scripts/build.mjs
//
// Steps: check that manifest.json and server/package.json name the same
// version, stage the bundle in build/bundle, install the locked dependencies
// there with `npm ci --omit=dev --ignore-scripts`, prune files Node never
// loads, and zip it with fixed timestamps in a fixed order, so the same
// inputs give the same bytes. Prints the bundle's path, size and SHA-256.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  lstatSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM = '@truenas/mcp';
const UPSTREAM_REPO = 'https://github.com/truenas/mcp';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function versions() {
  const manifest = readJson(join(root, 'manifest.json'));
  const pkg = readJson(join(root, 'server', 'package.json'));
  const lock = readJson(join(root, 'server', 'package-lock.json'));
  return {
    manifest: manifest.version,
    pinned: pkg.dependencies?.[UPSTREAM],
    locked: lock.packages?.[`node_modules/${UPSTREAM}`]?.version,
  };
}

function checkVersions() {
  const v = versions();
  if (!/^\d+\.\d+\.\d+$/.test(v.pinned ?? '')) {
    throw new Error(`server/package.json must pin ${UPSTREAM} to an exact version, found "${v.pinned}"`);
  }
  if (v.locked !== v.pinned) {
    throw new Error(`server/package-lock.json has ${UPSTREAM} ${v.locked}, package.json pins ${v.pinned}: run npm install --prefix server`);
  }
  if (v.manifest !== v.pinned) {
    throw new Error(`manifest.json version ${v.manifest} must equal the ${UPSTREAM} version ${v.pinned}`);
  }
  return v.manifest;
}

function run(cmd, args, options = {}) {
  execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...options });
}

/** Every path under dir, files and directories, sorted, relative to dir. */
function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error(`symlink in bundle: ${relative(base, path)}`);
    out.push(relative(base, path));
    if (st.isDirectory()) walk(path, base, out);
  }
  return out;
}

const PRUNE_FILE = [
  /\.map$/,
  /\.d\.[cm]?ts$/,
  /\.tsbuildinfo$/,
  /(^|\/)(README|CHANGELOG|HISTORY|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)(\.(md|markdown|txt|rst))?$/i,
  /(^|\/)\.(npmignore|eslintrc[^/]*|prettierrc[^/]*|editorconfig|travis\.yml|github)$/,
];

/** Removes what Node never loads at run time; keeps code, package.json and licenses. */
function prune(nodeModules) {
  rmSync(join(nodeModules, '.bin'), { recursive: true, force: true });
  rmSync(join(nodeModules, '.package-lock.json'), { force: true });
  let removed = 0;
  for (const rel of walk(nodeModules).reverse()) {
    const path = join(nodeModules, rel);
    if (!statSync(path).isFile()) continue;
    // TypeScript sources shipped next to the compiled output (rxjs/src, ...).
    const tsSource = /\.[cm]?ts$/.test(rel) && !/\.d\.[cm]?ts$/.test(rel);
    if (tsSource || PRUNE_FILE.some((re) => re.test(rel))) {
      rmSync(path);
      removed++;
    }
  }
  return removed;
}

function notice(version) {
  return `TrueNAS MCP bundle
==================

This bundle redistributes the unmodified npm package ${UPSTREAM}@${version}
and its runtime dependencies, as installed by
"npm ci --omit=dev --ignore-scripts" from server/package-lock.json. Files
that Node does not load at run time (source maps, TypeScript declarations
and sources, READMEs and changelogs) were removed; nothing else was changed.

${UPSTREAM} is published by TrueNAS (https://github.com/truenas) under the
GNU Affero General Public License v3.0 only (AGPL-3.0-only); see LICENSE.
Its complete source code is at:

  ${UPSTREAM_REPO}/tree/v${version}
  https://www.npmjs.com/package/${UPSTREAM}/v/${version}

The launcher (server/launch.mjs, server/launcher.mjs) and the build scripts
are at https://github.com/akeemjenkins/truenas-mcp-bundle and are also
licensed AGPL-3.0-only.

Each dependency under server/node_modules keeps its own license file and
package.json "license" field (MIT, ISC, BSD, Apache-2.0, 0BSD and
AGPL-3.0-only). @truenas/api-client (https://github.com/truenas/api-client-ts)
declares no license in its package; it is included because ${UPSTREAM}
depends on it.

This bundle is not made or endorsed by TrueNAS or iXsystems. TrueNAS is a
trademark of iXsystems, Inc.
`;
}

export function build() {
  const version = checkVersions();
  const buildDir = join(root, 'build', 'bundle');
  const distDir = join(root, 'dist');
  rmSync(join(root, 'build'), { recursive: true, force: true });
  mkdirSync(join(buildDir, 'server'), { recursive: true });
  mkdirSync(distDir, { recursive: true });

  for (const file of ['manifest.json', 'LICENSE', 'README.md']) {
    cpSync(join(root, file), join(buildDir, file));
  }
  for (const file of ['launch.mjs', 'launcher.mjs', 'package.json', 'package-lock.json']) {
    cpSync(join(root, 'server', file), join(buildDir, 'server', file));
  }
  writeFileSync(join(buildDir, 'NOTICE'), notice(version));

  process.stderr.write(`Installing ${UPSTREAM}@${version} from the lockfile...\n`);
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: join(buildDir, 'server'),
  });
  const installed = readJson(join(buildDir, 'server', 'node_modules', '@truenas', 'mcp', 'package.json'));
  if (installed.version !== version) {
    throw new Error(`installed ${UPSTREAM} ${installed.version}, expected ${version}`);
  }
  const removed = prune(join(buildDir, 'server', 'node_modules'));
  process.stderr.write(`Pruned ${removed} files Node does not load.\n`);

  // Fixed timestamps (zip stores local time, so pin TZ) and a sorted list.
  const entries = walk(buildDir);
  const fixed = new Date('2000-01-01T00:00:00Z');
  for (const rel of entries) utimesSync(join(buildDir, rel), fixed, fixed);
  utimesSync(buildDir, fixed, fixed);

  const out = join(distDir, `truenas-mcp-${version}.mcpb`);
  rmSync(out, { force: true });
  execFileSync('zip', ['-q', '-X', '-9', '-D', out, '-@'], {
    cwd: buildDir,
    input: entries.filter((rel) => statSync(join(buildDir, rel)).isFile()).join('\n'),
    env: { ...process.env, TZ: 'UTC' },
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  const bytes = readFileSync(out);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(`${out}.sha256`, `${sha256}  truenas-mcp-${version}.mcpb\n`);
  const unpacked = entries.reduce((sum, rel) => sum + (statSync(join(buildDir, rel)).isFile() ? statSync(join(buildDir, rel)).size : 0), 0);
  return { version, path: out, size: bytes.length, unpacked, sha256, files: entries.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const r = build();
    const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
    console.log(`bundle:   ${relative(process.cwd(), r.path) || r.path}`);
    console.log(`version:  ${r.version}`);
    console.log(`size:     ${mb(r.size)} (${r.size} bytes; ${mb(r.unpacked)} unpacked, ${r.files} entries)`);
    console.log(`sha256:   ${r.sha256}`);
  } catch (error) {
    console.error(`build failed: ${error.message}`);
    process.exit(1);
  }
}

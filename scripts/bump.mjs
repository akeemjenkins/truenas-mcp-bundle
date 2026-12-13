#!/usr/bin/env node
// Moves the bundle to the newest @truenas/mcp on npm, if it is newer than the
// pinned one: updates server/package.json and server/package-lock.json, and
// raises the bundle's own version (manifest.json) to the next minor version.
// Prints the new bundle version, or nothing when already current. In GitHub
// Actions it also writes bundle=<new bundle version>, version=<new upstream
// version> and previous=<old upstream version> to $GITHUB_OUTPUT.
//
//   node scripts/bump.mjs            bump to npm's "latest" dist-tag
//   node scripts/bump.mjs 0.1.17     bump to that version

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM = '@truenas/mcp';

const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`"${v}" is not a release version x.y.z`);
  return m.slice(1).map(Number);
};
export function newer(candidate, current) {
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** The bundle version after an upstream bump: the next minor version. */
export function nextBundleVersion(current) {
  const [major, minor] = parse(current);
  return `${major}.${minor + 1}.0`;
}

const npm = (args, cwd = root) =>
  execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

function main() {
  const pkgPath = join(root, 'server', 'package.json');
  const manifestPath = join(root, 'manifest.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const current = pkg.dependencies[UPSTREAM];
  const target = process.argv[2] ?? JSON.parse(npm(['view', UPSTREAM, 'dist-tags.latest', '--json']));
  if (!newer(target, current)) {
    console.error(`${UPSTREAM} ${current} is current (npm: ${target})`);
    return;
  }
  pkg.dependencies[UPSTREAM] = target;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  npm(['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], join(root, 'server'));

  // Edit the version line in place so the rest of the file keeps its layout.
  const text = readFileSync(manifestPath, 'utf8');
  const bundle = nextBundleVersion(JSON.parse(text).version);
  const updated = text.replace(/("version":\s*")[^"]*(")/, `$1${bundle}$2`);
  if (JSON.parse(updated).version !== bundle) throw new Error('could not update manifest.json version');
  writeFileSync(manifestPath, updated);

  console.log(bundle);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `bundle=${bundle}\nversion=${target}\nprevious=${current}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`bump: ${error.message}`);
    process.exit(1);
  }
}

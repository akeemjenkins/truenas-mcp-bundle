#!/usr/bin/env node
// Prints server.json for one release: the template in server.json with the
// version, the release download URL and the bundle's SHA-256 filled in.
//
//   node scripts/server-json.mjs <version> <path/to/truenas-mcp-<version>.mcpb>

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'https://github.com/akeemjenkins/truenas-mcp-bundle';

export function serverJson(version, bundlePath) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version "${version}" is not x.y.z`);
  const expected = `truenas-mcp-${version}.mcpb`;
  if (basename(bundlePath) !== expected) throw new Error(`bundle must be named ${expected}`);
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  if (manifest.version !== version) {
    throw new Error(`manifest.json is version ${manifest.version}, not ${version}`);
  }
  const sha = createHash('sha256').update(readFileSync(bundlePath)).digest('hex');
  const doc = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'));
  doc.version = version;
  doc.packages[0].version = version;
  doc.packages[0].identifier = `${REPO}/releases/download/v${version}/${expected}`;
  doc.packages[0].fileSha256 = sha;
  return doc;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, bundlePath] = process.argv.slice(2);
  if (!version || !bundlePath) {
    console.error('usage: node scripts/server-json.mjs <version> <bundle.mcpb>');
    process.exit(2);
  }
  try {
    process.stdout.write(`${JSON.stringify(serverJson(version, bundlePath), null, 2)}\n`);
  } catch (error) {
    console.error(`server-json: ${error.message}`);
    process.exit(1);
  }
}

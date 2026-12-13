// First-start installer for the TrueNAS MCP bundle. Node built-ins only.
//
// The bundle ships no upstream code. On first start this module installs the
// dependency tree pinned in server/package-lock.json (the unmodified
// @truenas/mcp and its dependencies) from registry.npmjs.org into
// $HOME/packages/<id>/node_modules, much as `npx @truenas/mcp` would, but
// without npm and without running any package scripts.
//
// Safety rules:
// - Only https://registry.npmjs.org/ tarballs, as named in the lockfile.
//   Redirects are refused.
// - Every tarball must match the lockfile's sha512 integrity. All tarballs
//   are downloaded and verified before anything is written to disk.
// - Tar entries are checked before any is written: no absolute paths, no
//   "..", no backslashes, nothing outside the package directory, and only
//   regular files and directories (no symlinks, hard links or devices).
// - Files get mode 0644, or 0755 if any execute bit was set. No setuid,
//   setgid, sticky or world-writable bits.
// - The install is extracted into a temp directory next to its final place,
//   the marker file is written last, and a rename commits it. A directory
//   without a valid marker is treated as incomplete and redone.

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const REGISTRY_HOST = 'registry.npmjs.org';
const UPSTREAM_KEY = 'node_modules/@truenas/mcp';
const MARKER = '.complete';
const TMP_PREFIX = '.truenas-mcp-tmp-';
const INSTALL_DIR = /^truenas-mcp-[0-9A-Za-z.+-]+-[0-9a-f]{12}$/;

export class InstallError extends Error {
  constructor(message, { offline = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'InstallError';
    this.offline = offline;
  }
}

// ---------------------------------------------------------------- tar ----

function field(block, offset, length) {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString('utf8');
}

function octal(block, offset, length, what) {
  if (block[offset] & 0x80) throw new InstallError(`tar: ${what} uses base-256 encoding, which is not supported`);
  const text = field(block, offset, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new InstallError(`tar: bad ${what} field "${text}"`);
  return parseInt(text, 8);
}

function checksumOk(block) {
  const stored = octal(block, 148, 8, 'checksum');
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  return stored === unsigned || stored === signed;
}

function parsePax(data) {
  const out = {};
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    const len = space === -1 ? NaN : parseInt(data.subarray(pos, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(len) || len <= space - pos || pos + len > data.length) {
      throw new InstallError('tar: bad pax header');
    }
    const record = data.subarray(space + 1, pos + len - 1).toString('utf8'); // without the "\n"
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += len;
  }
  return out;
}

const TYPES = { '0': 'file', '\0': 'file', '7': 'file', '5': 'dir', '1': 'hardlink', '2': 'symlink' };

/**
 * Reads an uncompressed tar: ustar with prefix, pax extended headers ("x",
 * global "g" ignored) and GNU long names ("L", "K").
 * @returns {{ path: string, type: string, typeflag: string, mode: number, linkname: string, data?: Buffer }[]}
 */
export function readTar(buffer) {
  const entries = [];
  let offset = 0;
  let pax = {};
  let longName;
  let longLink;
  let ended = false;
  while (offset + 512 <= buffer.length) {
    const block = buffer.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) {
      ended = true;
      break;
    }
    if (!checksumOk(block)) throw new InstallError(`tar: header checksum mismatch at byte ${offset}`);
    const typeflag = String.fromCharCode(block[156]);
    const size = pax.size !== undefined ? Number(pax.size) : octal(block, 124, 12, 'size');
    if (!Number.isSafeInteger(size) || size < 0) throw new InstallError('tar: bad entry size');
    offset += 512;
    if (offset + size > buffer.length) throw new InstallError('tar: archive is truncated');
    const data = buffer.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeflag === 'x') {
      pax = parsePax(data);
      continue;
    }
    if (typeflag === 'g') continue;
    if (typeflag === 'L' || typeflag === 'K') {
      const end = data.indexOf(0);
      const value = data.subarray(0, end === -1 ? data.length : end).toString('utf8');
      if (typeflag === 'L') longName = value;
      else longLink = value;
      continue;
    }
    const name = field(block, 0, 100);
    const ustar = field(block, 257, 6).startsWith('ustar');
    const prefix = ustar ? field(block, 345, 155) : '';
    const path = pax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const linkname = pax.linkpath ?? longLink ?? field(block, 157, 100);
    const type = TYPES[typeflag] ?? 'other';
    entries.push({
      path,
      type,
      typeflag,
      mode: octal(block, 100, 8, 'mode'),
      linkname,
      ...(type === 'file' ? { data } : {}),
    });
    pax = {};
    longName = undefined;
    longLink = undefined;
  }
  if (!ended && offset !== buffer.length) throw new InstallError('tar: archive is truncated');
  return entries;
}

/**
 * The path below the package's top directory (npm strips the first
 * component, normally "package/"). Refuses anything that could escape.
 */
function relativeEntryPath(path, label) {
  const refuse = (why) => new InstallError(`${label}: refused tar entry "${path}": ${why}`);
  if (path.includes('\0')) throw refuse('NUL in path');
  if (path.includes('\\')) throw refuse('backslash in path');
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw refuse('absolute path');
  const parts = path.split('/');
  if (parts.includes('..')) throw refuse('".." in path');
  parts.shift();
  return parts.filter((p) => p !== '' && p !== '.').join('/');
}

function safeMode(mode) {
  return mode & 0o111 ? 0o755 : 0o644;
}

function ensureDir(root, rel) {
  let current = root;
  mkdirSync(root, { recursive: true });
  for (const part of rel === '' ? [] : rel.split('/')) {
    current = join(current, part);
    if (!existsSync(current)) {
      mkdirSync(current);
      chmodSync(current, 0o755);
    }
  }
}

/**
 * Extracts a .tgz into dest (created; must be new or empty). Every entry is
 * checked before anything is written.
 */
export function extractTarball(gz, dest, label, { maxUnpackedBytes = 256 * 1024 * 1024 } = {}) {
  let raw;
  try {
    raw = gunzipSync(gz, { maxOutputLength: maxUnpackedBytes });
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw new InstallError(`${label}: tarball is too large when unpacked (limit ${maxUnpackedBytes} bytes)`);
    }
    throw new InstallError(`${label}: not a valid gzip tarball (${error.message})`);
  }
  let entries;
  try {
    entries = readTar(raw);
  } catch (error) {
    throw new InstallError(`${label}: ${error.message}`);
  }

  const root = resolve(dest);
  const plan = [];
  for (const entry of entries) {
    const rel = relativeEntryPath(entry.path, label);
    if (entry.type !== 'file' && entry.type !== 'dir') {
      throw new InstallError(
        `${label}: refused tar entry "${entry.path}": ${entry.type === 'other' ? `type "${entry.typeflag}"` : entry.type}` +
          ' (only regular files and directories are installed)',
      );
    }
    if (rel === '') {
      if (entry.type === 'dir') continue; // the top directory itself
      throw new InstallError(`${label}: refused tar entry "${entry.path}": no path below the top directory`);
    }
    const target = resolve(root, rel);
    if (!target.startsWith(root + sep)) {
      throw new InstallError(`${label}: refused tar entry "${entry.path}": outside the package directory`);
    }
    plan.push({ ...entry, rel, target });
  }

  ensureDir(root, '');
  for (const entry of plan) {
    if (entry.type === 'dir') {
      ensureDir(root, entry.rel);
      continue;
    }
    const slash = entry.rel.lastIndexOf('/');
    ensureDir(root, slash === -1 ? '' : entry.rel.slice(0, slash));
    const mode = safeMode(entry.mode);
    writeFileSync(entry.target, entry.data, { mode });
    chmodSync(entry.target, mode);
  }
  return plan.length;
}

// ---------------------------------------------------------- integrity ----

/** Checks buffer against an SRI string; requires a sha512 hash. */
export function verifyIntegrity(buffer, integrity, label) {
  if (typeof integrity !== 'string' || integrity.trim() === '') {
    throw new InstallError(`${label}: the lockfile has no integrity value for it, so it cannot be verified`);
  }
  const sha512 = integrity
    .trim()
    .split(/\s+/)
    .filter((token) => token.startsWith('sha512-'))
    .map((token) => token.slice('sha512-'.length).split('?')[0]);
  if (sha512.length === 0) {
    throw new InstallError(`${label}: integrity "${integrity}" has no sha512 hash`);
  }
  const actual = createHash('sha512').update(buffer).digest('base64');
  if (!sha512.includes(actual)) {
    throw new InstallError(`${label}: integrity mismatch: the download does not match the lockfile's sha512`);
  }
}

/** Allows only https://registry.npmjs.org/ tarball URLs. */
export function checkTarballUrl(url, label) {
  const refuse = () =>
    new InstallError(
      url === undefined
        ? `${label}: the lockfile has no "resolved" URL on https://${REGISTRY_HOST}/ for it`
        : `${label}: refused to download "${url}": only https://${REGISTRY_HOST}/ tarballs are allowed`,
    );
  if (typeof url !== 'string' || !URL.canParse(url)) throw refuse();
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.hostname !== REGISTRY_HOST || u.port !== '' || u.username !== '' || u.password !== '') {
    throw refuse();
  }
}

// ----------------------------------------------------------- lockfile ----

const KEY = /^node_modules\/(?:@[^/]+\/)?[^/@][^/]*(?:\/node_modules\/(?:@[^/]+\/)?[^/@][^/]*)*$/;

function platformOk(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  if (list.includes(`!${value}`)) return false;
  const positive = list.filter((item) => !String(item).startsWith('!'));
  return positive.length === 0 || positive.includes(value);
}

/**
 * The packages to install, from a lockfileVersion 2 or 3 "packages" map.
 * @returns {{ key: string, name: string, path: string, url: string, integrity: string }[]}
 */
export function planInstall(lock, { platform = process.platform, arch = process.arch, log = () => {} } = {}) {
  if (!lock || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || typeof lock.packages !== 'object') {
    throw new InstallError(`package-lock.json must be lockfileVersion 2 or 3 with a "packages" map (found ${lock?.lockfileVersion})`);
  }
  const plan = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === '') continue;
    if (!KEY.test(key) || key.split('/').some((part) => part === '.' || part === '..')) {
      throw new InstallError(`package-lock.json: refused lockfile key "${key}"`);
    }
    const path = key.slice('node_modules/'.length);
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (entry.dev === true || entry.inBundle === true) continue;
    if (entry.link === true) throw new InstallError(`${name}: is a link in the lockfile, which is not supported`);
    if (!platformOk(entry.os, platform) || !platformOk(entry.cpu, arch)) {
      const wants = `os ${JSON.stringify(entry.os ?? 'any')}, cpu ${JSON.stringify(entry.cpu ?? 'any')}`;
      if (entry.optional === true) {
        log(`skipping optional ${name}: it is for ${wants}, this is ${platform}/${arch}`);
        continue;
      }
      throw new InstallError(`${name}: needs ${wants}, but this is ${platform}/${arch}`);
    }
    checkTarballUrl(entry.resolved, name);
    if (typeof entry.integrity !== 'string' || entry.integrity === '') {
      throw new InstallError(`${name}: the lockfile has no integrity value for it`);
    }
    plan.push({ key, name, path, url: entry.resolved, integrity: entry.integrity });
  }
  return plan;
}

/** "truenas-mcp-<upstream version>-<12 hex of the lockfile's SHA-256>". */
export function installId(lockText) {
  const lock = JSON.parse(lockText);
  const version = lock.packages?.[UPSTREAM_KEY]?.version;
  const safe = typeof version === 'string' && /^[0-9A-Za-z.+-]+$/.test(version) ? version : 'unknown';
  return `truenas-mcp-${safe}-${createHash('sha256').update(lockText).digest('hex').slice(0, 12)}`;
}

// ---------------------------------------------------------- downloads ----

function describeNetworkError(error, timeoutMs) {
  if (error?.name === 'TimeoutError') return `timed out after ${timeoutMs / 1000}s`;
  const cause = error?.cause;
  const detail = cause?.code ? `${cause.code}${cause.message && !cause.message.includes(cause.code) ? `: ${cause.message}` : ''}` : cause?.message;
  const base = error?.message ?? String(error);
  return detail && !base.includes(detail) ? `${base} (${detail})` : base;
}

/** Sleeps, but wakes early (rejecting) when stop is aborted. */
function pause(ms, stop) {
  return new Promise((resolve, reject) => {
    if (stop.aborted) return reject(stop.reason);
    const timer = setTimeout(resolve, ms);
    stop.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(stop.reason);
    }, { once: true });
  });
}

async function download(item, o, stop) {
  let lastError;
  for (let attempt = 0; attempt <= o.retries; attempt++) {
    if (stop.aborted) throw stop.reason;
    // A ref'd timer (AbortSignal.timeout's is not) that also covers reading
    // the body; stop cancels every download once one has failed for good.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`timed out after ${o.timeoutMs / 1000}s`, 'TimeoutError')),
      o.timeoutMs,
    );
    const onStop = () => controller.abort(stop.reason);
    stop.addEventListener('abort', onStop, { once: true });
    try {
      const response = await o.fetch(item.url, { signal: controller.signal, redirect: 'error' });
      if (!response.ok) {
        const error = new InstallError(`${item.name}: HTTP ${response.status} from ${item.url}`);
        if (response.status !== 429 && response.status < 500) throw Object.assign(error, { final: true });
        throw error;
      }
      const declared = Number(response.headers?.get?.('content-length') ?? 0);
      if (declared > o.maxTarballBytes) throw Object.assign(new InstallError(`${item.name}: tarball is too large (${declared} bytes)`), { final: true });
      const body = Buffer.from(await response.arrayBuffer());
      if (body.length > o.maxTarballBytes) throw Object.assign(new InstallError(`${item.name}: tarball is too large (${body.length} bytes)`), { final: true });
      return body;
    } catch (error) {
      if (error.final || stop.aborted) throw error;
      lastError = error;
      if (attempt < o.retries) {
        o.log(`download of ${item.name} failed (${error instanceof InstallError ? error.message : describeNetworkError(error, o.timeoutMs)}), retrying`);
        await pause(o.retryDelayMs * (attempt + 1), stop);
      }
    } finally {
      clearTimeout(timer);
      stop.removeEventListener('abort', onStop);
    }
  }
  if (lastError instanceof InstallError) throw lastError;
  throw new InstallError(
    `cannot download ${item.name} from ${REGISTRY_HOST}: ${describeNetworkError(lastError, o.timeoutMs)}`,
    { offline: true, cause: lastError },
  );
}

/**
 * Runs fn over items with at most limit at a time. On the first error it
 * aborts stop, so the others end early, and rejects with that error.
 */
async function mapLimit(items, limit, fn, stop) {
  const results = new Array(items.length);
  let next = 0;
  let failure;
  const worker = async () => {
    while (failure === undefined && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]);
      } catch (error) {
        if (failure === undefined) {
          failure = { error };
          stop.abort(new InstallError('stopped: another download failed'));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

// ------------------------------------------------------------ install ----

function readMarker(dir, lockSha256) {
  try {
    const marker = JSON.parse(readFileSync(join(dir, MARKER), 'utf8'));
    return marker.lockSha256 === lockSha256 && existsSync(join(dir, 'node_modules'));
  } catch {
    return false;
  }
}

function removeQuietly(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
}

/** Removes other installs and stale temp directories; leaves anything else alone. */
function cleanup(packagesDir, keep, staleMs) {
  let names;
  try {
    names = readdirSync(packagesDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === keep) continue;
    const path = join(packagesDir, name);
    if (name.startsWith(TMP_PREFIX)) {
      try {
        if (Date.now() - statSync(path).mtimeMs > staleMs) removeQuietly(path);
      } catch {
        // Gone already.
      }
    } else if (INSTALL_DIR.test(name)) {
      removeQuietly(path);
    }
  }
}

/**
 * Makes sure the lockfile's tree is installed under home/packages and
 * answers its node_modules directory. Downloads only when no complete
 * install for this exact lockfile exists.
 *
 * @param {{ home: string, lockPath: string, fetch?: typeof fetch, log?: (m: string) => void,
 *   concurrency?: number, timeoutMs?: number, retries?: number, retryDelayMs?: number,
 *   platform?: string, arch?: string, maxTarballBytes?: number, maxUnpackedBytes?: number,
 *   staleMs?: number }} options
 * @returns {Promise<{ nodeModules: string, installed: boolean, dir: string }>}
 */
export async function ensureInstalled(options) {
  const o = {
    fetch: globalThis.fetch,
    log: () => {},
    concurrency: 8,
    timeoutMs: 30_000,
    retries: 2,
    retryDelayMs: 500,
    maxTarballBytes: 64 * 1024 * 1024,
    maxUnpackedBytes: 256 * 1024 * 1024,
    staleMs: 15 * 60 * 1000,
    ...options,
  };
  const lockText = readFileSync(o.lockPath, 'utf8');
  const lockSha256 = createHash('sha256').update(lockText).digest('hex');
  const id = installId(lockText);
  const packagesDir = join(o.home, '.cache', 'truenas-mcp', 'packages');
  const dir = join(packagesDir, id);
  const nodeModules = join(dir, 'node_modules');
  if (readMarker(dir, lockSha256)) return { nodeModules, installed: false, dir };

  const lock = JSON.parse(lockText);
  const plan = planInstall(lock, { platform: o.platform, arch: o.arch, log: o.log });
  const unique = [...new Map(plan.map((p) => [`${p.url} ${p.integrity}`, p])).values()];
  const version = lock.packages?.[UPSTREAM_KEY]?.version ?? 'unknown';
  const started = Date.now();
  o.log(`first start: downloading ${unique.length} packages (@truenas/mcp ${version} and its dependencies) from ${REGISTRY_HOST}`);

  // 1. Download and verify everything before writing anything. The first
  //    package (@truenas/mcp where present) goes alone, as a connectivity
  //    probe, so an offline start fails after one package's retries.
  const bodies = new Map();
  const stop = new AbortController();
  const fetchOne = async (item) => {
    const body = await download(item, o, stop.signal);
    verifyIntegrity(body, item.integrity, item.name);
    bodies.set(`${item.url} ${item.integrity}`, body);
  };
  const first = unique.find((p) => p.key === UPSTREAM_KEY) ?? unique[0];
  if (first !== undefined) await fetchOne(first);
  await mapLimit(unique.filter((p) => p !== first), o.concurrency, fetchOne, stop);
  const bytes = [...bodies.values()].reduce((sum, b) => sum + b.length, 0);

  // 2. Extract into a temp directory beside the final one, marker last.
  mkdirSync(packagesDir, { recursive: true });
  const tmp = mkdtempSync(join(packagesDir, TMP_PREFIX));
  try {
    const ordered = [...plan].sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    for (const item of ordered) {
      extractTarball(bodies.get(`${item.url} ${item.integrity}`), join(tmp, 'node_modules', ...item.path.split('/')), item.name, o);
    }
    writeFileSync(
      join(tmp, MARKER),
      `${JSON.stringify({ lockSha256, upstreamVersion: version, packages: plan.length, installedAt: new Date().toISOString() })}\n`,
    );

    // 3. Commit with a rename. Another start may have won the race.
    try {
      renameSync(tmp, dir);
    } catch (error) {
      if (readMarker(dir, lockSha256)) {
        removeQuietly(tmp);
        return { nodeModules, installed: false, dir };
      }
      if (!existsSync(dir)) throw error;
      // An incomplete install from an interrupted start: move it aside, then commit.
      const aside = join(packagesDir, `${TMP_PREFIX}old-${randomBytes(4).toString('hex')}`);
      renameSync(dir, aside);
      removeQuietly(aside);
      renameSync(tmp, dir);
    }
  } catch (error) {
    removeQuietly(tmp);
    throw error instanceof InstallError ? error : new InstallError(`cannot install into ${packagesDir}: ${error.message}`, { cause: error });
  }

  cleanup(packagesDir, id, o.staleMs);
  o.log(
    `installed ${plan.length} packages (${(bytes / 1024 / 1024).toFixed(1)} MB downloaded) ` +
      `in ${((Date.now() - started) / 1000).toFixed(1)}s into ${dir}`,
  );
  return { nodeModules, installed: true, dir };
}

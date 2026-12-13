// A minimal tar writer for tests: builds the tarballs (good and hostile)
// that the fetcher must accept or refuse. Not used by the bundle.

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function header({ name, mode = 0o644, size = 0, type = '0', linkname = '', prefix = '', checksum }) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(mode, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(0, 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(octal(checksum ?? sum, 7), 148, 7, 'ascii');
  return h;
}

function pad(data) {
  const rest = data.length % 512;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rest)]);
}

function paxRecords(fields) {
  let out = '';
  for (const [key, value] of Object.entries(fields)) {
    const body = ` ${key}=${value}\n`;
    let len = body.length + 1;
    while (`${len}${body}`.length !== len) len = `${len}${body}`.length;
    out += `${len}${body}`;
  }
  return Buffer.from(out, 'utf8');
}

/**
 * entries: { name, data?, mode?, type?, linkname?, prefix?, pax?, gnuLongName?, badChecksum? }
 * Answers an uncompressed tar.
 */
export function tar(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    if (e.pax) {
      const body = paxRecords(e.pax);
      parts.push(header({ name: 'PaxHeader', type: 'x', size: body.length }), pad(body));
    }
    if (e.gnuLongName) {
      const body = Buffer.from(`${e.gnuLongName}\0`);
      parts.push(header({ name: '././@LongLink', type: 'L', size: body.length }), pad(body));
    }
    const type = e.type ?? '0';
    const size = type === '0' ? data.length : 0;
    parts.push(
      header({
        name: e.name,
        mode: e.mode,
        size,
        type,
        linkname: e.linkname,
        prefix: e.prefix,
        checksum: e.badChecksum ? 1 : undefined,
      }),
    );
    if (size > 0) parts.push(pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export const tgz = (entries) => gzipSync(tar(entries));

export const sri = (buffer) => `sha512-${createHash('sha512').update(buffer).digest('base64')}`;

/**
 * A fake registry: lockfile "packages" for the given packages, and a fetch
 * that serves their tarballs. packages: { [lockKey]: { files: {path: data|{data,mode}}, ...extra } }
 */
export function fakeRegistry(packages, { lockExtra = {} } = {}) {
  const tarballs = new Map();
  const lock = { name: 'x', lockfileVersion: 3, requires: true, packages: { '': { name: 'x' } } };
  for (const [key, spec] of Object.entries(packages)) {
    const { files = {}, url: urlOverride, integrity: integrityOverride, ...extra } = spec;
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const entries = Object.entries(files).map(([path, value]) =>
      typeof value === 'string' ? { name: `package/${path}`, data: value } : { name: `package/${path}`, ...value },
    );
    const body = tgz(entries);
    const url = urlOverride ?? `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-1.0.0.tgz`;
    tarballs.set(url, body);
    lock.packages[key] = { version: '1.0.0', resolved: url, integrity: integrityOverride ?? sri(body), ...extra };
  }
  Object.assign(lock, lockExtra);
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    const body = tarballs.get(String(url));
    if (!body) return new Response('not found', { status: 404 });
    return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  };
  return { lock, fetch, calls, tarballs };
}

/** A fetch that always fails the way Node's fetch does without a network. */
export const offlineFetch = async () => {
  const error = new TypeError('fetch failed');
  error.cause = Object.assign(new Error('getaddrinfo ENOTFOUND registry.npmjs.org'), { code: 'ENOTFOUND' });
  throw error;
};

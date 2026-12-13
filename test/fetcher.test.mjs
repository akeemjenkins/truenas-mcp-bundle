// Tests for server/fetcher.mjs: tar reading and extraction, integrity,
// lockfile planning and the first-start install. No network: the fetch
// function is injected.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  InstallError,
  checkTarballUrl,
  ensureInstalled,
  extractTarball,
  installId,
  planInstall,
  readTar,
  verifyIntegrity,
} from '../server/fetcher.mjs';
import { sandbox } from './helpers.mjs';
import { fakeRegistry, offlineFetch, sri, tar, tgz } from './tar-writer.mjs';

const quiet = () => {};
const posix = process.platform !== 'win32';

/** Every path under dir, relative, sorted. */
function tree(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      out.push(r);
      if (statSync(join(d, name)).isDirectory()) walk(join(d, name), r);
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return out;
}

describe('readTar', () => {
  it('reads ustar files, directories, prefixes, pax paths and GNU long names', () => {
    const long = `package/${'d'.repeat(120)}/file.js`;
    const entries = readTar(
      tar([
        { name: 'package/', type: '5', mode: 0o755 },
        { name: 'package/index.js', data: 'module.exports = 1;\n' },
        { name: 'index.js', prefix: 'package/lib', data: 'prefixed' },
        { name: 'ignored-name', pax: { path: 'package/from-pax.js' }, data: 'pax' },
        { name: 'truncated', gnuLongName: long, data: 'gnu' },
      ]),
    );
    assert.deepEqual(
      entries.map((e) => [e.type, e.path]),
      [
        ['dir', 'package/'],
        ['file', 'package/index.js'],
        ['file', 'package/lib/index.js'],
        ['file', 'package/from-pax.js'],
        ['file', long],
      ],
    );
    assert.equal(entries[1].data.toString(), 'module.exports = 1;\n');
    assert.equal(entries[4].data.toString(), 'gnu');
  });

  it('refuses a header with a bad checksum', () => {
    assert.throws(() => readTar(tar([{ name: 'package/a', data: 'x', badChecksum: true }])), /checksum/);
  });

  it('refuses a truncated archive', () => {
    const full = tar([{ name: 'package/a', data: 'x'.repeat(2000) }]);
    assert.throws(() => readTar(full.subarray(0, 1024)), /truncated/);
  });
});

describe('extractTarball', () => {
  it('strips the top directory and writes files with sane modes', () => {
    const dest = join(sandbox(), 'pkg');
    extractTarball(
      tgz([
        { name: 'package/package.json', data: '{"name":"a"}', mode: 0o666 },
        { name: 'package/bin/cli.js', data: '#!/usr/bin/env node\n', mode: 0o4755 },
        { name: 'package/lib/deep/x.js', data: 'x' },
      ]),
      dest,
      'a',
    );
    assert.deepEqual(tree(dest), ['bin', 'bin/cli.js', 'lib', 'lib/deep', 'lib/deep/x.js', 'package.json']);
    assert.equal(readFileSync(join(dest, 'package.json'), 'utf8'), '{"name":"a"}');
    if (posix) {
      assert.equal(statSync(join(dest, 'package.json')).mode & 0o7777, 0o644, 'no world-writable files');
      assert.equal(statSync(join(dest, 'bin/cli.js')).mode & 0o7777, 0o755, 'no setuid, exec bit kept');
      assert.equal(statSync(join(dest, 'lib')).mode & 0o7777, 0o755);
    }
  });

  const hostile = {
    'parent traversal': [{ name: 'package/../../evil.js', data: 'x' }],
    'traversal inside the path': [{ name: 'package/a/../../../evil.js', data: 'x' }],
    'an absolute path': [{ name: '/etc/evil', data: 'x' }],
    'a pax path that escapes': [{ name: 'package/ok.js', pax: { path: '../evil.js' }, data: 'x' }],
    'a backslash path': [{ name: 'package\\..\\evil.js', data: 'x' }],
    'a symlink': [{ name: 'package/link', type: '2', linkname: '/etc/passwd' }],
    'a hard link': [{ name: 'package/hard', type: '1', linkname: 'package/index.js' }],
    'a device node': [{ name: 'package/dev', type: '3' }],
    'a fifo': [{ name: 'package/fifo', type: '6' }],
    'an entry with no path below the top directory': [{ name: 'package', data: 'x' }],
  };
  for (const [what, entries] of Object.entries(hostile)) {
    it(`refuses ${what} and writes nothing`, () => {
      const box = sandbox();
      const dest = join(box, 'out', 'pkg');
      const good = { name: 'package/index.js', data: 'fine' };
      assert.throws(() => extractTarball(tgz([good, ...entries]), dest, 'evil'), (error) => {
        assert.ok(error instanceof InstallError, String(error));
        assert.match(error.message, /evil/);
        return true;
      });
      assert.deepEqual(tree(box), [], 'nothing written, not even the good entry');
    });
  }

  it('refuses data that is not gzip', () => {
    const dest = join(sandbox(), 'pkg');
    assert.throws(() => extractTarball(Buffer.from('not a tarball'), dest, 'junk'), /junk/);
  });
});

describe('verifyIntegrity', () => {
  const body = Buffer.from('tarball bytes');
  it('accepts a matching sha512, also among other hashes', () => {
    verifyIntegrity(body, sri(body), 'a');
    verifyIntegrity(body, `sha1-AAAA ${sri(body)}`, 'a');
  });
  it('refuses a mismatch, a missing value and a non-sha512 value', () => {
    assert.throws(() => verifyIntegrity(body, sri(Buffer.from('other')), 'a'), /integrity mismatch/);
    assert.throws(() => verifyIntegrity(body, undefined, 'a'), /no integrity/);
    assert.throws(() => verifyIntegrity(body, 'sha1-qUqP5cyxm6YcTAhz05Hph5gvu9M=', 'a'), /sha512/);
  });
});

describe('checkTarballUrl', () => {
  it('accepts only https://registry.npmjs.org/ URLs', () => {
    checkTarballUrl('https://registry.npmjs.org/rxjs/-/rxjs-7.8.2.tgz', 'rxjs');
    for (const url of [
      'http://registry.npmjs.org/rxjs/-/rxjs-7.8.2.tgz',
      'https://registry.npmjs.org.evil.example/rxjs.tgz',
      'https://evil.example/registry.npmjs.org/rxjs.tgz',
      'https://user:pw@registry.npmjs.org/rxjs.tgz',
      'https://registry.npmjs.org:8443/rxjs.tgz',
      'git+https://github.com/x/y.git',
      'file:../local',
      undefined,
    ]) {
      assert.throws(() => checkTarballUrl(url, 'rxjs'), /registry\.npmjs\.org/, String(url));
    }
  });
});

describe('planInstall', () => {
  const entry = (name, extra = {}) => ({
    version: '1.0.0',
    resolved: `https://registry.npmjs.org/${name}/-/x-1.0.0.tgz`,
    integrity: sri(Buffer.from(name)),
    ...extra,
  });
  const lock = (packages) => ({ lockfileVersion: 3, packages: { '': { name: 'root' }, ...packages } });

  it('maps lockfile keys, nested node_modules included, and skips the root', () => {
    const plan = planInstall(
      lock({
        'node_modules/a': entry('a'),
        'node_modules/@scope/b': entry('@scope/b'),
        'node_modules/a/node_modules/c': entry('c'),
      }),
      { log: quiet },
    );
    assert.deepEqual(plan.map((p) => p.path), ['a', '@scope/b', 'a/node_modules/c']);
  });

  it('skips optional packages for another os or cpu, with a note', () => {
    const notes = [];
    const plan = planInstall(
      lock({
        'node_modules/a': entry('a'),
        'node_modules/win-only': entry('win-only', { optional: true, os: ['win32'] }),
        'node_modules/arm-only': entry('arm-only', { optional: true, cpu: ['arm64'] }),
        'node_modules/not-linux': entry('not-linux', { optional: true, os: ['!linux'] }),
        'node_modules/linux-x64': entry('linux-x64', { optional: true, os: ['linux'], cpu: ['x64'] }),
      }),
      { platform: 'linux', arch: 'x64', log: (m) => notes.push(m) },
    );
    assert.deepEqual(plan.map((p) => p.path), ['a', 'linux-x64']);
    assert.equal(notes.length, 3);
    assert.match(notes[0], /win-only/);
  });

  it('refuses a required package for another platform', () => {
    assert.throws(
      () => planInstall(lock({ 'node_modules/w': entry('w', { os: ['win32'] }) }), { platform: 'linux', arch: 'x64', log: quiet }),
      /w.*win32/,
    );
  });

  it('skips dev entries', () => {
    const plan = planInstall(lock({ 'node_modules/a': entry('a'), 'node_modules/d': entry('d', { dev: true }) }), { log: quiet });
    assert.deepEqual(plan.map((p) => p.path), ['a']);
  });

  it('refuses a non-npm URL, a missing integrity, links, bad keys and old lockfiles', () => {
    assert.throws(() => planInstall(lock({ 'node_modules/a': entry('a', { resolved: 'https://evil.example/a.tgz' }) }), { log: quiet }), /registry\.npmjs\.org/);
    assert.throws(() => planInstall(lock({ 'node_modules/a': entry('a', { integrity: undefined }) }), { log: quiet }), /integrity/);
    assert.throws(() => planInstall(lock({ 'node_modules/a': { link: true, resolved: '../a' } }), { log: quiet }), /link/);
    for (const key of ['node_modules/../evil', 'lib/a', 'node_modules/a/../../b', 'node_modules/', 'node_modules/@scope']) {
      assert.throws(() => planInstall(lock({ [key]: entry('x') }), { log: quiet }), /lockfile key/, key);
    }
    assert.throws(() => planInstall({ lockfileVersion: 1, dependencies: {} }, { log: quiet }), /lockfileVersion/);
  });
});

describe('installId', () => {
  it('names the upstream version and a hash of the lockfile', () => {
    const lockText = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/@truenas/mcp': { version: '0.1.16' } } });
    const id = installId(lockText);
    assert.match(id, /^truenas-mcp-0\.1\.16-[0-9a-f]{12}$/);
    assert.notEqual(installId(lockText.replace('0.1.16', '0.1.17')), id);
  });
});

// A small but realistic tree: a top package with a bin, a scoped package and a
// nested node_modules entry.
function sampleRegistry(overrides = {}) {
  return fakeRegistry({
    'node_modules/@truenas/mcp': {
      version: '0.1.16',
      files: { 'package.json': '{"name":"@truenas/mcp","type":"module"}', 'dist/cli.js': { data: 'export {};\n', mode: 0o755 } },
    },
    'node_modules/dep': { files: { 'package.json': '{"name":"dep"}', 'index.js': 'module.exports = 1;' } },
    'node_modules/dep/node_modules/inner': { files: { 'package.json': '{"name":"inner"}' } },
    ...overrides,
  });
}

function writeLock(box, lock) {
  const lockPath = join(box, 'package-lock.json');
  writeFileSync(lockPath, JSON.stringify(lock));
  return lockPath;
}

describe('ensureInstalled', () => {
  it('downloads, verifies and installs into $HOME/packages/<id>, marker last', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lockPath = writeLock(box, reg.lock);
    const home = join(box, 'home');
    const r = await ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet });
    assert.equal(r.installed, true);
    const id = installId(readFileSync(lockPath, 'utf8'));
    assert.equal(r.nodeModules, join(home, '.cache', 'truenas-mcp', 'packages', id, 'node_modules'));
    assert.deepEqual(tree(join(home, '.cache', 'truenas-mcp', 'packages')), [
      id,
      `${id}/.complete`,
      `${id}/node_modules`,
      `${id}/node_modules/@truenas`,
      `${id}/node_modules/@truenas/mcp`,
      `${id}/node_modules/@truenas/mcp/dist`,
      `${id}/node_modules/@truenas/mcp/dist/cli.js`,
      `${id}/node_modules/@truenas/mcp/package.json`,
      `${id}/node_modules/dep`,
      `${id}/node_modules/dep/index.js`,
      `${id}/node_modules/dep/node_modules`,
      `${id}/node_modules/dep/node_modules/inner`,
      `${id}/node_modules/dep/node_modules/inner/package.json`,
      `${id}/node_modules/dep/package.json`,
    ]);
    assert.equal(reg.calls.length, 3);
  });

  it('reuses a complete install without the network', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lockPath = writeLock(box, reg.lock);
    const home = join(box, 'home');
    const first = await ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet });
    const second = await ensureInstalled({ home, lockPath, fetch: offlineFetch, log: quiet });
    assert.equal(second.installed, false);
    assert.equal(second.nodeModules, first.nodeModules);
  });

  it('redoes an interrupted install that has no marker', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lockPath = writeLock(box, reg.lock);
    const home = join(box, 'home');
    const id = installId(readFileSync(lockPath, 'utf8'));
    mkdirSync(join(home, '.cache', 'truenas-mcp', 'packages', id, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(home, '.cache', 'truenas-mcp', 'packages', id, 'node_modules', 'dep', 'half-written.js'), '');
    const r = await ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet });
    assert.equal(r.installed, true);
    assert.ok(existsSync(join(r.nodeModules, '@truenas/mcp/dist/cli.js')));
    assert.ok(!existsSync(join(r.nodeModules, 'dep/half-written.js')));
    assert.ok(existsSync(join(home, '.cache', 'truenas-mcp', 'packages', id, '.complete')));
  });

  it('refuses an integrity mismatch before anything is written', async () => {
    const box = sandbox();
    const reg = sampleRegistry({ 'node_modules/zzz': { files: { 'a.js': 'x' }, integrity: sri(Buffer.from('something else')) } });
    const lockPath = writeLock(box, reg.lock);
    const home = join(box, 'home');
    await assert.rejects(ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet }), (error) => {
      assert.ok(error instanceof InstallError);
      assert.match(error.message, /zzz.*integrity mismatch/);
      return true;
    });
    assert.deepEqual(tree(join(home, '.cache', 'truenas-mcp', 'packages')), [], 'no install, no temp directory');
  });

  it('refuses a lockfile entry outside registry.npmjs.org without downloading anything', async () => {
    const box = sandbox();
    const reg = sampleRegistry({ 'node_modules/evil': { files: { 'a.js': 'x' }, url: 'https://evil.example/evil.tgz' } });
    const lockPath = writeLock(box, reg.lock);
    await assert.rejects(ensureInstalled({ home: join(box, 'home'), lockPath, fetch: reg.fetch, log: quiet }), /evil.*registry\.npmjs\.org/);
    assert.equal(reg.calls.length, 0);
  });

  it('reports being offline clearly, with nothing installed', async () => {
    const box = sandbox();
    const lockPath = writeLock(box, sampleRegistry().lock);
    const home = join(box, 'home');
    await assert.rejects(
      ensureInstalled({ home, lockPath, fetch: offlineFetch, log: quiet, retryDelayMs: 1 }),
      (error) => {
        assert.ok(error instanceof InstallError);
        assert.equal(error.offline, true);
        assert.match(error.message, /registry\.npmjs\.org/);
        assert.match(error.message, /ENOTFOUND/);
        return true;
      },
    );
    assert.deepEqual(tree(join(home, '.cache', 'truenas-mcp', 'packages')), []);
  });

  it('retries a failed download, but not a 404', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lockPath = writeLock(box, reg.lock);
    let failures = 0;
    const flaky = async (url, init) => {
      if (failures++ < 2) return new Response('busy', { status: 503 });
      return reg.fetch(url, init);
    };
    const r = await ensureInstalled({ home: join(box, 'home'), lockPath, fetch: flaky, log: quiet, retryDelayMs: 1, concurrency: 1 });
    assert.equal(r.installed, true);

    const missing = sampleRegistry();
    missing.tarballs.clear();
    const box2 = sandbox();
    const lock2 = writeLock(box2, missing.lock);
    await assert.rejects(
      ensureInstalled({ home: join(box2, 'home'), lockPath: lock2, fetch: missing.fetch, log: quiet, retryDelayMs: 1 }),
      /@truenas\/mcp: HTTP 404/,
    );
    assert.equal(missing.calls.length, 1, '@truenas/mcp goes first, alone, and a 404 is not retried');
  });

  it('downloads @truenas/mcp first, alone, then the rest in parallel', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    let inFlight = 0;
    const seen = [];
    const fetch = async (url, init) => {
      seen.push({ url: String(url), alongside: inFlight++ });
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return reg.fetch(url, init);
    };
    await ensureInstalled({ home: join(box, 'home'), lockPath: writeLock(box, reg.lock), fetch, log: quiet });
    assert.match(seen[0].url, /@truenas\/mcp\//);
    assert.equal(seen[0].alongside, 0);
    assert.ok(seen.slice(1).some((s) => s.alongside > 0), 'the rest overlap');
  });

  it('stops the other downloads as soon as one fails for good', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const fetch = (url, init) => {
      if (String(url).includes('/@truenas/mcp/')) return reg.fetch(url, init);
      if (String(url).includes('/dep/')) return Promise.resolve(new Response('gone', { status: 410 }));
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    };
    const started = Date.now();
    await assert.rejects(
      ensureInstalled({ home: join(box, 'home'), lockPath: writeLock(box, reg.lock), fetch, log: quiet, timeoutMs: 30_000 }),
      /dep: HTTP 410/,
    );
    assert.ok(Date.now() - started < 5_000, 'the hanging download was cancelled, not waited for');
  });

  it('times out a request that hangs', async () => {
    const box = sandbox();
    const lockPath = writeLock(box, sampleRegistry().lock);
    const hang = (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    await assert.rejects(
      ensureInstalled({ home: join(box, 'home'), lockPath, fetch: hang, log: quiet, timeoutMs: 50, retries: 0 }),
      /timed out|aborted|timeout/i,
    );
  });

  it('lets two starts race and both use the same install', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lockPath = writeLock(box, reg.lock);
    const home = join(box, 'home');
    const [a, b] = await Promise.all([
      ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet }),
      ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet }),
    ]);
    assert.equal(a.nodeModules, b.nodeModules);
    assert.ok(existsSync(join(a.nodeModules, 'dep/node_modules/inner/package.json')));
    assert.deepEqual(readdirSync(join(home, '.cache', 'truenas-mcp', 'packages')), [installId(readFileSync(lockPath, 'utf8'))]);
  });

  it('removes older installs and stale temp directories after a new install, and nothing else', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lockPath = writeLock(box, reg.lock);
    const home = join(box, 'home');
    const packages = join(home, '.cache', 'truenas-mcp', 'packages');
    mkdirSync(join(packages, 'truenas-mcp-0.1.15-aaaaaaaaaaaa', 'node_modules'), { recursive: true });
    writeFileSync(join(packages, 'truenas-mcp-0.1.15-aaaaaaaaaaaa', '.complete'), '{}');
    mkdirSync(join(packages, '.truenas-mcp-tmp-old'), { recursive: true });
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(packages, '.truenas-mcp-tmp-old'), old, old);
    mkdirSync(join(packages, '.truenas-mcp-tmp-fresh'), { recursive: true }); // another start may be using it
    mkdirSync(join(packages, 'someone-elses-project'), { recursive: true }); // not ours: left alone
    const r = await ensureInstalled({ home, lockPath, fetch: reg.fetch, log: quiet });
    assert.deepEqual(
      readdirSync(packages).sort(),
      ['.truenas-mcp-tmp-fresh', 'someone-elses-project', installId(readFileSync(lockPath, 'utf8'))].sort(),
    );
    assert.ok(existsSync(r.nodeModules));
  });

  it('logs progress through the log function only', async () => {
    const box = sandbox();
    const reg = sampleRegistry();
    const lines = [];
    await ensureInstalled({ home: join(box, 'home'), lockPath: writeLock(box, reg.lock), fetch: reg.fetch, log: (m) => lines.push(m) });
    assert.ok(lines.some((l) => /downloading 3 packages/.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => /installed/.test(l)), lines.join('\n'));
  });

  it('refuses a tarball over the size limit', async () => {
    const box = sandbox();
    const big = Buffer.alloc(1024 * 1024, 1);
    const reg = fakeRegistry({ 'node_modules/big': { files: { 'big.bin': big.toString('latin1') } } });
    const lockPath = writeLock(box, reg.lock);
    await assert.rejects(
      ensureInstalled({ home: join(box, 'home'), lockPath, fetch: reg.fetch, log: quiet, maxUnpackedBytes: 64 * 1024 }),
      /too large/,
    );
  });
});

// Smoke test of the built bundle: unpack dist/truenas-mcp-<version>.mcpb
// (building it first if it is missing), launch it the way an MCPB host does,
// and talk MCP to it over stdio.
//
// The first start downloads @truenas/mcp and its dependencies from
// registry.npmjs.org, so this test needs the network. The second start
// reuses the install with every request failing, as if offline.
//
// No NAS is needed. The settings point at a port on 127.0.0.1 that refuses
// connections. Upstream treats an unreachable system as "not connected", not
// as a startup failure: the server still answers initialize and tools/list,
// and tool calls say the system is not connected.
//
// The tests run in order and share one HOME, like one server in mcphost.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUNDLE_FILES, build } from '../scripts/build.mjs';
import { FAKE_KEY, closedPort, filesContaining, resolveLaunch, runToEnd, sandbox, startStdio } from './helpers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')).version;
const upstream = JSON.parse(readFileSync(join(root, 'server', 'package.json'), 'utf8')).dependencies['@truenas/mcp'];
const bundle = join(root, 'dist', `truenas-mcp-${version}.mcpb`);
const offlineRunner = join(root, 'test', 'fixtures', 'run-bundle-offline.mjs');
// Read-only tool counts seen per upstream version. A version not listed only
// needs "many" tools, so an upstream bump does not fail on the count alone.
const EXPECTED_TOOLS = { '0.1.16': 69 }[upstream];
function checkToolCount(t, tools) {
  if (EXPECTED_TOOLS !== undefined) assert.equal(tools.length, EXPECTED_TOOLS);
  else assert.ok(tools.length > 20, `expected many tools, got ${tools.length}`);
  t.diagnostic(`tools/list: ${tools.length} read-only tools`);
}

let dir;
let manifest;
let shared; // the HOME and TMPDIR every start below shares

function freshBox() {
  const box = sandbox('tmb-smoke-');
  mkdirSync(join(box, 'home'));
  mkdirSync(join(box, 'tmp'));
  return box;
}

function launchEnv(box, values) {
  const launch = resolveLaunch(manifest, dir, values);
  const env = { PATH: process.env.PATH, HOME: join(box, 'home'), TMPDIR: join(box, 'tmp'), ...launch.env };
  return { launch, env };
}

const installs = (box) => {
  const p = join(box, 'home', '.cache', 'truenas-mcp', 'packages');
  return existsSync(p) ? readdirSync(p) : [];
};

async function settings() {
  return { host: `127.0.0.1:${await closedPort()}`, username: 'mcp-readonly', api_key: FAKE_KEY, allow_self_signed: true };
}

/** Starts the server, checks the MCP conversation, and waits for a clean exit. */
async function converse(command, args, env, box) {
  const started = Date.now();
  const server = startStdio(command, args, env);
  let initMs;
  let tools;
  try {
    const init = await server.request(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } },
      120_000,
    );
    initMs = Date.now() - started;
    assert.equal(init.result?.serverInfo?.name, 'truenas-mcp', server.state.stderr);
    assert.equal(init.result.serverInfo.version, upstream);
    server.notify('notifications/initialized');

    tools = (await server.request('tools/list', {})).result.tools;
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('system_info'));
    assert.ok(!names.includes('new_nas'), 'new_nas is not offered read-only');
    assert.ok(!names.includes('pool_scrub_run'), 'mutating tools are not listed');
    const mutating = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    assert.deepEqual(mutating, [], 'every listed tool is read-only');

    const info = await server.request('tools/call', { name: 'system_info', arguments: {} });
    assert.match(JSON.stringify(info.result ?? info.error), /is not connected: 127\.0\.0\.1:\d+ refused the connection/);

    const change = await server.request('tools/call', { name: 'pool_scrub_run', arguments: { pool: 'tank' } });
    assert.match(JSON.stringify(change.result ?? change.error), /changes a system, and this server is read-only/);

    assert.match(server.state.stderr, /is not connected/);
    assert.match(server.state.stderr, /truenas-mcp \d+\.\d+\.\d+: serving/);
    assert.deepEqual(filesContaining(box, FAKE_KEY), [], 'the key is on no disk file');
  } finally {
    server.child.stdin.end();
  }
  let timer;
  const exit = await Promise.race([
    server.exited,
    new Promise((resolve) => (timer = setTimeout(() => resolve('timeout'), 20_000))),
  ]);
  clearTimeout(timer);
  if (exit === 'timeout') server.child.kill('SIGKILL');
  assert.notEqual(exit, 'timeout', 'the server exits when stdin closes');
  assert.equal(exit.code, 0);
  assert.deepEqual(server.state.nonJson, [], 'stdout carried only JSON-RPC');
  assert.deepEqual(readdirSync(join(box, 'tmp')), [], 'the config directory is removed on exit');
  return { initMs, tools, stderr: server.state.stderr };
}

before(() => {
  if (!existsSync(bundle)) build();
  dir = sandbox('tmb-bundle-');
  execFileSync('unzip', ['-q', bundle, '-d', dir]);
  manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  shared = freshBox();
});

describe(`bundle ${version}`, { concurrency: false }, () => {
  it('holds only our own files: no node_modules, no upstream code', () => {
    const listing = execFileSync('unzip', ['-Z1', bundle], { encoding: 'utf8' }).trim().split('\n').sort();
    assert.deepEqual(listing, [...BUNDLE_FILES].sort());
    assert.equal(manifest.server.type, 'node');
    assert.equal(manifest.server.entry_point, 'server/launch.mjs');
    assert.equal(manifest.license, 'Apache-2.0');
    assert.match(readFileSync(join(dir, 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/);
    assert.match(readFileSync(join(dir, 'NOTICE'), 'utf8'), /registry\.npmjs\.org/);
  });

  it('first start downloads from npm, then answers initialize and tools/list read-only', async (t) => {
    const { launch, env } = launchEnv(shared, await settings());
    const r = await converse(launch.command, launch.args, env, shared);
    checkToolCount(t, r.tools);
    assert.match(r.stderr, /first start: downloading \d+ packages/);
    assert.match(r.stderr, /installed \d+ packages/);
    assert.equal(installs(shared).length, 1);
    t.diagnostic(`first start (download + install + startup) answered initialize in ${r.initMs} ms`);
    t.diagnostic(r.stderr.split('\n').find((l) => l.includes('installed')) ?? '');
  });

  it('second start reuses the install with the network blocked', async (t) => {
    const { env } = launchEnv(shared, await settings());
    const r = await converse(process.execPath, [offlineRunner, dir], env, shared);
    checkToolCount(t, r.tools);
    assert.doesNotMatch(r.stderr, /downloading/);
    t.diagnostic(`second start (no network) answered initialize in ${r.initMs} ms`);
  });

  // A TLS listener with a fresh self-signed certificate stands in for the
  // NAS's web server. It is not TrueNAS, so a connection that passes the
  // certificate check fails later, at version discovery.
  const haveOpenssl = (() => {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();
  it('pins the certificate from an openssl-style fingerprint', { skip: !haveOpenssl && 'needs openssl' }, async () => {
    const certDir = sandbox('tmb-cert-');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=fake-nas',
      '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem'),
    ], { stdio: 'ignore' });
    const cert = readFileSync(join(certDir, 'cert.pem'));
    const tls = createServer({ key: readFileSync(join(certDir, 'key.pem')), cert }, (_, res) => {
      res.writeHead(404);
      res.end();
    });
    tls.on('upgrade', (_, socket) => socket.destroy());
    await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${tls.address().port}`;
    const right = `sha256 Fingerprint=${new X509Certificate(cert).fingerprint256}`;
    const wrong = `sha256 Fingerprint=${Array(32).fill('AB').join(':')}`;
    const start = (values) => {
      const { env } = launchEnv(shared, values);
      return runToEnd(process.execPath, [offlineRunner, dir], env);
    };
    try {
      const values = { host, username: 'mcp-readonly', api_key: FAKE_KEY };
      const ok = await start({ ...values, tls_fingerprint: right });
      assert.equal(ok.stdout, '');
      assert.doesNotMatch(ok.stderr, /has changed|certificate/i, ok.stderr);
      assert.match(ok.stderr, /is not connected/);

      const refused = await start({ ...values, tls_fingerprint: wrong, allow_self_signed: true });
      assert.equal(refused.stdout, '');
      assert.match(refused.stderr, /fingerprint only/, 'the pin wins over allow_self_signed');
      assert.match(refused.stderr, /TLS certificate of "truenas" at 127\.0\.0\.1:\d+ has changed/);

      const untrusted = await start(values);
      assert.match(untrusted.stderr, /is not connected/);
      assert.match(untrusted.stderr, /certificate/i, 'a self-signed certificate is refused without a pin');
    } finally {
      tls.close();
    }
  });

  it('exits 69 with a clear message on an offline first start, installing nothing', async () => {
    const box = freshBox();
    const { env } = launchEnv(box, await settings());
    const result = await runToEnd(process.execPath, [offlineRunner, dir], env);
    assert.equal(result.code, 69);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /first start needs internet access to registry\.npmjs\.org/);
    assert.match(result.stderr, /Nothing is installed yet/);
    assert.deepEqual(installs(box), []);
  });

  it('fails fast with a clear message when settings are missing', async () => {
    const box = freshBox();
    const { launch, env } = launchEnv(box, { host: 'nas.lan', username: '', api_key: '' });
    const result = await runToEnd(launch.command, launch.args, env);
    assert.equal(result.code, 78);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /username is not set/);
    assert.match(result.stderr, /API key is not set/);
    assert.deepEqual(installs(box), [], 'settings are checked before any download');
  });
});

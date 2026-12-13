// Smoke test of the built bundle: unpack dist/truenas-mcp-<version>.mcpb
// (building it first if it is missing), launch it the way an MCPB host does,
// and talk MCP to it over stdio.
//
// No NAS is needed. The settings point at a port on 127.0.0.1 that refuses
// connections. Upstream treats an unreachable system as "not connected", not
// as a startup failure: the server still answers initialize and tools/list,
// and tool calls say the system is not connected.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from '../scripts/build.mjs';
import { FAKE_KEY, closedPort, filesContaining, resolveLaunch, runToEnd, sandbox, startStdio } from './helpers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')).version;
const bundle = join(root, 'dist', `truenas-mcp-${version}.mcpb`);

let dir;
let manifest;

function launchEnv(box, values) {
  const launch = resolveLaunch(manifest, dir, values);
  const env = {
    PATH: process.env.PATH,
    HOME: join(box, 'home'),
    TMPDIR: join(box, 'tmp'),
    ...launch.env,
  };
  return { launch, env };
}

function freshBox() {
  const box = sandbox('tmb-smoke-');
  mkdirSync(join(box, 'home'));
  mkdirSync(join(box, 'tmp'));
  return box;
}

before(() => {
  if (!existsSync(bundle)) build();
  dir = sandbox('tmb-bundle-');
  execFileSync('unzip', ['-q', bundle, '-d', dir]);
  manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
});

describe(`bundle ${version}`, () => {
  it('has the files an MCPB host needs', () => {
    for (const f of ['manifest.json', 'LICENSE', 'NOTICE', 'server/launch.mjs', 'server/launcher.mjs']) {
      assert.ok(existsSync(join(dir, f)), f);
    }
    assert.equal(manifest.server.type, 'node');
    assert.equal(manifest.server.entry_point, 'server/launch.mjs');
    assert.ok(existsSync(join(dir, 'server/node_modules/@truenas/mcp/dist/cli.js')));
    assert.equal(
      JSON.parse(readFileSync(join(dir, 'server/node_modules/@truenas/mcp/package.json'), 'utf8')).version,
      version,
    );
    assert.equal(existsSync(join(dir, 'server/node_modules/.bin')), false, 'no symlinks');
  });

  it('starts with an unreachable NAS, answers initialize and tools/list, and is read-only', async () => {
    const box = freshBox();
    const port = await closedPort();
    const { launch, env } = launchEnv(box, {
      host: `127.0.0.1:${port}`,
      username: 'mcp-readonly',
      api_key: FAKE_KEY,
      allow_self_signed: true,
    });
    const server = startStdio(launch.command, launch.args, env);
    try {
      const init = await server.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'smoke', version: '0' },
      });
      assert.equal(init.result.serverInfo.name, 'truenas-mcp');
      assert.equal(init.result.serverInfo.version, version);
      server.notify('notifications/initialized');

      const list = await server.request('tools/list', {});
      const tools = list.result.tools;
      assert.ok(tools.length > 20, `expected many tools, got ${tools.length}`);
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('system_info'));
      assert.ok(!names.includes('new_nas'), 'new_nas is not offered read-only');
      assert.ok(!names.includes('pool_scrub_run'), 'mutating tools are not listed');
      const mutating = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
      assert.deepEqual(mutating, [], 'every listed tool is read-only');

      const info = await server.request('tools/call', { name: 'system_info', arguments: {} });
      const text = JSON.stringify(info.result ?? info.error);
      if (process.env.SMOKE_VERBOSE) console.error('system_info ->', text);
      assert.match(text, /not connected|unavailable|127\.0\.0\.1/i, text);

      const change = await server.request('tools/call', { name: 'pool_scrub_run', arguments: { pool: 'tank' } });
      if (process.env.SMOKE_VERBOSE) console.error('pool_scrub_run ->', JSON.stringify(change));
      if (process.env.SMOKE_VERBOSE) console.error('stderr ->', server.state.stderr);
      assert.match(JSON.stringify(change.result ?? change.error), /read-only|unknown tool|not found/i);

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
    const box = freshBox();
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=fake-nas',
      '-keyout', join(box, 'key.pem'), '-out', join(box, 'cert.pem'),
    ], { stdio: 'ignore' });
    const cert = readFileSync(join(box, 'cert.pem'));
    const tls = createServer({ key: readFileSync(join(box, 'key.pem')), cert }, (_, res) => {
      res.writeHead(404);
      res.end();
    });
    tls.on('upgrade', (_, socket) => socket.destroy());
    await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${tls.address().port}`;
    const right = `sha256 Fingerprint=${new X509Certificate(cert).fingerprint256}`;
    const wrong = `sha256 Fingerprint=${Array(32).fill('AB').join(':')}`;
    try {
      const values = { host, username: 'mcp-readonly', api_key: FAKE_KEY };
      const pinned = launchEnv(box, { ...values, tls_fingerprint: right });
      const ok = await runToEnd(pinned.launch.command, pinned.launch.args, pinned.env);
      assert.equal(ok.stdout, '');
      assert.doesNotMatch(ok.stderr, /has changed|certificate/i, ok.stderr);
      assert.match(ok.stderr, /is not connected/);

      const mismatched = launchEnv(box, { ...values, tls_fingerprint: wrong, allow_self_signed: true });
      const refused = await runToEnd(mismatched.launch.command, mismatched.launch.args, mismatched.env);
      assert.equal(refused.stdout, '');
      assert.match(refused.stderr, /fingerprint only/, 'the pin wins over allow_self_signed');
      assert.match(refused.stderr, /TLS certificate of "truenas" at 127\.0\.0\.1:\d+ has changed/);

      const unpinned = launchEnv(box, values);
      const untrusted = await runToEnd(unpinned.launch.command, unpinned.launch.args, unpinned.env);
      assert.match(untrusted.stderr, /is not connected/);
      assert.match(untrusted.stderr, /certificate/i, 'a self-signed certificate is refused without a pin');
    } finally {
      tls.close();
    }
  });

  it('fails fast with a clear message when settings are missing', async () => {
    const box = freshBox();
    const { launch, env } = launchEnv(box, { host: 'nas.lan', username: '', api_key: '' });
    const result = await runToEnd(launch.command, launch.args, env);
    assert.equal(result.code, 78);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /username is not set/);
    assert.match(result.stderr, /API key is not set/);
  });
});

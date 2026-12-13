// Process tests for the launcher: what it hands the CLI, what it leaves on
// disk, and that it never writes to stdout. The upstream CLI is replaced by
// test/fixtures/fake-cli.mjs, so these need no npm install and no NAS.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXIT_BAD_SETTINGS } from '../server/launcher.mjs';
import { FAKE_KEY, filesContaining, runToEnd, sandbox } from './helpers.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const withFake = join(here, 'fixtures', 'run-with-fake-cli.mjs');
const launch = join(here, '..', 'server', 'launch.mjs');

/** The minimal environment mcphost gives a child, plus the settings. */
function childEnv(box, settings) {
  return {
    PATH: process.env.PATH,
    HOME: join(box, 'home'),
    TMPDIR: join(box, 'tmp'),
    TEMP: join(box, 'tmp'),
    TMP: join(box, 'tmp'),
    ...settings,
  };
}

async function runFake(settings, extra = {}) {
  const box = sandbox();
  for (const d of ['home', 'tmp']) mkdirSync(join(box, d));
  const report = join(box, 'report.json');
  const env = {
    ...childEnv(box, settings),
    FAKE_CLI_REPORT: report,
    FAKE_CLI_SCAN: box,
    FAKE_CLI_EXPECT_KEY: FAKE_KEY,
    ...extra,
  };
  const result = await runToEnd(process.execPath, [withFake], env);
  const data = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : undefined;
  return { box, result, report: data };
}

const good = {
  TRUENAS_HOST: '192.168.1.10',
  TRUENAS_USERNAME: 'mcp-readonly',
  TRUENAS_API_KEY: FAKE_KEY,
  TRUENAS_TLS_FINGERPRINT: '',
  TRUENAS_ALLOW_SELF_SIGNED: 'false',
  TRUENAS_SYSTEM_NAME: 'truenas',
};

describe('launcher process', () => {
  it('runs the CLI as "serve --config <path>" with a read-only, key-free config', async () => {
    const { box, result, report } = await runFake(good);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, '', 'nothing on stdout');
    assert.deepEqual(report.argv.slice(0, 2), ['serve', '--config']);
    assert.ok(report.configPath.startsWith(join(box, 'tmp')), `config in TMPDIR: ${report.configPath}`);
    assert.equal(report.config.readOnly, true);
    assert.equal(report.config.systems[0].readOnly, true);
    assert.equal(report.config.systems[0].apiKeyEnv, 'TRUENAS_API_KEY');
    assert.equal(report.keyMatches, true, 'the CLI sees the key in TRUENAS_API_KEY');
    if (process.platform !== 'win32') {
      assert.equal(report.fileMode, 0o600);
      assert.equal(report.dirMode, 0o700);
    }
  });

  it('never writes the key to disk, and removes the config on exit', async () => {
    const { box, report } = await runFake({ ...good, TRUENAS_API_KEY: ` ${FAKE_KEY} ` });
    assert.deepEqual(report.filesWithKey, [], 'no file held the key while the server ran');
    assert.equal(report.keyMatches, true, 'the trimmed key is what the server reads');
    assert.equal(existsSync(report.configPath), false, 'config removed on exit');
    assert.deepEqual(readdirSync(join(box, 'tmp')), []);
    assert.deepEqual(filesContaining(box, FAKE_KEY), []);
  });

  it('passes the exit code of the server through', async () => {
    const { result } = await runFake(good, { FAKE_CLI_EXIT: '3' });
    assert.equal(result.code, 3);
    assert.equal(result.stdout, '');
  });

  it('pins the fingerprint in the form upstream stores', async () => {
    const fp = 'ab'.repeat(32);
    const { report } = await runFake({ ...good, TRUENAS_TLS_FINGERPRINT: fp, TRUENAS_ALLOW_SELF_SIGNED: 'true' });
    assert.equal(report.config.systems[0].tlsFingerprint, Array(32).fill('AB').join(':'));
    assert.equal(report.config.systems[0].allowSelfSigned, undefined);
  });

  it('falls back to HOME when the temp directory is not writable', async () => {
    const box = sandbox();
    mkdirSync(join(box, 'home'));
    const report = join(box, 'report.json');
    const env = {
      ...childEnv(box, good),
      TMPDIR: join(box, 'missing'),
      TEMP: join(box, 'missing'),
      TMP: join(box, 'missing'),
      FAKE_CLI_REPORT: report,
      FAKE_CLI_EXPECT_KEY: FAKE_KEY,
    };
    const result = await runToEnd(process.execPath, [withFake], env);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(JSON.parse(readFileSync(report, 'utf8')).configPath.startsWith(join(box, 'home')));
  });
});

describe('launcher settings errors (real entry point)', () => {
  it('exits non-zero with every problem on stderr and nothing on stdout', async () => {
    const box = sandbox();
    const result = await runToEnd(process.execPath, [launch], childEnv(box, {
      TRUENAS_HOST: 'http://nas.lan',
      TRUENAS_USERNAME: '',
      TRUENAS_API_KEY: '${user_config.api_key}',
      TRUENAS_TLS_FINGERPRINT: 'not-a-fingerprint',
    }));
    assert.equal(result.code, EXIT_BAD_SETTINGS);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^truenas-mcp bundle: cannot start, fix these settings:/);
    assert.match(result.stderr, /always connects with HTTPS/);
    assert.match(result.stderr, /username is not set/);
    assert.match(result.stderr, /API key is not set/);
    assert.match(result.stderr, /not a SHA-256 fingerprint/);
  });

  it('never echoes the key in an error', async () => {
    const box = sandbox();
    const result = await runToEnd(process.execPath, [launch], childEnv(box, {
      TRUENAS_HOST: 'nas.lan',
      TRUENAS_USERNAME: 'mcp',
      TRUENAS_API_KEY: `${FAKE_KEY}\n${FAKE_KEY}`,
    }));
    assert.equal(result.code, EXIT_BAD_SETTINGS);
    assert.ok(!result.stderr.includes(FAKE_KEY));
    assert.match(result.stderr, /API key contains spaces or line breaks/);
  });
});

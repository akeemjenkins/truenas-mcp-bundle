// Unit tests for server/launcher.mjs: settings, config shape, config file.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_SYSTEM_NAME,
  ENV,
  SettingsError,
  alignDispatcher,
  buildConfig,
  cliPathIn,
  makeConfigDir,
  normalizeFingerprint,
  normalizeHost,
  readSettings,
  writeConfig,
} from '../server/launcher.mjs';
import { FAKE_KEY, filesContaining, sandbox } from './helpers.mjs';

const FP_HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const FP_COLON = FP_HEX.toUpperCase().replace(/(..)(?!$)/g, '$1:');

const base = () => ({
  [ENV.host]: '192.168.1.10',
  [ENV.username]: 'mcp-readonly',
  [ENV.apiKey]: FAKE_KEY,
});

function problemsOf(env) {
  try {
    readSettings(env);
  } catch (error) {
    assert.ok(error instanceof SettingsError, `expected SettingsError, got ${error}`);
    return error.problems;
  }
  assert.fail('expected readSettings to throw');
}

describe('readSettings', () => {
  it('accepts the three required settings and applies defaults', () => {
    const s = readSettings(base());
    assert.equal(s.host, '192.168.1.10');
    assert.equal(s.username, 'mcp-readonly');
    assert.equal(s.apiKey, FAKE_KEY);
    assert.equal(s.systemName, DEFAULT_SYSTEM_NAME);
    assert.equal(s.allowSelfSigned, false);
    assert.equal(s.tlsFingerprint, undefined);
    assert.deepEqual(s.notes, []);
  });

  it('lists every missing required setting at once', () => {
    const problems = problemsOf({});
    assert.equal(problems.length, 3);
    assert.match(problems[0], /NAS address is not set/);
    assert.match(problems[1], /username is not set/);
    assert.match(problems[2], /API key is not set/);
  });

  it('treats empty, whitespace and unfilled placeholders as unset', () => {
    const problems = problemsOf({
      [ENV.host]: '   ',
      [ENV.username]: '${user_config.username}',
      [ENV.apiKey]: '',
    });
    assert.equal(problems.length, 3);
    const s = readSettings({ ...base(), [ENV.tlsFingerprint]: '${user_config.tls_fingerprint}', [ENV.systemName]: '' });
    assert.equal(s.tlsFingerprint, undefined);
    assert.equal(s.systemName, DEFAULT_SYSTEM_NAME);
  });

  it('trims a pasted API key, and never quotes it in an error', () => {
    assert.equal(readSettings({ ...base(), [ENV.apiKey]: `  ${FAKE_KEY}\n` }).apiKey, FAKE_KEY);
    const problems = problemsOf({ ...base(), [ENV.apiKey]: `${FAKE_KEY} ${FAKE_KEY}` });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /API key contains spaces/);
    assert.ok(!problems[0].includes(FAKE_KEY));
  });

  it('rejects a username with spaces', () => {
    assert.match(problemsOf({ ...base(), [ENV.username]: 'mcp user' })[0], /spaces/);
  });

  it('normalizes the fingerprint and rejects a bad one', () => {
    assert.equal(readSettings({ ...base(), [ENV.tlsFingerprint]: FP_HEX }).tlsFingerprint, FP_COLON);
    assert.match(problemsOf({ ...base(), [ENV.tlsFingerprint]: 'abc' })[0], /SHA-256 fingerprint/);
  });

  it('parses allow_self_signed as host-substituted booleans', () => {
    assert.equal(readSettings({ ...base(), [ENV.allowSelfSigned]: 'true' }).allowSelfSigned, true);
    assert.equal(readSettings({ ...base(), [ENV.allowSelfSigned]: 'false' }).allowSelfSigned, false);
    assert.equal(readSettings({ ...base(), [ENV.allowSelfSigned]: '' }).allowSelfSigned, false);
    assert.match(problemsOf({ ...base(), [ENV.allowSelfSigned]: 'maybe' })[0], /not true or false/);
  });

  it('lets the fingerprint win over allow_self_signed, with a note', () => {
    const s = readSettings({ ...base(), [ENV.tlsFingerprint]: FP_HEX, [ENV.allowSelfSigned]: 'true' });
    assert.equal(s.tlsFingerprint, FP_COLON);
    assert.equal(s.allowSelfSigned, false);
    assert.equal(s.notes.length, 1);
    assert.match(s.notes[0], /fingerprint only/);
  });

  it('refuses the reserved system name "all"', () => {
    assert.match(problemsOf({ ...base(), [ENV.systemName]: 'all' })[0], /reserved/);
    assert.equal(readSettings({ ...base(), [ENV.systemName]: 'home-nas' }).systemName, 'home-nas');
  });
});

describe('normalizeHost', () => {
  const ok = {
    '192.168.1.10': '192.168.1.10',
    '192.168.1.10:8443': '192.168.1.10:8443',
    'NAS.lan': 'nas.lan',
    'https://nas.lan/': 'nas.lan',
    'https://nas.lan:444': 'nas.lan:444',
    '[fd00::10]': '[fd00::10]',
    '[fd00::10]:8443': '[fd00::10]:8443',
  };
  for (const [input, expected] of Object.entries(ok)) {
    it(`accepts ${input}`, () => assert.deepEqual(normalizeHost(input), { host: expected }));
  }
  const bad = ['http://nas.lan', 'wss://nas.lan', 'nas.lan/ui', 'user@nas.lan', 'nas lan', 'nas.lan:99999', 'fd00::10', 'nas.lan?x=1'];
  for (const input of bad) {
    it(`rejects ${input}`, () => assert.match(normalizeHost(input).problem, /NAS address/));
  }
  it('explains that http:// is not used', () => {
    assert.match(normalizeHost('http://nas.lan').problem, /always connects with HTTPS/);
  });
});

describe('normalizeFingerprint', () => {
  it('accepts openssl output, colon hex, plain hex and spaces in any case', () => {
    for (const input of [
      `sha256 Fingerprint=${FP_COLON}`,
      `SHA256 Fingerprint=${FP_COLON}\n`,
      FP_COLON.toLowerCase(),
      FP_HEX,
      FP_HEX.toUpperCase(),
      FP_COLON.replace(/:/g, ' '),
    ]) {
      assert.equal(normalizeFingerprint(input), FP_COLON, input);
    }
  });
  it('rejects SHA-1 length, non-hex and empty input', () => {
    assert.equal(normalizeFingerprint('AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01'), undefined);
    assert.equal(normalizeFingerprint(FP_HEX.replace('a', 'g')), undefined);
    assert.equal(normalizeFingerprint(''), undefined);
  });
});

describe('buildConfig', () => {
  it('writes a read-only system that reads its key from the environment', () => {
    const config = buildConfig(readSettings(base()));
    assert.deepEqual(config, {
      systems: [
        { name: 'truenas', host: '192.168.1.10', username: 'mcp-readonly', apiKeyEnv: 'TRUENAS_API_KEY', readOnly: true },
      ],
      readOnly: true,
    });
    assert.ok(!JSON.stringify(config).includes(FAKE_KEY));
    assert.ok(!('requireElicitation' in config), 'requireElicitation keeps its upstream default');
    assert.ok(!('apiKey' in config.systems[0]));
  });

  it('allows changes only when allow_changes is true, and then still requires a confirmation prompt', () => {
    const on = buildConfig(readSettings({ ...base(), [ENV.allowChanges]: 'true' }));
    assert.equal(on.readOnly, false);
    assert.equal(on.systems[0].readOnly, false);
    assert.equal(on.requireElicitation, true);
    for (const value of ['false', '', undefined]) {
      const env = { ...base() };
      if (value !== undefined) env[ENV.allowChanges] = value;
      const off = buildConfig(readSettings(env));
      assert.equal(off.readOnly, true, `allow_changes=${value}`);
      assert.equal(off.systems[0].readOnly, true, `allow_changes=${value}`);
    }
    assert.match(problemsOf({ ...base(), [ENV.allowChanges]: 'yes please' })[0], /Allow changes: .* is not true or false/);
  });

  it('adds tlsFingerprint or allowSelfSigned, never both', () => {
    const pinned = buildConfig(readSettings({ ...base(), [ENV.tlsFingerprint]: FP_HEX, [ENV.allowSelfSigned]: 'true' }));
    assert.equal(pinned.systems[0].tlsFingerprint, FP_COLON);
    assert.ok(!('allowSelfSigned' in pinned.systems[0]));
    const any = buildConfig(readSettings({ ...base(), [ENV.allowSelfSigned]: 'true' }));
    assert.equal(any.systems[0].allowSelfSigned, true);
    assert.ok(!('tlsFingerprint' in any.systems[0]));
  });
});

describe('config file', () => {
  it('is written with mode 0600 in a 0700 directory, without the key', () => {
    const box = sandbox();
    const dir = makeConfigDir({ HOME: box });
    try {
      const path = writeConfig(dir, buildConfig(readSettings(base())));
      if (process.platform !== 'win32') {
        assert.equal(statSync(path).mode & 0o777, 0o600);
        assert.equal(statSync(dir).mode & 0o777, 0o700);
      }
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).systems[0].apiKeyEnv, 'TRUENAS_API_KEY');
      assert.deepEqual(filesContaining(dir, FAKE_KEY), []);
    } finally {
      // makeConfigDir uses the OS temp dir; clean up after ourselves.
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an existing file', () => {
    const dir = sandbox();
    writeConfig(dir, { systems: [] });
    assert.throws(() => writeConfig(dir, { systems: [] }), /EEXIST/);
  });
});

// The strongest check of the config shape: upstream's own strict parser.
const upstreamDir = join(fileURLToPath(new URL('../server', import.meta.url)), 'node_modules', '@truenas', 'mcp');
const haveUpstream = existsSync(join(upstreamDir, 'package.json'));

describe('upstream @truenas/mcp', { skip: haveUpstream ? false : 'run "npm run setup" first' }, () => {
  it('accepts every config the launcher writes, and reads the key from the environment', async () => {
    const { parseConfig } = await import(pathToFileURL(join(upstreamDir, 'dist', 'index.js')).href);
    const variants = [
      base(),
      { ...base(), [ENV.tlsFingerprint]: FP_HEX },
      { ...base(), [ENV.allowSelfSigned]: 'true' },
      { ...base(), [ENV.host]: '[fd00::10]:8443', [ENV.tlsFingerprint]: `sha256 Fingerprint=${FP_COLON}`, [ENV.systemName]: 'home' },
    ];
    const writable = parseConfig(
      JSON.stringify(buildConfig(readSettings({ ...base(), [ENV.allowChanges]: 'true' }))),
      'test',
      { TRUENAS_API_KEY: FAKE_KEY },
    );
    assert.equal(writable.readOnly, false);
    assert.equal(writable.systems[0].readOnly, false);
    assert.equal(writable.requireElicitation, true);
    for (const env of variants) {
      const settings = readSettings(env);
      const parsed = parseConfig(JSON.stringify(buildConfig(settings)), 'test', { TRUENAS_API_KEY: settings.apiKey });
      assert.equal(parsed.readOnly, true);
      assert.equal(parsed.requireElicitation, undefined);
      assert.equal(parsed.systems[0].apiKey, FAKE_KEY);
      assert.equal(parsed.systems[0].apiKeyEnv, 'TRUENAS_API_KEY');
      assert.equal(parsed.systems[0].readOnly, true);
    }
  });

  it('is found through its package.json bin entry', () => {
    const cli = cliPathIn(join(upstreamDir, '..', '..'));
    assert.ok(existsSync(cli), cli);
    assert.match(cli, /@truenas[\\/]mcp[\\/]dist[\\/]cli\.js$/);
  });
});

describe('alignDispatcher (Node 26 and later)', () => {
  // Node 26 ships undici 8. Through the undici 7 that @truenas/mcp imports,
  // Node's own default dispatcher reads back as a Dispatcher1Wrapper, which
  // upstream's certificate checks refuse to build on.
  class Dispatcher1Wrapper {}
  function fakeUndici(current) {
    class Agent { constructor() { this.kind = 'Agent'; } }
    class EnvHttpProxyAgent { constructor() { this.kind = 'EnvHttpProxyAgent'; } }
    const calls = [];
    return {
      calls,
      Agent,
      EnvHttpProxyAgent,
      getGlobalDispatcher: () => current,
      setGlobalDispatcher: (d) => calls.push(d),
    };
  }

  it("replaces Node's wrapped default with a plain Agent", () => {
    const undici = fakeUndici(new Dispatcher1Wrapper());
    assert.equal(alignDispatcher(undici, {}, []), true);
    assert.equal(undici.calls.length, 1);
    assert.equal(undici.calls[0].kind, 'Agent');
  });

  it('keeps the proxy Node was told to use', () => {
    for (const [env, argv] of [[{ NODE_USE_ENV_PROXY: '1' }, []], [{}, ['--use-env-proxy']]]) {
      const undici = fakeUndici(new Dispatcher1Wrapper());
      assert.equal(alignDispatcher(undici, env, argv), true);
      assert.equal(undici.calls[0].kind, 'EnvHttpProxyAgent');
    }
  });

  it('leaves any other dispatcher alone', () => {
    class Agent {}
    const undici = fakeUndici(new Agent());
    assert.equal(alignDispatcher(undici, {}, []), false);
    assert.equal(undici.calls.length, 0);
  });

  it('works with the real undici that @truenas/mcp uses, when installed', async (t) => {
    const cli = (() => {
      try {
        return cliPathIn(join(fileURLToPath(new URL('..', import.meta.url)), 'server', 'node_modules'));
      } catch {
        return undefined;
      }
    })();
    if (cli === undefined) return t.skip('run npm run setup first');
    const { createRequire } = await import('node:module');
    const undici = createRequire(cli)('undici');
    const before = undici.getGlobalDispatcher();
    try {
      alignDispatcher(undici, {}, []);
      assert.equal(undici.getGlobalDispatcher().constructor.name, before.constructor.name === 'Dispatcher1Wrapper' ? 'Agent' : before.constructor.name);
    } finally {
      undici.setGlobalDispatcher(before);
    }
  });
});
